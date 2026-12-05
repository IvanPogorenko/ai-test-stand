import { performance } from 'node:perf_hooks';

export const systemPrompt = 'Сгенерируй клиентское веб-приложение с нуля. Верни ровно один JSON-объект вида {"files":[{"path":"index.html","content":"..."}]}. Должен быть корневой index.html. Допустимы только HTML, CSS и JavaScript. Пути относительные, имена латиницей. Файлы должны работать при статической сборке Vite с base "./". Используй локальные относительные импорты и type="module" для модульных скриптов. Не используй сервер, CDN, внешние запросы, пакеты npm или сетевые ресурсы.';

export function requestFor(task, profile) {
  return {
    ...profile.parameters,
    model: profile.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: task.prompt + '\n\nОбязательные требования:\n' +
        task.requirements.map(({ text }, index) => (index + 1) + '. ' + text).join('\n') },
    ],
  };
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0
    ? { status: 'measured', value }
    : { status: 'no_data', value: null };
}

export async function callModel(url, request, key, seconds) {
  const start = performance.now();
  const signal = AbortSignal.timeout(seconds * 1000);
  let body = null;
  let parsed = null;
  let httpStatus = null;
  let reason;
  let status = 'failed';
  try {
    const response = await fetch(url, {
      method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify(request),
    });
    httpStatus = response.status;
    body = await response.text();
    try { parsed = JSON.parse(body); } catch { reason = 'Ответ модели не является JSON'; }
    if (!response.ok) reason = 'API вернул HTTP ' + httpStatus;
    else if (typeof parsed?.choices?.[0]?.message?.content === 'string') status = 'passed';
    else reason ??= 'В ответе API нет содержимого сообщения';
  } catch (error) {
    status = signal.aborted ? 'timeout' : 'failed';
    reason = error.message;
  }
  return {
    status, reason, httpStatus, seconds: (performance.now() - start) / 1000, rawBody: body,
    content: parsed?.choices?.[0]?.message?.content,
    returnedModel: typeof parsed?.model === 'string' ? parsed.model : null,
    finishReason: parsed?.choices?.[0]?.finish_reason ?? null,
    tokens: {
      input: tokenCount(parsed?.usage?.prompt_tokens),
      output: tokenCount(parsed?.usage?.completion_tokens),
      total: tokenCount(parsed?.usage?.total_tokens),
    },
  };
}
