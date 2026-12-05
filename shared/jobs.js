import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isId, list, now, readJson, results, sleep, writeJson } from './files.js';

function directory(kind) {
  return join(results, 'jobs', kind);
}

export async function job(kind, payload, seconds) {
  const id = randomUUID();
  const dir = directory(kind);
  const started = performance.now();
  const expiresAt = Date.now() + seconds * 1000;
  await writeJson(join(dir, id + '.json'), { id, ...payload, queuedAt: now(), expiresAt });
  while (performance.now() - started <= seconds * 1000) {
    const result = await readJson(join(dir, id + '.result.json'), null);
    if (result !== null) return result;
    await sleep(175);
  }
  throw new Error('Истёк лимит ожидания ' + kind + ': ' + id);
}

export async function work(kind, handler, heartbeat = async () => {}) {
  const dir = directory(kind);
  const handled = new Set();
  for (;;) {
    await heartbeat();
    const pending = [];
    for (const { name } of await list(dir)) {
      const id = name.slice(0, -5);
      if (!name.endsWith('.json') || !isId(id) || handled.has(id)) continue;
      const output = join(dir, id + '.result.json');
      if (await readJson(output, null) !== null) {
        handled.add(id);
        continue;
      }
      pending.push({ task: await readJson(join(dir, name)), output });
    }
    pending.sort((a, b) => a.task.queuedAt.localeCompare(b.task.queuedAt));
    for (const { task, output } of pending) {
      let result;
      try {
        result = Date.now() > task.expiresAt
          ? { status: 'unavailable', reason: 'Лимит ожидания истёк до начала работы' }
          : await handler(task);
      } catch (error) {
        result = { status: 'unavailable', reason: error.message };
      }
      await writeJson(output, result);
      handled.add(task.id);
    }
    await sleep(175);
  }
}
