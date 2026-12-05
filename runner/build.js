import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { runDir, walk } from '../shared/files.js';

const vite = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));

async function buildVite(dir, seconds) {
  const started = performance.now();
  const log = [];
  let size = 0;
  const source = join(dir, 'source');
  const pages = (await walk(source)).filter((path) => path.endsWith('.html')).map((path) => join(source, path));
  const config = join(dir, 'vite.config.mjs');
  await writeFile(config, 'export default ' + JSON.stringify({
    root: source,
    base: './',
    publicDir: false,
    build: { outDir: join(dir, 'dist'), emptyOutDir: true, rollupOptions: { input: pages } }
  }));
  const outcome = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      vite, 'build', '--config', config, '--configLoader', 'native',
    ], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    function capture(chunk) {
      if (size >= 262144) return;
      log.push(chunk.subarray(0, 262144 - size));
      size += chunk.length;
    }
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      child.kill('SIGKILL');
    }, seconds * 1000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ status: expired ? 'timeout' : exitCode === 0 ? 'passed' : 'failed', exitCode, signal });
    });
  });
  await writeFile(join(dir, 'build.log'), Buffer.concat(log));
  return { ...outcome, seconds: (performance.now() - started) / 1000 };
}

async function readiness(dir, id, seconds) {
  const started = performance.now();
  let statusCode = null;
  let reason;
  try {
    const expected = await readFile(join(dir, 'dist', 'index.html'));
    const response = await fetch('http://127.0.0.1:4173/' + id + '/', {
      redirect: 'manual', signal: AbortSignal.timeout(seconds * 1000),
    });
    statusCode = response.status;
    const actual = Buffer.from(await response.arrayBuffer());
    if (statusCode === 200 && response.headers.get('content-type')?.includes('text/html') && actual.equals(expected)) {
      return { status: 'passed', statusCode, seconds: (performance.now() - started) / 1000 };
    }
    reason = 'HTTP-ответ отличается от собранной страницы';
  } catch (error) {
    reason = error.message;
  }
  const duration = (performance.now() - started) / 1000;
  return { status: duration >= seconds ? 'timeout' : 'failed', reason, statusCode, seconds: duration };
}

export async function build({ runId, limits }) {
  const dir = runDir(runId);
  await mkdir(dir, { recursive: true });
  await rm(join(dir, 'dist'), { recursive: true, force: true });
  const outcome = await buildVite(dir, limits.build);
  const start = outcome.status === 'passed'
    ? await readiness(dir, runId, limits.readiness)
    : { status: 'unavailable', reason: 'Сборка не завершилась успешно' };
  return { status: 'measured', build: outcome, readiness: start };
}
