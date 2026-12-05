import { spawnSync } from 'node:child_process';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256, writeJson } from './shared/files.js';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const [command, ...args] = process.argv.slice(2);
const services = ['app', 'runner', 'verifier'];
const runtimeEnv = { ...process.env };
delete runtimeEnv.SELECTEL_API_KEY;
if (process.getuid) runtimeEnv.STAND_UID ??= String(process.getuid());
if (process.getgid) runtimeEnv.STAND_GID ??= String(process.getgid());

function run(binary, args, options = {}) {
  const result = spawnSync(binary, args, { encoding: 'utf8', env: runtimeEnv, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr?.trim() || binary + ' завершился с кодом ' + result.status);
  return result.stdout?.trim();
}

function compose(args, verbose = false) {
  return run('docker', ['compose', ...args], { stdio: verbose ? 'inherit' : 'pipe' });
}

async function endpoint() {
  const settings = JSON.parse(compose(['config', '--format', 'json']));
  return 'http://127.0.0.1:' + settings.services.app.ports[0].published;
}

async function captureEnvironment() {
  const settings = JSON.parse(compose(['config', '--format', 'json']));
  const engine = JSON.parse(run('docker', ['version', '--format', '{{json .Server}}']));
  const dockerInfo = JSON.parse(run('docker', ['info', '--format', '{{json .}}']));
  let gitCommit = null;
  let gitDirty = null;
  try {
    gitCommit = run('git', ['rev-parse', 'HEAD']);
    gitDirty = Boolean(run('git', ['status', '--porcelain', '--untracked-files=normal']));
  } catch { /* A local workspace can exist before Git initialization. */ }
  const images = {};
  for (const service of services) {
    const id = compose(['ps', '-q', service]);
    const [container] = JSON.parse(run('docker', ['inspect', id]));
    const [image] = JSON.parse(run('docker', ['image', 'inspect', container.Image]));
    const limits = settings.services[service];
    images[service] = { configured: limits.image, id: image.Id, digests: image.RepoDigests ?? [],
      platform: image.Os + '/' + image.Architecture,
      limits: { cpus: limits.cpus, memoryBytes: limits.mem_limit } };
  }
  const recipe = await readFile('Dockerfile', 'utf8');
  return {
    capturedAt: new Date().toISOString(), gitCommit, gitDirty, images,
    lockSha256: sha256(await readFile('package-lock.json')),
    baseImages: Object.fromEntries([...recipe.matchAll(/^ARG (NODE_IMAGE|BROWSER_IMAGE)=(.+)$/gm)].map((m) => [m[1], m[2].trim()])),
    docker: { version: engine.Version, architecture: engine.Arch, os: engine.Os, compose: compose(['version', '--short']),
      kernel: dockerInfo.KernelVersion, cpus: dockerInfo.NCPU, memoryBytes: dockerInfo.MemTotal },
    host: { os: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, cpus: cpus().length, memoryBytes: totalmem() },
  };
}

async function up() {
  await mkdir('results', { recursive: true });
  compose(['up', '--build', '--wait', '--wait-timeout', '150'], true);
  await writeJson(join('results', 'environment.json'), await captureEnvironment());
  console.log('Стенд открыт на ' + await endpoint());
}

async function request(path, configuration, options) {
  const response = await fetch(configuration + path, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? 'HTTP ' + response.status);
  return payload;
}

async function operation(type, payload = {}) {
  await up();
  const url = await endpoint();
  const initial = await request('/api/operations/' + type, url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  let previous;
  for (;;) {
    const value = await request('/api/operations/' + initial.id, url);
    const summary = value.status + (value.total ? ' · ' + (value.runs?.length ?? 0) + '/' + value.total : '');
    if (summary !== previous) console.log(type + ' ' + initial.id + ' · ' + summary);
    previous = summary;
    if (!['queued', 'running'].includes(value.status)) {
      if (value.report) console.log('results/calibration/' + value.report.id + '.json');
      if (value.error) console.error(value.error);
      if (value.status !== 'passed') process.exitCode = 1;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

try {
  if (command === 'up') await up();
  else if (command === 'down') compose(['down'], true);
  else if (['smoke', 'pilot', 'aa'].includes(command)) await operation(command);
  else if (command === 'experiment') {
    const apiKey = process.env.SELECTEL_API_KEY;
    const model = args[0] || process.env.SELECTEL_MODEL_ID;
    const parameters = args[1] ? JSON.parse(args[1]) : {};
    if (!apiKey || !model) throw new Error('Укажите модель и API-ключ в интерфейсе либо в переменных SELECTEL_MODEL_ID и SELECTEL_API_KEY текущего процесса');
    await operation(command, { apiKey, model, parameters });
  } else if (command === 'verify' || command === 'analyze') {
    if (command === 'verify' && !args.includes('--integrity-only')) await up();
    else compose(['build', 'verifier'], true);
    compose(['run', '--rm', '--no-deps', 'verifier', 'node', 'verifier/' + command + '.js', ...args], true);
  } else throw new Error('Доступные команды: up, down, smoke, pilot, aa, experiment, analyze, verify');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
