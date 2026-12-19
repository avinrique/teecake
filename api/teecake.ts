import type { IncomingMessage, ServerResponse } from 'node:http';
import { startServer } from '../server.ts';

let app: ReturnType<typeof startServer>;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    app ??= startServer(true);
    const express = await app;
    express(req, res);
  } catch (error) {
    console.error('TeeCake initialization failed:', error);
    res.statusCode = 503;
    res.end('TeeCake is unavailable');
  }
}
