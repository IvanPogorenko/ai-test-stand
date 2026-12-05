import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checksums, isId, now, readJson, results, runDir, writeJson } from '../shared/files.js';
import { job } from '../shared/jobs.js';
import { verifyManual } from '../shared/manual.js';
import { categories, records, savedRuns, summarize } from './data.js';
import { describe } from './statistics.js';

const flags = process.argv.slice(2);
const series = flags.find((value) => !value.startsWith('--'));
if (series && !isId(series)) throw new Error('Некорректный UUID серии');
const integrityOnly = flags.includes('--integrity-only');
const controls = flags.includes('--control');
const exactOnly = flags.includes('--exact-only');
const runs = (await savedRuns()).filter(({ manifest }) =>
  (!series || manifest.seriesId === series) && (!controls || manifest.type === 'control'));
if (!runs.length) throw new Error('Подходящие сохранённые прогоны отсутствуют');

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const status = (measure) => measure?.status ?? 'unavailable';
const summaryOfLint = (browser) => Object.fromEntries(Object.entries(browser?.lint?.tools ?? {})
  .map(([kind, tool]) => [kind, { status: tool.status, count: tool.count, lines: tool.lines }]));

async function checkRun({ manifest, metrics, manual }) {
  const dir = runDir(manifest.id);
  const errors = [];
  const report = { run: manifest.id, errors };
  const expected = await readJson(join(dir, 'sha256.json'));
  if (!equal(expected, await checksums(dir))) {
    errors.push('Контрольные суммы файлов');
    return report;
  }
  if (manual) {
    try { verifyManual(manifest.task, manual); } catch (error) { errors.push(error.message); }
  }
  if (!metrics) {
    errors.push('Файл измерений отсутствует');
    return report;
  }
  const body = await readFile(join(dir, 'api-response.txt'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  let usage;
  try { usage = JSON.parse(body)?.usage; } catch { /* The raw failure response may have been non-JSON. */ }
  if (metrics.api?.tokens) {
    for (const [field, raw] of [['input', 'prompt_tokens'], ['output', 'completion_tokens'], ['total', 'total_tokens']]) {
      const expected = Number.isSafeInteger(usage?.[raw]) && usage[raw] >= 0 ? usage[raw] : null;
      if (metrics.api.tokens[field]?.value !== expected ||
          metrics.api.tokens[field]?.status !== (expected === null ? 'no_data' : 'measured')) errors.push('Токены API: ' + field);
    }
  }
  if (integrityOnly || metrics.build.status === 'unavailable') return report;

  const id = randomUUID();
  await mkdir(runDir(id), { recursive: true });
  await cp(join(dir, 'source'), join(runDir(id), 'source'), { recursive: true });
  const limits = manifest.limitsSeconds;
  const rebuilt = await job('build', { runId: id, limits }, limits.build + limits.readiness + 8);
  report.replay = { id, build: rebuilt };
  if (status(metrics.build) !== status(rebuilt.build) ||
      status(metrics.readiness) !== status(rebuilt.readiness) ||
      metrics.build.exitCode !== rebuilt.build?.exitCode) errors.push('Статусы или код выхода сборки и запуска');
  const launched = rebuilt.readiness?.status === 'passed';
  if (!metrics.browser?.lint) return report;
  const repeats = exactOnly || !launched ? 0 : (metrics.browser.lighthouse?.length ?? 0);
  const repeated = await job('audit', {
    runId: id, limits, repeats, consoleOnly: !repeats, skipBrowser: !launched, followup: true,
  }, limits.console + repeats * limits.lighthouse + 30);
  report.replay.browser = repeated;
  if (!equal(summaryOfLint(metrics.browser), summaryOfLint(repeated))) errors.push('Счётчики статического анализа');
  if (status(metrics.browser.console) !== status(repeated.console) ||
      metrics.browser.console?.errorCount !== repeated.console?.errorCount ||
      metrics.browser.console?.pageErrorCount !== repeated.console?.pageErrorCount) errors.push('Счётчики и статус консоли');
  if (!repeats) return report;
  if (!equal(metrics.browser.lighthouse.map(status), (repeated.lighthouse ?? []).map(status))) errors.push('Статусы аудитов Lighthouse');
  const tolerance = manifest.lighthouseTolerance;
  if (!tolerance) {
    errors.push('В манифесте нет допуска Lighthouse. Его нужно зафиксировать после пилота.');
    return report;
  }
  for (const name of categories) {
    const median = (data) => describe((data ?? []).map((audit) => audit.scores?.[name])).median;
    const before = median(metrics.browser.lighthouse);
    const after = median(repeated.lighthouse);
    if ((before === null) !== (after === null) || (before !== null && Math.abs(before - after) > tolerance[name])) errors.push('Lighthouse: ' + name);
  }
  return report;
}

const entries = [];
for (const run of runs) {
  try { entries.push(await checkRun(run)); } catch (error) { entries.push({ run: run.manifest.id, errors: [error.message] }); }
}
const analysis = [];
for (const seriesId of new Set(runs.filter(({ manifest }) => manifest.type === 'experiment').map(({ manifest }) => manifest.seriesId))) {
  const saved = await readJson(join(results, 'processed', seriesId, 'summary.json'), null);
  const raw = runs.filter(({ manifest }) => manifest.seriesId === seriesId && manifest.type === 'experiment');
  analysis.push({ series: seriesId, status: saved === null ? 'not_available' : equal(saved, summarize(records(raw))) ? 'passed' : 'failed' });
}
const outcome = {
  checkedAt: now(), series: series ?? null, integrityOnly, exactOnly, entries, analysis,
  passed: entries.every(({ errors }) => !errors.length) && analysis.every(({ status }) => status !== 'failed'),
};
const name = randomUUID() + '.json';
await writeJson(join(results, 'verification', name), outcome);
console.log('results/verification/' + name);
if (!outcome.passed) process.exitCode = 1;
