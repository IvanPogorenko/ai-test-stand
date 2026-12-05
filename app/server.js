import express from 'express';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isId, list, now, readJson, results, runDir, writeJson } from '../shared/files.js';
import { manualRecord } from '../shared/manual.js';
import { calibrate } from './calibration.js';
import { configuration, customTask, generation } from './config.js';
import { executeRun, fixture, loadRun, plannedRuns, recoverRuns, registerRun } from './runs.js';

const config = await configuration();
const app = express();
const previewOrigin = process.env.PREVIEW_ORIGIN || 'http://localhost:4173';
const environment = () => readJson(join(results, 'environment.json'), { status: 'unavailable', reason: 'Локальные данные окружения не записаны' });
let queue = Promise.resolve();
let exclusive = false;
let queued = 0;
let registrations = 0;

await recoverRuns();
for (const entry of await list(join(results, 'operations'))) {
  if (!entry.name.endsWith('.json')) continue;
  const path = join(results, 'operations', entry.name);
  const operation = await readJson(path);
  if (['queued', 'running'].includes(operation.status)) {
    await writeJson(path, { ...operation, status: 'interrupted', finishedAt: now() });
  }
}

function enqueue(execute) {
  queued += 1;
  queue = queue.then(execute).catch((error) => console.error(error.message)).finally(() => { queued -= 1; });
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

async function startOperation(type, response, execute) {
  if (exclusive || queued || registrations) return response.status(409).json({ error: 'Дождитесь завершения текущего прогона' });
  exclusive = true;
  const id = randomUUID();
  const path = join(results, 'operations', id + '.json');
  const operation = { id, type, status: 'queued', createdAt: now() };
  try { await writeJson(path, operation); } catch (error) { exclusive = false; throw error; }
  enqueue(async () => {
    try {
      Object.assign(operation, { startedAt: now(), status: 'running' });
      await writeJson(path, operation);
      Object.assign(operation, await execute(id, operation, path));
    } catch (error) {
      Object.assign(operation, { status: 'failed', error: error.message });
    } finally {
      exclusive = false;
      await writeJson(path, { ...operation, finishedAt: now() });
    }
  });
  return response.status(202).json(operation);
}

app.disable('x-powered-by');
app.use((_req, reply, next) => {
  reply.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; frame-src " + previewOrigin + ' http://*.localhost:*' +
      "; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; style-src 'self' 'unsafe-inline'",
  });
  next();
});
app.use('/api', (req, reply, next) => {
  const requestOrigin = req.headers.origin;
  const serverOrigin = 'http://' + req.headers.host;
  if (!['localhost', '127.0.0.1'].includes(req.hostname)) return reply.status(403).json({ error: 'Интерфейс доступен с локального адреса' });
  if (requestOrigin && requestOrigin !== serverOrigin) return reply.status(403).json({ error: 'Неверный origin' });
  if (['POST', 'PUT'].includes(req.method) && !req.is('application/json')) {
    return reply.status(415).json({ error: 'Ожидается JSON' });
  }
  next();
});
app.use('/api', express.json({ limit: '128kb' }));
app.get('/health', (_req, reply) => reply.json({ ok: true }));
app.get('/api/config', (_req, reply) => reply.json({
  tasks: config.tasks, viewports: config.viewports, previewOrigin,
  repetitions: config.repetitions, apiSeconds: config.limitsSeconds.api,
}));

app.get('/api/runs', async (_req, reply) => {
  const output = [];
  for (const dir of await list(join(results, 'runs'))) {
    if (!dir.isDirectory() || !isId(dir.name)) continue;
    const manifest = await readJson(join(runDir(dir.name), 'manifest.json'), null);
    if (manifest && manifest.type !== 'control') output.push(manifest);
  }
  reply.json(output.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
});

app.post('/api/runs', async (req, reply) => {
  if (exclusive) return reply.status(409).json({ error: 'Выполняется серия или проверка стенда' });
  let spec;
  try {
    const task = req.body.taskId ? config.tasks.find(({ id }) => id === req.body.taskId) : customTask(req.body, config);
    if (!task) throw new Error('Неизвестное задание');
    spec = { task, type: 'interactive', profile: generation(req.body, config) };
  } catch (error) { throw badRequest(error.message); }
  registrations += 1;
  try {
    const manifest = await registerRun(spec, config, await environment());
    enqueue(async () => {
      try { await executeRun(manifest, spec, config); } finally { spec.profile.apiKey = null; }
    });
    return reply.status(202).json({ id: manifest.id });
  } catch (error) {
    spec.profile.apiKey = null;
    throw error;
  } finally { registrations -= 1; }
});

app.get('/api/runs/:id', async (req, reply) => {
  if (!isId(req.params.id)) throw badRequest('Некорректный идентификатор');
  const run = await loadRun(req.params.id);
  if (!run) return reply.status(404).json({ error: 'Прогон не найден' });
  const launched = run.metrics?.readiness?.status === 'passed';
  const suffix = req.params.id + '/';
  const url = new URL(previewOrigin);
  // Chromium treats *.localhost as loopback. A separate origin keeps storage scoped to each artifact.
  if (url.hostname === 'localhost') url.hostname = req.params.id + '.localhost';
  url.pathname = suffix;
  return reply.json({ manifest: run.manifest, manual: run.manual,
    metrics: run.manual || !launched ? run.metrics : null, previewUrl: launched ? url.href : null });
});

app.put('/api/runs/:id/manual', async (req, reply) => {
  if (!isId(req.params.id)) throw badRequest('Некорректный идентификатор');
  const run = await loadRun(req.params.id);
  if (!run) return reply.status(404).json({ error: 'Прогон не найден' });
  if (run.metrics?.readiness?.status !== 'passed' || !run.manifest.task) {
    return reply.status(409).json({ error: 'Приложение недоступно для ручной проверки' });
  }
  let record;
  try { record = manualRecord(run.manifest.task, req.body.entries); } catch (error) { throw badRequest(error.message); }
  await writeJson(join(runDir(req.params.id), 'manual.json'), record);
  return reply.json(record);
});

app.post('/api/operations/:type', async (req, reply) => {
  const type = req.params.type;
  if (!['experiment', 'smoke', 'pilot', 'aa'].includes(type)) throw badRequest('Неизвестная операция');
  let profile;
  try { if (type === 'experiment') profile = generation(req.body, config); } catch (error) { throw badRequest(error.message); }
  return startOperation(type, reply, async (id, operation, path) => {
    try {
      const currentEnvironment = await environment();
      if (type !== 'experiment') {
        const report = await calibrate(type, config, currentEnvironment);
        return { status: report.status, report };
      }
      const warmup = { type: 'control', seriesId: id, source: await fixture('control'), auditRepeats: 1 };
      const control = await registerRun(warmup, config, currentEnvironment);
      const controlResult = await executeRun(control, warmup, config);
      operation.warmup = control.id;
      if (controlResult.metrics.readiness.status !== 'passed' || controlResult.metrics.browser.status !== 'measured' ||
        controlResult.metrics.browser.lighthouse?.[0]?.status !== 'measured') {
        throw new Error('Пробный прогон не прошёл. Изучите результаты контрольного артефакта ' + control.id);
      }
      const plan = plannedRuns(config);
      const runIds = [];
      operation.runs = runIds;
      operation.total = plan.length;
      operation.plan = plan.map(({ task, repetition }) => ({ taskId: task.id, taskVersion: task.version, repetition }));
      await writeJson(path, operation);
      for (const [index, unit] of plan.entries()) {
        const spec = { ...unit, type: 'experiment', seriesId: id, sequence: index + 1, profile };
        const run = await registerRun(spec, config, currentEnvironment);
        runIds.push(run.id);
        await writeJson(path, operation);
        const result = await executeRun(run, spec, config);
        if ([401, 403].includes(result.metrics.api.httpStatus)) {
          throw new Error('Token Factory отклонил ключ или доступ к модели');
        }
      }
      return { status: 'passed' };
    } finally { if (profile) profile.apiKey = null; }
  });
});

app.get('/api/operations/:id', async (req, reply) => {
  if (!isId(req.params.id)) throw badRequest('Некорректный идентификатор');
  const operation = await readJson(join(results, 'operations', req.params.id + '.json'), null);
  return operation ? reply.json(operation) : reply.status(404).json({ error: 'Операция не найдена' });
});

app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))));
app.use((error, _req, reply, _next) => {
  if (!error.status || error.status >= 500) console.error(error.message);
  reply.status(error.status || 500).json({ error: error.status && error.status < 500 ? error.message : 'Внутренняя ошибка стенда' });
});
app.listen(8080, process.env.LISTEN_HOST || '127.0.0.1');
