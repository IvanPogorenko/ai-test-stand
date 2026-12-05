import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parse } from 'yaml';

function itemList(items, kind) {
  if (!Array.isArray(items) || items.length > 150) throw new Error('Некорректный список требований');
  return items.map(({ id, text, viewport }) => {
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,60}$/.test(id) ||
        typeof text !== 'string' || !text.trim() || text.length > 1000) throw new Error('Некорректный пункт чек-листа');
    return { id, text: text.trim(), kind, ...(viewport ? { viewport } : {}) };
  });
}

export function taskSnapshot(task, viewports) {
  if (typeof task.id !== 'string' || !/^[a-z0-9_-]{1,60}$/.test(task.id) ||
      typeof task.version !== 'string' || !task.version || typeof task.title !== 'string' || !task.title ||
      typeof task.prompt !== 'string' || !task.prompt.trim() || task.prompt.length > 20000) {
    throw new Error('Некорректное задание');
  }
  const requirements = itemList(task.requirements, 'functional');
  const adaptivity = itemList(task.adaptivity ?? [], 'adaptivity');
  const ids = [...requirements, ...adaptivity].map(({ id }) => id);
  if (!requirements.length || new Set(ids).size !== ids.length ||
      adaptivity.some(({ viewport }) => !viewports.some(({ id }) => id === viewport))) {
    throw new Error('Нужны уникальные пункты и согласованные размеры экранов');
  }
  return { id: task.id, version: task.version, title: task.title, prompt: task.prompt.trim(), requirements, adaptivity, viewports };
}

export async function configuration() {
  const config = parse(await readFile(resolve('experiments/experiment.yaml'), 'utf8'));
  const checkLimits = ['api', 'build', 'readiness', 'console', 'lighthouse'].every((key) =>
    Number.isInteger(config.limitsSeconds?.[key]) && config.limitsSeconds[key] >= 1 && config.limitsSeconds[key] <= 900);
  if (!checkLimits || !Number.isInteger(config.seed) ||
      !Number.isInteger(config.repetitions) || config.repetitions < 1 ||
      !Number.isInteger(config.auditRepeats) || config.auditRepeats < 1 ||
      !Number.isInteger(config.calibration?.aaRepeats) || config.calibration.aaRepeats < 4 || config.calibration.aaRepeats % 2 ||
      !Number.isInteger(config.calibration?.localRequests) || config.calibration.localRequests < 1 ||
      !Number.isFinite(config.calibration?.localRequestsPerSecond) || config.calibration.localRequestsPerSecond <= 0 ||
      !Array.isArray(config.viewports) || config.viewports.some((v) =>
        !/^[a-z][a-z0-9_-]*$/.test(v.id) || !Number.isInteger(v.width) || v.width < 1 ||
        !Number.isInteger(v.height) || v.height < 1)) throw new Error('Некорректная конфигурация протокола');
  if (config.api?.url !== 'https://api.tf.selcloud.ru/v1/chat/completions') throw new Error('Ожидается API Selectel Token Factory');
  const tolerance = config.calibration.lighthouseTolerance;
  if (tolerance !== null && ['performance', 'accessibility', 'best-practices', 'seo'].some((key) =>
    !Number.isFinite(tolerance?.[key]) || tolerance[key] < 0 || tolerance[key] > 100)) {
    throw new Error('Укажите допуски 0–100 для всех четырёх категорий Lighthouse');
  }
  config.tasks = config.tasks.map((task) => taskSnapshot({
    ...task,
    adaptivity: config.viewports.flatMap(({ id }) => config.adaptivityChecklist.map(({ id: check, text }) =>
      ({ id: id + '-' + check, text, viewport: id }))),
  }, config.viewports));
  return config;
}

export function generation(input, config) {
  const model = typeof input.model === 'string' ? input.model.trim() : null;
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : null;
  if (!model || model.length > 200 || !apiKey || apiKey.length > 500) throw new Error('Укажите ID модели и API-ключ Token Factory');
  if (input.parameters !== undefined && (!input.parameters || typeof input.parameters !== 'object' || Array.isArray(input.parameters))) {
    throw new Error('Параметры должны быть JSON-объектом');
  }
  const parameters = { ...config.api.parameters, ...input.parameters };
  const supported = new Set(['temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'seed', 'frequency_penalty', 'presence_penalty']);
  for (const [key, value] of Object.entries(parameters)) {
    if (!supported.has(key) || !Number.isFinite(value)) throw new Error('Неподдерживаемый параметр модели: ' + key);
  }
  return { model, apiKey, parameters };
}

export function customTask(input, config) {
  const requirements = Array.isArray(input.requirements)
    ? input.requirements.map((text, index) => ({ id: 'req-' + (index + 1), text })) : null;
  const adaptivity = config.tasks[0].adaptivity;
  return taskSnapshot({
    id: 'custom', version: '1', title: 'Пользовательское задание', prompt: input.prompt, requirements, adaptivity,
  }, config.viewports);
}
