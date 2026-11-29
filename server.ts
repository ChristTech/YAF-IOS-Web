import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request, Response } from 'express';
import { initializeApp } from 'firebase/app';
import {
  collection,
  getFirestore,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import {
  FELLOWSHIP_ID,
  createApiApp,
  normalizeRoleKey,
  type DispatchNotificationParams,
} from './server-api.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

function startFirestoreNotificationWatcher(
  dispatchNotification: (params: DispatchNotificationParams) => Promise<unknown>
): void {
  try {
    const configPath = path.join(__dirname, 'firebase-applet-config.json');
    if (!fs.existsSync(configPath)) return;
    const firebaseConfig = JSON.parse(
      fs.readFileSync(configPath, 'utf8')
    ) as {
      apiKey?: string;
      authDomain?: string;
      projectId?: string;
      firestoreDatabaseId?: string;
    };
    const dbId =
      firebaseConfig.firestoreDatabaseId ||
      'ai-studio-android-youthali-dedc7e7c-c321-419b-be88-e862b3860a45';
    const fbApp = initializeApp(firebaseConfig, 'server-push-watcher');
    const fbDb = getFirestore(fbApp, dbId);

    const watchedCollections = [
      'fellowship_notifications',
      'programmes',
      'community_posts',
      'daily_scriptures',
      'executive_inquiries',
      'quiz_sessions',
      'fellowship_accounts',
    ];

    for (const colName of watchedCollections) {
      let initialized = false;
      const seenDocData = new Map<string, Record<string, unknown>>();

      const q = query(
        collection(fbDb, colName),
        where('fellowshipId', '==', FELLOWSHIP_ID)
      );

      onSnapshot(
        q,
        (snapshot) => {
          if (!initialized) {
            initialized = true;
            for (const docSnap of snapshot.docs) {
              seenDocData.set(
                docSnap.id,
                docSnap.data() as Record<string, unknown>
              );
            }
            return;
          }

          for (const change of snapshot.docChanges()) {
            const docId = change.doc.id;
            const data = change.doc.data() as Record<string, unknown>;
            const prevData = seenDocData.get(docId);

            if (change.type === 'removed') {
              seenDocData.delete(docId);
              continue;
            }
            seenDocData.set(docId, data);

            if (colName === 'fellowship_notifications' && change.type === 'added') {
              void dispatchNotification({
                id: docId,
                dedupKey:
                  typeof data.dedupKey === 'string' && data.dedupKey.trim()
                    ? data.dedupKey.trim()
                    : `notif:${docId}`,
                title: String(data.title || 'The Gideonites Alert'),
                message: String(data.message || ''),
                type: String(data.type || 'ANNOUNCEMENT'),
                targetRole:
                  (data.targetRole as 'ALL' | 'ADMINISTRATOR' | 'EXECUTIVE') ||
                  'ALL',
                recipientUserId:
                  typeof data.recipientUserId === 'string'
                    ? data.recipientUserId
                    : undefined,
                createdAt:
                  typeof data.createdAt === 'number'
                    ? data.createdAt
                    : Date.now(),
              });
              continue;
            }

            if (colName === 'programmes' && change.type === 'added') {
              const startMs = Number(
                data.startDateMillis || data.timestamp || data.createdAt || 0
              );
              const todayStart = new Date();
              todayStart.setHours(0, 0, 0, 0);
              if (startMs > 0 && startMs < todayStart.getTime()) {
                continue;
              }
              const titleEn = String(data.titleEn || 'Youth Programme').trim();
              const venue = String(
                data.venue || 'Living Faith Church Youth Hall'
              ).trim();
              void dispatchNotification({
                id: `syn-prog-${docId}`,
                dedupKey: `prog:${docId}`,
                title: `New Programme: ${titleEn}`,
                message: `Venue: ${venue}`,
                type: 'EVENT',
                targetRole: 'ALL',
              });
              continue;
            }

            if (colName === 'community_posts') {
              const cat = String(data.category || '').trim().toUpperCase();
              const title = String(data.title || '').trim();
              const content = String(data.content || '').trim();
              const author = String(data.authorName || 'Member').trim();

              if (change.type === 'added') {
                const isAnnouncement = cat.startsWith('ANNOUNCEMENT');
                void dispatchNotification({
                  id: `syn-post-${docId}`,
                  dedupKey: `post:${docId}`,
                  title: isAnnouncement
                    ? cat === 'ANNOUNCEMENT_URGENT'
                      ? `URGENT: ${title || 'Fellowship Announcement'}`
                      : title || 'Fellowship Announcement'
                    : `New Forum Post: ${title || cat || 'Community'}`,
                  message: `${author}: ${content.slice(0, 120)}`,
                  type: isAnnouncement ? 'ANNOUNCEMENT' : 'COMMUNITY_POST',
                  targetRole: 'ALL',
                });
              } else if (change.type === 'modified' && prevData) {
                if (prevData.isFlagged !== true && data.isFlagged === true) {
                  void dispatchNotification({
                    id: `syn-flag-${docId}`,
                    dedupKey: `flag:${docId}`,
                    title: 'Flagged Community Post Needs Review',
                    message: `${author}: ${(title || content).slice(0, 100)}`,
                    type: 'COMMUNITY_POST',
                    targetRole: 'ADMINISTRATOR',
                  });
                } else {
                  const prevComments = Number(prevData.commentsCount || 0);
                  const nextComments = Number(data.commentsCount || 0);
                  if (nextComments > prevComments) {
                    void dispatchNotification({
                      id: `syn-reply-${docId}-${nextComments}`,
                      dedupKey: `reply:${docId}:${nextComments}`,
                      title: `New Reply on "${(title || content).slice(0, 40)}"`,
                      message: `${nextComments} ${
                        nextComments === 1 ? 'reply' : 'replies'
                      } in Youth Forum`,
                      type: 'COMMUNITY_POST',
                      targetRole: 'ALL',
                    });
                  }
                }
              }
              continue;
            }

            if (colName === 'daily_scriptures' && change.type === 'added') {
              let parsedMeta: {
                category?: string;
                title?: string;
                audioCloudId?: string;
              } = {};
              try {
                parsedMeta = JSON.parse(String(data.prayerPromptEn || '{}')) as {
                  category?: string;
                  title?: string;
                  audioCloudId?: string;
                };
              } catch {
                parsedMeta = {};
              }
              const cat = String(parsedMeta.category || '').toUpperCase();
              const dateKey = String(data.dateKey || '').toUpperCase();
              if (cat === 'BIBLE_VERSE_PACK' || dateKey === 'BIBLE_PACK') continue;

              const ref = String(data.referenceEn || 'Daily Word').trim();
              const verse = String(data.verseTextEn || '').trim();
              const hasAudioSermon =
                cat === 'SERMON' &&
                typeof parsedMeta.audioCloudId === 'string' &&
                parsedMeta.audioCloudId.trim().length > 0;
              const titleText =
                cat === 'BIBLE_DOCUMENT'
                  ? `Bible Edition Uploaded: ${parsedMeta.title || ref}`
                  : hasAudioSermon
                  ? `🎧 New Audio Sermon: ${parsedMeta.title || verse || 'Audio Sermon'}`
                  : cat && cat !== 'SCRIPTURE_OF_THE_DAY'
                  ? `New ${cat.replace(/_/g, ' ')}: ${
                      parsedMeta.title || verse.slice(0, 60)
                    }`
                  : `Scripture for the Day: ${ref}`;

              void dispatchNotification({
                id: hasAudioSermon ? `notif_res_${docId}` : `syn-scr-${docId}`,
                dedupKey: `scr:${docId}`,
                title: titleText,
                message: (
                  verse || String(data.authorName || 'Youth Leadership')
                ).slice(0, 120),
                type: 'ANNOUNCEMENT',
                targetRole: 'ALL',
                targetTab: 'spiritual',
              });
              continue;
            }

            if (colName === 'executive_inquiries') {
              const topic = String(
                data.topic || data.subject || 'Youth Inquiry'
              ).trim();
              if (change.type === 'added') {
                const sender = data.isAnonymous
                  ? 'Anonymous Youth Member'
                  : String(data.senderName || 'Member');
                void dispatchNotification({
                  id: `syn-inq-${docId}`,
                  dedupKey: `inq:${docId}`,
                  title: `New Executive Inquiry: ${topic}`,
                  message: `${sender}: ${String(
                    data.message || data.question || ''
                  ).slice(0, 100)}`,
                  type: 'COMMUNITY_POST',
                  targetRole: 'EXECUTIVE',
                });
              } else if (change.type === 'modified' && prevData) {
                const prevResp = String(
                  prevData.responseMessage || prevData.response || ''
                ).trim();
                const nextResp = String(
                  data.responseMessage || data.response || ''
                ).trim();
                if (
                  !prevResp &&
                  nextResp &&
                  typeof data.senderId === 'string' &&
                  data.senderId
                ) {
                  void dispatchNotification({
                    id: `syn-inq-resp-${docId}`,
                    dedupKey: `inq-resp:${docId}`,
                    title: `Pastoral Response: ${topic}`,
                    message: nextResp.slice(0, 120),
                    type: 'ANNOUNCEMENT',
                    targetRole: 'ALL',
                    recipientUserId: data.senderId,
                  });
                }
              }
              continue;
            }

            if (colName === 'quiz_sessions' && change.type === 'added') {
              const status = String(data.status || '').toUpperCase();
              if (
                status === 'DRAFT' ||
                status === 'CANCELLED' ||
                status === 'COMPLETED' ||
                status === 'ENDED'
              ) {
                continue;
              }
              const title = String(data.titleEn || data.title || 'Bible Quiz').trim();
              const pin = String(data.roomPin || '').trim();
              void dispatchNotification({
                id: `syn-quiz-${docId}`,
                dedupKey: `quiz:${docId}`,
                title: `Live Bible Showdown: ${title}`,
                message: pin
                  ? `Room PIN ${pin} is open now in Games!`
                  : 'Join the live fellowship Bible showdown!',
                type: 'QUIZ',
                targetRole: 'ALL',
              });
              continue;
            }

            if (colName === 'fellowship_accounts' && change.type === 'added') {
              const role = normalizeRoleKey(String(data.role || ''));
              const status = String(data.status || '').toUpperCase();
              if (role === 'EXECUTIVE' && status === 'PENDING') {
                void dispatchNotification({
                  id: `syn-acc-${docId}`,
                  dedupKey: `acc:${docId}`,
                  title: 'New Youth Executive Request',
                  message: `${String(
                    data.fullName || 'Member'
                  )} requested Youth Executive access.`,
                  type: 'APPROVAL',
                  targetRole: 'ADMINISTRATOR',
                });
              }
            }
          }
        },
        () => {
          // Ignore transient listener errors; client & dispatch API continue working
        }
      );
    }
  } catch {
    // Non-fatal if Firestore watcher fails to initialize
  }
}

async function startServer(): Promise<void> {
  const { app, dispatchNotification } = createApiApp({ serverless: false });
  const expressStatic = (await import('express')).default.static;

  if (!IS_PROD) {
    process.env.DISABLE_HMR = 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      appType: 'spa',
    });

    // Vite 8 @vite/client unconditionally opens a WebSocket even when hmr/ws are false.
    // Serve a zero-WebSocket compatible client module before vite.middlewares so CSS injection
    // (updateStyle/removeStyle) and module HMR stubs work with zero console/network errors.
    app.get('/@vite/client', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(`
const sheetsMap = new Map();
const linkSheetsMap = new Map();
if (typeof document !== "undefined") {
  document.querySelectorAll("style[data-vite-dev-id]").forEach((el) => {
    sheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
  });
  document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id]').forEach((el) => {
    linkSheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
  });
}
let lastInsertedStyle;
export function updateStyle(id, content) {
  if (linkSheetsMap.has(id)) return;
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("type", "text/css");
    style.setAttribute("data-vite-dev-id", id);
    style.textContent = content;
    if (!lastInsertedStyle) {
      document.head.appendChild(style);
      setTimeout(() => {
        lastInsertedStyle = undefined;
      }, 0);
    } else {
      lastInsertedStyle.insertAdjacentElement("afterend", style);
    }
    lastInsertedStyle = style;
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  if (linkSheetsMap.has(id)) {
    document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id="' + CSS.escape(id) + '"]').forEach((el) => el.remove());
    linkSheetsMap.delete(id);
  }
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== "." && url[0] !== "/") return url;
  const pathname = url.replace(/[?#].*$/, "");
  const { search, hash } = new URL(url, "http://vite.dev");
  return pathname + "?" + queryToInject + (search ? "&" + search.slice(1) : "") + (hash || "");
}
const BaseHTMLElement = typeof globalThis.HTMLElement === "function" ? globalThis.HTMLElement : class {};
export class ErrorOverlay extends BaseHTMLElement {}
`);
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(
      expressStatic(distDir, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (base === 'sw.js' || base === 'sw.mjs' || base === 'index.html') {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            if (base === 'sw.js') {
              res.setHeader('Service-Worker-Allowed', '/');
            }
          } else if (base === 'manifest.webmanifest') {
            res.setHeader('Content-Type', 'application/manifest+json');
            res.setHeader('Cache-Control', 'no-cache');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API route not found.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Gideonites server listening on http://0.0.0.0:${PORT}`);
    startFirestoreNotificationWatcher(dispatchNotification);
  });
}

void startServer();
