import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Express, Request, Response } from 'express';
import {
  generateVAPIDKeys,
  sendNotification,
  setVapidDetails,
} from 'web-push';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const FELLOWSHIP_ID = 'GIDEONITES';

export interface PushSubscriptionPayload {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface StoredSubscription {
  endpoint: string;
  subscription: PushSubscriptionPayload;
  userId?: string;
  role?: string;
  platform?: string;
  updatedAt: number;
}

export interface ServerNotificationRecord {
  id: string;
  dedupKey?: string;
  fellowshipId: string;
  title: string;
  message: string;
  type: string;
  targetRole: 'ALL' | 'ADMINISTRATOR' | 'EXECUTIVE';
  recipientUserId?: string;
  senderDeviceId?: string;
  targetTab: string;
  readByJson: string;
  createdAt: number;
}

export interface DispatchNotificationParams {
  id?: string;
  dedupKey?: string;
  title: string;
  message: string;
  type?: string;
  targetRole?: 'ALL' | 'ADMINISTRATOR' | 'EXECUTIVE';
  recipientUserId?: string;
  senderDeviceId?: string;
  targetTab?: string;
  createdAt?: number;
  sendWebPush?: boolean;
}

function safeReadJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeWriteJson(filePath: string, data: unknown): void {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch {
    // Read-only or ephemeral filesystem fallback: keep state in memory
  }
}

export function normalizeRoleKey(role?: string | null): string {
  const upper = (role || '').trim().toUpperCase();
  if (upper === 'YOUTH_EXECUTIVE') return 'EXECUTIVE';
  return upper;
}

export function getTargetTabForType(type?: string): string {
  switch ((type || '').toUpperCase()) {
    case 'EVENT':
    case 'PROGRAMME':
      return 'home';
    case 'COMMUNITY':
    case 'COMMUNITY_POST':
    case 'ANNOUNCEMENT':
    case 'REPORT_REVIEW':
      return 'community';
    case 'QUIZ':
      return 'games';
    case 'SPIRITUAL':
    case 'SCRIPTURE':
      return 'spiritual';
    case 'APPROVAL':
    case 'FINANCE':
      return 'profile';
    default:
      return 'home';
  }
}

export function isNotificationRelevant(
  notif: { targetRole?: string; recipientUserId?: string },
  userId?: string,
  role?: string
): boolean {
  if (notif.recipientUserId && notif.recipientUserId.trim().length > 0) {
    if (!userId) return false;
    return notif.recipientUserId.trim() === userId.trim();
  }
  const target = (notif.targetRole || 'ALL').trim().toUpperCase();
  if (!target || target === 'ALL') return true;
  const userRole = normalizeRoleKey(role);
  if (target === 'ADMINISTRATOR') return userRole === 'ADMINISTRATOR';
  if (target === 'EXECUTIVE') {
    return userRole === 'ADMINISTRATOR' || userRole === 'EXECUTIVE';
  }
  return true;
}

function getStorageDir(isServerless: boolean): string {
  if (isServerless || process.env.VERCEL === '1') {
    return os.tmpdir();
  }
  return __dirname;
}

function getOrCreateVapidKeys(vapidStorePath: string): {
  publicKey: string;
  privateKey: string;
  subject: string;
  persistent: boolean;
} {
  const envPublic = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPrivate = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject =
    process.env.VAPID_SUBJECT?.trim() || 'mailto:fellowship@gideonites.org';

  if (envPublic && envPrivate) {
    return {
      publicKey: envPublic,
      privateKey: envPrivate,
      subject,
      persistent: true,
    };
  }

  const stored = safeReadJson<{ publicKey?: string; privateKey?: string }>(
    vapidStorePath,
    {}
  );
  if (stored.publicKey && stored.privateKey) {
    return {
      publicKey: stored.publicKey,
      privateKey: stored.privateKey,
      subject,
      persistent: true,
    };
  }

  const generated = generateVAPIDKeys();
  safeWriteJson(vapidStorePath, generated);
  return {
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
    subject,
    persistent: false,
  };
}

export function createApiApp(options?: { serverless?: boolean }): {
  app: Express;
  vapid: {
    publicKey: string;
    privateKey: string;
    subject: string;
    persistent: boolean;
  };
  dispatchNotification: (params: DispatchNotificationParams) => Promise<{
    record: ServerNotificationRecord;
    deduplicated: boolean;
    sent: number;
    failed: number;
  }>;
} {
  const isServerless = Boolean(options?.serverless || process.env.VERCEL === '1');
  const storageDir = getStorageDir(isServerless);
  const vapidStorePath = path.join(storageDir, '.gideonites-vapid.json');
  const subsStorePath = path.join(storageDir, '.gideonites-push-subs.json');
  const notifsStorePath = path.join(storageDir, '.gideonites-notifications.json');

  const vapid = getOrCreateVapidKeys(vapidStorePath);
  setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);

  let subscriptions: StoredSubscription[] = safeReadJson<StoredSubscription[]>(
    subsStorePath,
    []
  );
  let notificationHistory: ServerNotificationRecord[] = safeReadJson<
    ServerNotificationRecord[]
  >(notifsStorePath, []);

  const recentDedupKeys = new Map<string, number>();
  for (const n of notificationHistory) {
    if (n.dedupKey) {
      recentDedupKeys.set(n.dedupKey, n.createdAt);
    }
  }

  const sseClients = new Set<Response>();

  function pruneDedupMap(): void {
    if (recentDedupKeys.size <= 500) return;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [k, ts] of recentDedupKeys.entries()) {
      if (ts < cutoff) recentDedupKeys.delete(k);
    }
  }

  async function dispatchNotification(params: DispatchNotificationParams): Promise<{
    record: ServerNotificationRecord;
    deduplicated: boolean;
    sent: number;
    failed: number;
  }> {
    const now = params.createdAt ?? Date.now();
    if (params.dedupKey) {
      const prevTs = recentDedupKeys.get(params.dedupKey);
      if (prevTs && now - prevTs < 60 * 60 * 1000) {
        const existing = notificationHistory.find(
          (item) => item.dedupKey === params.dedupKey
        );
        if (existing) {
          return { record: existing, deduplicated: true, sent: 0, failed: 0 };
        }
      }
      recentDedupKeys.set(params.dedupKey, now);
      pruneDedupMap();
    }

    const typeClean = (params.type || 'ANNOUNCEMENT').trim();
    const targetTab = params.targetTab || getTargetTabForType(typeClean);
    const record: ServerNotificationRecord = {
      id:
        params.id ||
        `srv-${now}-${Math.random().toString(36).slice(2, 7)}`,
      ...(params.dedupKey ? { dedupKey: params.dedupKey } : {}),
      fellowshipId: FELLOWSHIP_ID,
      title: params.title.trim() || 'The Gideonites Alert',
      message: params.message.trim(),
      type: typeClean,
      targetRole: params.targetRole || 'ALL',
      ...(params.recipientUserId
        ? { recipientUserId: params.recipientUserId }
        : {}),
      ...(params.senderDeviceId
        ? { senderDeviceId: params.senderDeviceId }
        : {}),
      targetTab,
      readByJson: '[]',
      createdAt: now,
    };

    notificationHistory = [
      record,
      ...notificationHistory.filter((n) => n.id !== record.id),
    ].slice(0, 150);
    safeWriteJson(notifsStorePath, notificationHistory);

    if (!isServerless && sseClients.size > 0) {
      const ssePayload = `event: notification\ndata: ${JSON.stringify(record)}\n\n`;
      for (const res of sseClients) {
        try {
          res.write(ssePayload);
        } catch {
          sseClients.delete(res);
        }
      }
    }

    let sent = 0;
    let failed = 0;

    if (params.sendWebPush !== false && subscriptions.length > 0) {
      const pushPayload = JSON.stringify({
        id: record.id,
        title: record.title,
        message: record.message,
        type: record.type,
        targetTab: record.targetTab,
        url: `/?openNotifications=true&tab=${encodeURIComponent(record.targetTab)}`,
        tag: record.dedupKey || record.id,
        createdAt: record.createdAt,
      });

      const staleEndpoints = new Set<string>();
      const matchingSubs = subscriptions.filter((sub) =>
        isNotificationRelevant(record, sub.userId, sub.role)
      );

      await Promise.all(
        matchingSubs.map(async (sub) => {
          try {
            await sendNotification(sub.subscription, pushPayload, {
              TTL: 60 * 60 * 12,
              urgency:
                record.title.startsWith('URGENT') || record.type === 'EVENT'
                  ? 'high'
                  : 'normal',
            });
            sent += 1;
          } catch (err: unknown) {
            failed += 1;
            const statusCode =
              typeof err === 'object' && err !== null && 'statusCode' in err
                ? Number((err as { statusCode?: unknown }).statusCode)
                : 0;
            if (statusCode === 404 || statusCode === 410) {
              staleEndpoints.add(sub.endpoint);
            }
          }
        })
      );

      if (staleEndpoints.size > 0) {
        subscriptions = subscriptions.filter(
          (s) => !staleEndpoints.has(s.endpoint)
        );
        safeWriteJson(subsStorePath, subscriptions);
      }
    }

    return { record, deduplicated: false, sent, failed };
  }

  const app = express();
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      fellowshipId: FELLOWSHIP_ID,
      runtime: isServerless ? 'vercel-serverless' : 'node-server',
      sseSupported: !isServerless,
      pushConfigured: Boolean(vapid.publicKey && vapid.privateKey),
      persistentVapidKeys: vapid.persistent,
      subscriptionsCount: subscriptions.length,
      notificationsCount: notificationHistory.length,
    });
  });

  app.get('/api/push/vapid-public-key', (_req: Request, res: Response) => {
    res.json({
      publicKey: vapid.publicKey,
      persistent: vapid.persistent,
    });
  });

  app.post('/api/push/subscribe', (req: Request, res: Response) => {
    const body = req.body as {
      subscription?: PushSubscriptionPayload;
      userId?: string;
      role?: string;
      platform?: string;
    };
    const sub = body?.subscription;
    if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
      res.status(400).json({ error: 'Invalid Web Push subscription payload.' });
      return;
    }

    const nextEntry: StoredSubscription = {
      endpoint: sub.endpoint,
      subscription: sub,
      ...(body.userId ? { userId: body.userId } : {}),
      ...(body.role ? { role: body.role } : {}),
      ...(body.platform ? { platform: body.platform } : {}),
      updatedAt: Date.now(),
    };

    subscriptions = [
      nextEntry,
      ...subscriptions.filter((s) => s.endpoint !== sub.endpoint),
    ];
    safeWriteJson(subsStorePath, subscriptions);
    res.json({ ok: true, count: subscriptions.length });
  });

  app.post('/api/push/unsubscribe', (req: Request, res: Response) => {
    const body = req.body as { endpoint?: string };
    if (body?.endpoint) {
      subscriptions = subscriptions.filter((s) => s.endpoint !== body.endpoint);
      safeWriteJson(subsStorePath, subscriptions);
    }
    res.json({ ok: true, count: subscriptions.length });
  });

  app.post('/api/push/dispatch', async (req: Request, res: Response) => {
    const body = req.body as {
      id?: string;
      dedupKey?: string;
      title?: string;
      message?: string;
      type?: string;
      targetRole?: 'ALL' | 'ADMINISTRATOR' | 'EXECUTIVE';
      recipientUserId?: string;
      senderDeviceId?: string;
      targetTab?: string;
      createdAt?: number;
    };
    if (!body?.title && !body?.message) {
      res.status(400).json({ error: 'title or message is required.' });
      return;
    }
    const result = await dispatchNotification({
      id: body.id,
      dedupKey: body.dedupKey,
      title: body.title || 'The Gideonites Alert',
      message: body.message || '',
      type: body.type || 'ANNOUNCEMENT',
      targetRole: body.targetRole || 'ALL',
      recipientUserId: body.recipientUserId,
      senderDeviceId: body.senderDeviceId,
      targetTab: body.targetTab,
      createdAt: body.createdAt,
    });
    res.json({ ok: true, ...result });
  });

  app.post('/api/push/test', async (req: Request, res: Response) => {
    const body = req.body as {
      endpoint?: string;
      userId?: string;
      title?: string;
      message?: string;
    };
    const targets = body?.endpoint
      ? subscriptions.filter((s) => s.endpoint === body.endpoint)
      : body?.userId
      ? subscriptions.filter((s) => s.userId === body.userId)
      : subscriptions;

    const payload = JSON.stringify({
      id: `test-${Date.now()}`,
      title: body?.title || 'The Gideonites — Background Push Active',
      message:
        body?.message ||
        'Your device is ready to receive fellowship alerts even when the app is closed.',
      type: 'ANNOUNCEMENT',
      targetTab: 'home',
      url: '/?tab=home',
      tag: 'gideonites-push-test',
      createdAt: Date.now(),
    });

    let sent = 0;
    let failed = 0;
    const staleEndpoints = new Set<string>();

    await Promise.all(
      targets.map(async (sub) => {
        try {
          await sendNotification(sub.subscription, payload, {
            TTL: 300,
            urgency: 'high',
          });
          sent += 1;
        } catch (err: unknown) {
          failed += 1;
          const statusCode =
            typeof err === 'object' && err !== null && 'statusCode' in err
              ? Number((err as { statusCode?: unknown }).statusCode)
              : 0;
          if (statusCode === 404 || statusCode === 410) {
            staleEndpoints.add(sub.endpoint);
          }
        }
      })
    );

    if (staleEndpoints.size > 0) {
      subscriptions = subscriptions.filter(
        (s) => !staleEndpoints.has(s.endpoint)
      );
      safeWriteJson(subsStorePath, subscriptions);
    }

    res.json({
      ok: true,
      sent,
      failed,
      totalMatching: targets.length,
    });
  });

  app.get('/api/notifications', (req: Request, res: Response) => {
    const since = Number(req.query.since || 0);
    const userId =
      typeof req.query.userId === 'string' ? req.query.userId : undefined;
    const role =
      typeof req.query.role === 'string' ? req.query.role : undefined;

    const filtered = notificationHistory.filter((n) => {
      if (since > 0 && n.createdAt <= since) return false;
      if (userId || role) {
        return isNotificationRelevant(n, userId, role);
      }
      return true;
    });

    res.json({
      notifications: filtered,
      sseSupported: !isServerless,
    });
  });

  app.get('/api/notifications/stream', (req: Request, res: Response) => {
    if (isServerless) {
      res.status(204).end();
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write('event: connected\ndata: {"ok":true}\n\n');

    sseClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  return { app, vapid, dispatchNotification };
}
