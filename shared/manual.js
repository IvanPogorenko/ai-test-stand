import { now, sha256 } from './files.js';

export const manualStatuses = ['passed', 'failed', 'unverified', 'not_applicable'];

export function summary(items) {
  const counts = Object.fromEntries(manualStatuses.map((status) => [status, 0]));
  for (const item of items) counts[item.status] += 1;
  const applicable = items.length - counts.not_applicable;
  return { ...counts, applicable, confirmedPercent: applicable ? 100 * counts.passed / applicable : null };
}

export function manualRecord(task, entries) {
  if (!Array.isArray(entries)) throw new Error('Нужен список ручных отметок');
  const expected = [...task.requirements, ...task.adaptivity];
  const entryMap = new Map(entries.map((entry) => [entry?.id, entry]));
  if (entries.length !== expected.length || entryMap.size !== expected.length) {
    throw new Error('Каждый пункт чек-листа должен присутствовать ровно один раз');
  }
  const normalized = expected.map((item) => {
    const entry = entryMap.get(item.id);
    if (!entry || !manualStatuses.includes(entry.status) || (item.kind === 'functional' && entry.status === 'not_applicable')) {
      throw new Error('Некорректный статус для пункта ' + item.id);
    }
    if (typeof entry.note !== 'string' || entry.note.length > 2000 ||
      (entry.status !== 'unverified' && !entry.note.trim())) {
      throw new Error('Укажите наблюдение для пункта ' + item.id);
    }
    return { id: item.id, status: entry.status, note: entry.note.trim() };
  });
  const functional = summary(normalized.slice(0, task.requirements.length));
  const adaptivity = summary(normalized.slice(task.requirements.length));
  const content = {
    capturedAt: now(), entries: normalized, functional, adaptivity,
    allRequiredConfirmed: functional.passed === task.requirements.length,
    hasConfirmedFailure: functional.failed > 0,
    complete: functional.unverified === 0,
  };
  return { ...content, sha256: sha256(JSON.stringify(content)) };
}

export function verifyManual(task, record) {
  const { sha256: expectedHash, ...content } = record;
  if (expectedHash !== sha256(JSON.stringify(content))) throw new Error('Контрольная сумма ручных отметок');
  const expected = manualRecord(task, record.entries);
  for (const field of ['entries', 'functional', 'adaptivity', 'allRequiredConfirmed', 'hasConfirmedFailure', 'complete']) {
    if (JSON.stringify(expected[field]) !== JSON.stringify(record[field])) throw new Error('Ручные отметки: ' + field);
  }
}
