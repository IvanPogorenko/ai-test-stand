import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { appendJson, checksums, now, readJson, results, runDir, writeJson } from '../shared/files.js';
import { job } from '../shared/jobs.js';
import { projectFromResponse, saveProject } from '../shared/project.js';
import { callModel, requestFor } from './model.js';
import { instrumentation } from './telemetry.js';

const nodeHost = () => ({ node: process.version, os: platform(), release: release(), arch: arch(),
  cpu: cpus()[0]?.model, cpus: cpus().length, memoryBytes: totalmem() });
const unavailable = (reason) => ({ status: 'unavailable', reason });

export function plannedRuns(config) {
  const plan = config.tasks.flatMap((task) =>
    Array.from({ length: config.repetitions }, (_, index) => ({ task, repetition: index + 1 })));
  const random = randomWithSeed(config.seed);
  for (let i = plan.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [plan[j], plan[i]] = [plan[i], plan[j]];
  }
  return plan;
}

export function randomWithSeed(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export async function registerRun(spec, config, environment) {
  const id = randomUUID();
  const manifest = {
    schema: 1, id, type: spec.type, seriesId: spec.seriesId ?? null, sequence: spec.sequence ?? null,
    repetition: spec.repetition ?? null, seed: config.seed, createdAt: now(), startedAt: null, finishedAt: null,
    status: 'queued', task: spec.task ?? null, model: spec.profile?.model ?? null,
    parameters: spec.profile?.parameters ?? null,
    modelSeed: spec.profile?.parameters?.seed ?? null, apiUrl: spec.profile ? config.api.url : null,
    protocolVersion: config.protocolVersion, limitsSeconds: config.limitsSeconds, auditRepeats: spec.auditRepeats ?? config.auditRepeats,
    lighthouseTolerance: config.calibration.lighthouseTolerance,
    environment: { ...environment, orchestrator: nodeHost() },
  };
  await writeJson(join(runDir(id), 'manifest.json'), manifest);
  return manifest;
}

export async function buildAndStart(id, limits) {
  try {
    return await job('build', { runId: id, limits }, limits.build + limits.readiness + 8);
  } catch (error) {
    return unavailable(error.message);
  }
}

export async function measure(id, limits, repeats, { consoleOnly = false, skipBrowser = false, followup = false } = {}) {
  try {
    return await job('audit', { runId: id, limits, repeats, consoleOnly, skipBrowser, followup },
      limits.console + (consoleOnly ? 0 : repeats * limits.lighthouse) + 30);
  } catch (error) {
    return unavailable(error.message);
  }
}

export async function executeRun(manifest, spec, config) {
  const dir = runDir(manifest.id);
  const started = performance.now();
  const journal = (stage, value) => appendJson(join(dir, 'journal.jsonl'), { time: now(), stage, ...value });

  manifest.startedAt = now();
  manifest.status = 'running';
  await writeJson(join(dir, 'manifest.json'), manifest);
  const trace = instrumentation(dir, true, manifest.id);
  const metrics = {
    api: unavailable('Контрольный артефакт'), build: unavailable('Нет исходных файлов'),
    readiness: unavailable('Сборка не завершилась успешно'),
    browser: unavailable('Приложение недоступно'),
  };
  try {
    let source = spec.source;
    if (spec.profile) {
      const request = requestFor(manifest.task, spec.profile);
      await writeJson(join(dir, 'request.json'), request);
      const data = await trace.phase('generation.api', () =>
        callModel(config.api.url, request, spec.profile.apiKey, config.limitsSeconds.api));
      const { content, rawBody, ...metric } = data;
      if (rawBody !== null) {
        const protectedBody = rawBody.replaceAll(spec.profile.apiKey, '[REDACTED]');
        await writeFile(join(dir, 'api-response.txt'), protectedBody, 'utf8');
      }
      metrics.api = metric;
      await journal('generation.api', metric);
      if (data.status !== 'passed') throw new Error(data.reason ?? 'Сбой API');
      if (content.includes(spec.profile.apiKey)) throw new Error('В исходном ответе обнаружен секрет');
      source = projectFromResponse(content);
    }

    await trace.phase('artifact.save', () => saveProject(join(dir, 'source'), source));
    await journal('artifact.save', { status: 'passed' });
    const runner = await trace.phase('runner.build-and-start', () => buildAndStart(manifest.id, config.limitsSeconds));
    metrics.build = runner.build ?? runner;
    metrics.readiness = runner.readiness ?? metrics.readiness;
    await journal('build', metrics.build);
    await journal('readiness', metrics.readiness);
    const launched = metrics.readiness.status === 'passed';
    metrics.browser = await trace.phase('verifier.measure', () =>
      measure(manifest.id, config.limitsSeconds, manifest.auditRepeats, {
        consoleOnly: spec.consoleOnly || !launched, skipBrowser: !launched,
      }));
    await journal('verifier.measure', { status: metrics.browser.status });
    manifest.status = metrics.readiness.status === 'passed' ? 'finished' : 'failed';
  } catch (error) {
    manifest.status = 'failed';
    manifest.reason = error.message;
    await journal('orchestrator', { status: 'failed', reason: error.message });
  }

  metrics.totalSeconds = (performance.now() - started) / 1000;
  manifest.finishedAt = now();
  await trace.close();
  await writeJson(join(dir, 'metrics.json'), metrics);
  await writeJson(join(dir, 'manifest.json'), manifest);
  await writeJson(join(dir, 'sha256.json'), await checksums(dir));
  return { manifest, metrics };
}

export async function fixture(name) {
  return readJson(join('experiments', 'fixtures', name + '.json'));
}

export async function recoverRuns() {
  const directory = join(results, 'runs');
  await mkdir(directory, { recursive: true });
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(directory, entry.name);
    const path = join(dir, 'manifest.json');
    const manifest = await readJson(path, null);
    if (manifest && ['queued', 'running'].includes(manifest.status)) {
      manifest.status = 'interrupted';
      manifest.finishedAt = now();
      manifest.reason = 'Оркестратор перезапущен во время операции';
      await writeJson(path, manifest);
      await appendJson(join(dir, 'journal.jsonl'), { time: now(), stage: 'orchestrator', status: 'interrupted' });
    }
  }
}

export async function loadRun(id) {
  const dir = runDir(id);
  const manifest = await readJson(join(dir, 'manifest.json'), null);
  if (!manifest) return null;
  const manual = await readJson(join(dir, 'manual.json'), null);
  const metrics = await readJson(join(dir, 'metrics.json'), null);
  return { manifest, manual, metrics };
}
