import express from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isId, runDir } from '../shared/files.js';
import { work } from '../shared/jobs.js';
import { build } from './build.js';

const app = express();
app.disable('x-powered-by');
app.get('/health', (_req, reply) => reply.json({ ok: true }));
app.get('/favicon.ico', (_req, reply) => reply.status(204).end());
app.use('/:id/', (req, reply, next) => {
  if (!isId(req.params.id)) return next();
  if (req.hostname.endsWith('.localhost') && req.hostname !== req.params.id + '.localhost') return next();
  const dist = join(runDir(req.params.id), 'dist');
  if (!existsSync(join(dist, 'index.html'))) return next();
  reply.set({
    'Content-Security-Policy': "default-src 'self'; connect-src 'self'; object-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  express.static(dist, { index: 'index.html', redirect: false, cacheControl: false })(req, reply, next);
});
app.listen(4173, process.env.LISTEN_HOST || '127.0.0.1');
await work('build', build);
