import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { now, results, sleep, writeJson } from '../shared/files.js';
import { callModel } from './model.js';
import { fixture, executeRun, measure, registerRun, randomWithSeed } from './runs.js';
import { instrumentation } from './telemetry.js';

const categories = ['performance', 'accessibility', 'best-practices', 'seo'];
const median = (x) => { const s = x.slice().sort((a, b) => a - b); return (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2; };

async function localApi(config, calibrationId) {
  const response = await fixture('api-response');
  const body = JSON.stringify(response);
  const traceDirectory = join(results, 'calibration', calibrationId + '-traces');
  await mkdir(traceDirectory, { recursive: true });
  const server = createServer((request, reply) => {
    request.resume();
    request.once('end', () => reply.writeHead(200, { 'Content-Type': 'application/json' }).end(body));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const samples = [];
  const intervalMs = 1000 / config.calibration.localRequestsPerSecond;
  try {
    const send = () => callModel(url, { model: 'local-control' }, null, config.limitsSeconds.api);
    const sample = await send();
    for (let i = 0; i < config.calibration.localRequests; i++) {
      for (const enabled of (i % 2 ? [true, false] : [false, true])) {
        const wall = performance.now();
        const cpu = process.cpuUsage();
        const trace = instrumentation(traceDirectory, enabled, calibrationId + ':' + i);
        const value = await trace.phase('generation.api', send);
        await trace.close();
        if (value.status !== 'passed') throw new Error('Локальный API не ответил успешно');
        const totalMs = performance.now() - wall;
        if (totalMs < intervalMs) await sleep(intervalMs - totalMs);
        const used = process.cpuUsage(cpu);
        samples.push({ enabled, totalMs, apiMs: value.seconds * 1000,
          cpuMs: (used.user + used.system) / 1000, slotMs: performance.now() - wall });
      }
    }
    const stats = [true, false].map((enabled) => {
      const bucket = samples.filter((entry) => entry.enabled === enabled);
      const cpuMs = bucket.reduce((sum, entry) => sum + entry.cpuMs, 0);
      const wallMs = bucket.reduce((sum, entry) => sum + entry.slotMs, 0);
      return { tracing: enabled, medianTotalMs: median(bucket.map((r) => r.totalMs)),
        deadlineMisses: bucket.filter((entry) => entry.totalMs >= intervalMs).length,
        cpuPercentOfOneCore: cpuMs / wallMs * 100 };
    });
    const accuracy = ['input', 'output', 'total'].every((name, i) =>
      sample.tokens[name].value === [response.usage.prompt_tokens, response.usage.completion_tokens, response.usage.total_tokens][i]);
    return { status: accuracy ? 'passed' : 'failed', source: response, observed: sample.tokens, samples, stats,
      requestsPerSecond: config.calibration.localRequestsPerSecond,
      traceDirectory: 'calibration/' + calibrationId + '-traces',
      bottleneck: stats[0].cpuPercentOfOneCore < 80 && stats[0].deadlineMisses === 0 ? 'below_threshold' : 'above_threshold',
      tracingOverheadMedianMs: stats[0].medianTotalMs - stats[1].medianTotalMs };
  } finally { server.close(); }
}

function audited(samples) {
  return samples.every((sample) => sample.status === 'measured' && sample.console?.status === 'measured' &&
    sample.lighthouse?.length && sample.lighthouse.every(({ status }) => status === 'measured'));
}

function testConsole(metrics) {
  return metrics.browser?.console?.status === 'measured' && metrics.browser.console.errorCount === 1 &&
    metrics.browser.console.messages[0]?.text === 'STAND_KNOWN_CONSOLE_ERROR';
}

function ranges(audits) {
  return Object.fromEntries(categories.map((name) => {
    const values = audits.map((row) => row.scores[name]);
    return [name, Math.max(...values) - Math.min(...values)];
  }));
}

export async function calibrate(operation, config, environment) {
  const id = randomUUID();
  const result = { id, operation, status: 'passed', startedAt: now(), environment, seed: config.seed };
  const make = async (name, auditRepeats, consoleOnly = false) => {
    const spec = { type: 'control', seriesId: id, source: await fixture(name), auditRepeats, consoleOnly };
    const run = await registerRun(spec, config, environment);
    return executeRun(run, spec, config);
  };
  if (operation === 'smoke') {
    const knownError = await make('control', 1);
    const failedBuild = await make('build-failure', 1);
    result.controlRun = knownError.manifest.id;
    result.failedBuildRun = failedBuild.manifest.id;
    result.localApi = await localApi(config, id);
    result.checks = {
      build: knownError.metrics.build.status === 'passed' && failedBuild.metrics.build.status === 'failed' &&
        Number.isInteger(failedBuild.metrics.build.exitCode) && failedBuild.metrics.build.exitCode !== 0,
      readiness: knownError.metrics.readiness.status === 'passed' && failedBuild.metrics.readiness.status === 'unavailable',
      console: testConsole(knownError.metrics),
      audit: audited([knownError.metrics.browser]),
      staticAnalysis: knownError.metrics.browser?.lint?.status === 'measured',
      tokenTransfer: result.localApi.status === 'passed',
      orchestratorCpu: result.localApi.bottleneck === 'below_threshold',
    };
    if (!Object.values(result.checks).every(Boolean)) result.status = 'failed';
  } else if (operation === 'pilot') {
    const run = await make('control', config.auditRepeats);
    result.controlRun = run.manifest.id;
    if (audited([run.metrics.browser])) result.observedRanges = ranges(run.metrics.browser.lighthouse);
    else result.status = 'failed';
  } else if (operation === 'aa') {
    const control = await make('control', 0, true);
    result.controlRun = control.manifest.id;
    result.samples = [];
    const sequence = Array.from({ length: config.calibration.aaRepeats }, (_, i) =>
      i < config.calibration.aaRepeats / 2 ? 'A1' : 'A2');
    const rng = randomWithSeed(config.seed);
    for (let i = sequence.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [sequence[i], sequence[j]] = [sequence[j], sequence[i]];
    }
    if (control.metrics.readiness.status === 'passed') {
      for (const group of sequence) {
        result.samples.push({ group, ...await measure(control.manifest.id, config.limitsSeconds, 1, { followup: true }) });
      }
    }
    result.tolerance = config.calibration.lighthouseTolerance;
    if (result.samples.length !== sequence.length || !audited(result.samples)) result.status = 'failed';
    else {
      const counters = result.samples.map((row) => JSON.stringify([row.console.errorCount, row.console.pageErrorCount, row.lint]));
      result.exactMatch = counters.every((value) => value === counters[0]) &&
        result.samples.every((browser) => testConsole({ browser }));
      result.medianDifferences = Object.fromEntries(categories.map((name) => {
        const a = median(result.samples.filter(({ group }) => group === 'A1').map((row) => row.lighthouse[0].scores[name]));
        const b = median(result.samples.filter(({ group }) => group === 'A2').map((row) => row.lighthouse[0].scores[name]));
        return [name, Math.abs(a - b)];
      }));
      if (!result.exactMatch) result.status = 'failed';
      else if (!result.tolerance) result.status = 'tolerance_required';
      else if (categories.some((name) => result.medianDifferences[name] > result.tolerance[name])) result.status = 'failed';
    }
  }
  result.finishedAt = now();
  await writeJson(join(results, 'calibration', result.id + '.json'), result);
  return result;
}
