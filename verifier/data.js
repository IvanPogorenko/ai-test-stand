import { join } from 'node:path';
import { isId, list, readJson, results, runDir } from '../shared/files.js';
import { describe, exactInterval } from './statistics.js';

export const categories = ['performance', 'accessibility', 'best-practices', 'seo'];
export const metricKeys = ['apiSeconds', 'buildSeconds', 'readinessSeconds', 'totalSeconds', 'inputTokens',
  'outputTokens', 'consoleErrors', 'pageErrors', 'htmlFindings', 'cssFindings', 'jsFindings', ...categories];

export async function savedRuns() {
  const runs = [];
  for (const directory of await list(join(results, 'runs'))) {
    if (!directory.isDirectory() || !isId(directory.name)) continue;
    const path = runDir(directory.name);
    const manifest = await readJson(join(path, 'manifest.json'), null);
    if (!manifest || ['queued', 'running'].includes(manifest.status)) continue;
    runs.push({ manifest, metrics: await readJson(join(path, 'metrics.json'), null), manual: await readJson(join(path, 'manual.json'), null) });
  }
  return runs.sort((a, b) => (a.manifest.sequence ?? 0) - (b.manifest.sequence ?? 0) ||
    a.manifest.createdAt.localeCompare(b.manifest.createdAt));
}

export function records(runs) {
  return runs.map(({ manifest, metrics, manual }) => {
    const browser = metrics?.browser;
    const status = (entry) => entry?.status ?? 'unavailable';
    const lighthouse = Object.fromEntries(categories.map((name) =>
      [name, describe((browser?.lighthouse ?? []).map(({ scores }) => scores?.[name]))]));
    return {
      series: manifest.seriesId, run: manifest.id, task: manifest.task?.id, taskVersion: manifest.task?.version,
      model: manifest.model, sequence: manifest.sequence, repetition: manifest.repetition,
      runStatus: manifest.status, buildStatus: status(metrics?.build), readinessStatus: status(metrics?.readiness),
      apiStatus: status(metrics?.api), consoleStatus: status(browser?.console),
      observedFunctionality: Boolean(manual), manualComplete: manual?.complete ?? false,
      functionalPass: manual?.allRequiredConfirmed ?? false, functionalFailure: manual?.hasConfirmedFailure ?? false,
      functionalPercent: manual?.functional.confirmedPercent ?? null, adaptivePercent: manual?.adaptivity.confirmedPercent ?? null,
      unverifiedFunctional: manual?.functional.unverified ?? null, unverifiedAdaptivity: manual?.adaptivity.unverified ?? null,
      apiSeconds: metrics?.api?.seconds ?? null, buildSeconds: metrics?.build?.seconds ?? null,
      readinessSeconds: metrics?.readiness?.seconds ?? null, totalSeconds: metrics?.totalSeconds ?? null,
      inputTokens: metrics?.api?.tokens?.input?.value ?? null, outputTokens: metrics?.api?.tokens?.output?.value ?? null,
      consoleErrors: browser?.console?.errorCount ?? null, pageErrors: browser?.console?.pageErrorCount ?? null,
      htmlFindings: browser?.lint?.tools?.html?.count ?? null, cssFindings: browser?.lint?.tools?.css?.count ?? null,
      jsFindings: browser?.lint?.tools?.js?.count ?? null,
      ...Object.fromEntries(categories.map((name) => [name, lighthouse[name].median])),
      ...Object.fromEntries(categories.map((name) => [name + 'Range', lighthouse[name].range])),
    };
  });
}

export function summarize(rows) {
  const groups = Map.groupBy(rows, (row) => row.series + '/' + row.task + '/' + row.taskVersion);
  return Array.from(groups, ([group, subset]) => {
    const launched = subset.filter((row) => row.readinessStatus === 'passed');
    const complete = launched.filter((row) => row.manualComplete);
    const conclusivelyChecked = launched.filter((row) => row.functionalPass || row.functionalFailure);
    const failures = conclusivelyChecked.filter((row) => row.functionalFailure);
    return {
      group, runs: subset.length, launched: launched.length, manualComplete: complete.length,
      manualCompletePercent: launched.length ? 100 * complete.length / launched.length : null,
      withoutConclusiveReview: launched.length - conclusivelyChecked.length,
      conclusivelyChecked: conclusivelyChecked.length,
      incompleteButFailed: failures.filter((row) => !row.manualComplete).length,
      confirmedFailures: failures.length,
      discrepancyPercent: conclusivelyChecked.length ? 100 * failures.length / conclusivelyChecked.length : null,
      ci95Percent: exactInterval(failures.length, conclusivelyChecked.length),
      counterexamples: failures.map((row) => row.run),
      metrics: Object.fromEntries(metricKeys.map((key) => {
        const stats = describe(subset.map((row) => row[key]));
        return [key, { ...stats, coveragePercent: 100 * stats.n / subset.length }];
      })),
    };
  });
}
