import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { results, runDir, writeJson } from '../shared/files.js';
import { work } from '../shared/jobs.js';
import { artifactUrl, lighthouseAudit, observeConsole } from './browser.js';
import { lint } from './lint.js';

async function audit(task) {
  const { id, runId, limits, repeats, consoleOnly, skipBrowser, followup } = task;
  const dir = runDir(runId);
  const destination = followup ? join(results, 'remeasurements', id) : join(dir, 'audits', id);
  await mkdir(destination, { recursive: true });
  const url = artifactUrl(runId);
  const console = skipBrowser ? { status: 'unavailable', reason: 'Приложение недоступно' }
    : await observeConsole(url, limits.console);
  const analysis = await lint(join(dir, 'source'));
  await writeJson(join(destination, 'console.json'), console);
  await writeJson(join(destination, 'lint.json'), analysis);
  const lighthouse = [];
  if (!consoleOnly) {
    for (let i = 0; i < repeats; i++) {
      const file = 'lighthouse-' + (i + 1) + '.json';
      const measurement = await lighthouseAudit(url, limits.lighthouse, join(destination, file));
      lighthouse.push({ repeat: i + 1, ...measurement, ...(measurement.lighthouse ? { file } : {}) });
    }
  }
  return { status: console.status === 'measured' ? 'measured' : 'partial', console, lint: analysis, lighthouse,
    rawDirectory: destination.slice(results.length + 1).replaceAll('\\', '/') };
}

const heartbeat = () => writeFile(join(tmpdir(), 'verifier-heartbeat'), '');
await heartbeat();
setInterval(() => heartbeat().catch((error) => console.error(error.message)), 3000).unref();
await work('audit', audit);
