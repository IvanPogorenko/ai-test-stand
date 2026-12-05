import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const results = resolve(process.env.RESULTS_DIR || 'results');
export const now = () => new Date().toISOString();
export const isId = (id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && arguments.length === 2) return fallback;
    throw error;
  }
}

export async function writeJson(path, data) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await rename(temp, path);
}

export async function appendJson(path, data) {
  await appendFile(path, JSON.stringify(data) + '\n', 'utf8');
}

export async function list(path) {
  return readdir(path, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

export async function walk(path, parent = '') {
  const files = [];
  for (const entry of (await list(join(path, parent))).sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
    const relative = parent ? parent + '/' + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...await walk(path, relative));
    else if (entry.isFile()) files.push(relative);
    else throw new Error('В артефакте обнаружен специальный файл: ' + relative);
  }
  return files;
}

export function runDir(id) {
  if (!isId(id)) throw new Error('Недопустимый идентификатор прогона');
  return join(results, 'runs', id);
}

const mutable = /^(sha256\.json|manual\.json)$/;

export async function checksums(dir) {
  const digest = {};
  for (const path of await walk(dir)) {
    if (!mutable.test(path)) digest[path] = sha256(await readFile(join(dir, path)));
  }
  return digest;
}
