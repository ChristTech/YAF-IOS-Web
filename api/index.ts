import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request, Response } from 'express';
import { createApiApp } from '../server-api.ts';

const { app } = createApiApp({ serverless: true });

app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API route not found.' });
});

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  const rawUrl = req.url || '/';
  const parsed = new URL(rawUrl, 'http://localhost');
  const vpath = parsed.searchParams.get('__vpath');
  if (vpath !== null) {
    parsed.searchParams.delete('__vpath');
    const qs = parsed.searchParams.toString();
    const cleanSubpath = vpath.replace(/^\/+/, '');
    req.url = `/api/${cleanSubpath}${qs ? `?${qs}` : ''}`;
  }
  app(req as unknown as Request, res as unknown as Response);
}
