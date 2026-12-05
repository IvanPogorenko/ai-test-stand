const form = document.querySelector('#generation');
const list = document.querySelector('#run-list');
const detail = document.querySelector('#detail');
const actionStatus = document.querySelector('#action-status');
const field = (name) => form.elements.namedItem(name);
const config = await get('/api/config');
let selectedId;
let selectedStatus;

const states = {
  queued: 'В очереди', running: 'Выполняется', finished: 'Готов к проверке', failed: 'Сбой',
  interrupted: 'Прерван', passed: 'Успешно', measured: 'Измерено', partial: 'Частично',
  timeout: 'Тайм-аут', unavailable: 'Недоступно', no_data: 'Нет данных', not_applicable: 'Не применимо',
  unverified: 'Не проверено',
};

function element(tag, value) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  return node;
}

async function get(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function send(path, method, data) {
  return get(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
}

function notify(message, error = false) {
  actionStatus.textContent = message;
  actionStatus.classList.toggle('error', error);
}

for (const task of config.tasks) field('task').add(new Option(task.title, task.id));
field('task').addEventListener('change', () => {
  const task = config.tasks.find(({ id }) => id === field('task').value);
  field('prompt').value = task?.prompt ?? '';
  field('requirements').value = task?.requirements.map(({ text }) => text).join('\n') ?? '';
  field('prompt').readOnly = Boolean(task);
  field('requirements').readOnly = Boolean(task);
});

function profile() {
  const parameters = field('parameters').value.trim() ? JSON.parse(field('parameters').value) : {};
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw new Error('Параметры должны быть JSON-объектом');
  return { model: field('model').value, apiKey: field('key').value, parameters };
}

async function refresh() {
  const runs = await get('/api/runs');
  list.replaceChildren();
  if (!runs.length) list.append(element('p', 'Прогонов пока нет.'));
  for (const run of runs) {
    const button = element('button');
    button.type = 'button';
    button.className = 'run';
    button.setAttribute('aria-current', String(selectedId === run.id));
    const state = element('span', states[run.status] ?? run.status);
    state.className = 'state';
    const date = new Date(run.createdAt).toLocaleString('ru');
    button.append(element('span', run.task.title), state, element('small', [date, run.model].filter(Boolean).join(' · ')));
    button.onclick = () => select(run.id, true).catch((error) => notify(error.message, true));
    list.append(button);
  }
  const selected = runs.find(({ id }) => id === selectedId);
  if (selected && selected.status !== selectedStatus) await select(selected.id);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const data = await send('/api/runs', 'POST', {
      ...profile(), taskId: field('task').value, prompt: field('prompt').value,
      requirements: field('requirements').value.split('\n').map((line) => line.trim()).filter(Boolean),
    });
    field('key').value = '';
    notify('Прогон поставлен в очередь.');
    await select(data.id, true);
    await refresh();
  } catch (error) { notify(error.message, true); } finally { button.disabled = false; }
});

document.querySelector('#experiment').addEventListener('click', async (event) => {
  if (!field('key').reportValidity() || !field('model').reportValidity()) return;
  const total = config.tasks.length * config.repetitions;
  if (!window.confirm('Запустить серию из ' + total + ' обращений к Token Factory? Будет использован баланс вашего аккаунта.')) return;
  event.currentTarget.disabled = true;
  const button = event.currentTarget;
  try {
    const { id } = await send('/api/operations/experiment', 'POST', profile());
    field('key').value = '';
    for (;;) {
      const current = await get('/api/operations/' + id);
      notify('Серия ' + id.slice(0, 8) + ' · ' + (current.runs?.length ?? 0) + '/' + total + ' · ' +
        (states[current.status] ?? current.status) + (current.error ? ' · ' + current.error : ''), Boolean(current.error));
      if (!['queued', 'running'].includes(current.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  } catch (error) { notify(error.message, true); } finally { button.disabled = false; }
});

function preview(run, section) {
  const panel = element('section');
  panel.append(document.querySelector('#preview').content.cloneNode(true));
  panel.querySelector('a').href = run.previewUrl;
  const frame = panel.querySelector('iframe');
  frame.src = run.previewUrl;
  const sizes = panel.querySelector('.sizes');
  for (const view of run.manifest.task.viewports) {
    const button = element('button', view.title + ' · ' + view.width + '×' + view.height);
    button.type = 'button';
    button.setAttribute('aria-pressed', 'false');
    button.onclick = () => {
      for (const control of sizes.children) control.setAttribute('aria-pressed', String(control === button));
      frame.style.width = view.width + 'px';
      frame.style.height = view.height + 'px';
    };
    sizes.append(button);
  }
  sizes.firstElementChild?.click();
  section.append(panel);
  return sizes;
}

const labels = { passed: 'Выполнено', failed: 'Не выполнено', unverified: 'Не удалось проверить', not_applicable: 'Не применимо' };

function addChecklist(run, sizes) {
  const manual = element('form');
  const stored = new Map(run.manual?.entries.map((item) => [item.id, item]));
  const controls = [];
  function group(title, items, allowNotApplicable) {
    const fieldset = element('fieldset');
    fieldset.append(element('legend', title));
    for (const item of items) {
      const row = element('div');
      row.className = 'check';
      const text = element('span', item.text);
      const state = element('select');
      state.ariaLabel = 'Статус. ' + item.text;
      state.add(new Option('Выберите статус', ''));
      for (const status of ['passed', 'failed', 'unverified', ...(allowNotApplicable ? ['not_applicable'] : [])]) {
        state.add(new Option(labels[status], status));
      }
      const note = element('input');
      note.type = 'text';
      note.maxLength = 2000;
      note.placeholder = 'Наблюдение';
      note.ariaLabel = 'Наблюдение. ' + item.text;
      state.required = true;
      state.value = stored.get(item.id)?.status ?? '';
      note.value = stored.get(item.id)?.note ?? '';
      state.onchange = () => { note.required = state.value !== 'unverified'; };
      state.onchange();
      row.append(text, state, note);
      fieldset.append(row);
      controls.push({ id: item.id, state, note });
    }
    manual.append(fieldset);
  }
  manual.append(element('h3', 'Ручная проверка'));
  group('Обязательные требования', run.manifest.task.requirements, false);
  for (const [index, viewport] of run.manifest.task.viewports.entries()) {
    const items = run.manifest.task.adaptivity.filter((item) => item.viewport === viewport.id);
    if (!items.length) continue;
    const jump = element('button', 'Показать ' + viewport.width + '×' + viewport.height);
    jump.type = 'button';
    jump.className = 'ghost';
    jump.onclick = () => { sizes.children[index]?.click(); sizes.scrollIntoView({ block: 'center' }); };
    manual.append(jump);
    group('Адаптивность · ' + viewport.title, items, true);
  }
  const button = element('button', 'Сохранить ручную проверку');
  button.type = 'submit';
  const status = element('p');
  status.className = 'status';
  status.role = 'status';
  manual.append(button, status);
  manual.onsubmit = async (event) => {
    event.preventDefault();
    button.disabled = true;
    try {
      await send('/api/runs/' + run.manifest.id + '/manual', 'PUT', {
        entries: controls.map(({ id, state, note }) => ({ id, status: state.value, note: note.value })),
      });
      await select(run.manifest.id);
      detail.querySelector('#metrics')?.scrollIntoView({ block: 'start' });
    } catch (error) {
      status.textContent = error.message;
      status.classList.add('error');
    } finally { button.disabled = false; }
  };
  return manual;
}

const number = (value) => Number.isFinite(value) ? new Intl.NumberFormat('ru', { maximumFractionDigits: 3 }).format(value) : '—';
const state = (entry) => states[entry?.status] ?? 'Недоступно';

function metricsPanel(run) {
  const section = element('section');
  section.id = 'metrics';
  const metrics = run.metrics;
  section.append(element('h3', 'Измерения'));
  const table = element('table');
  table.className = 'metrics';
  function row(name, value) {
    const line = element('tr');
    const header = element('th', name);
    header.scope = 'row';
    line.append(header, element('td', value));
    table.append(line);
  }
  if (run.manual) {
    for (const [label, result] of [['Функциональность', run.manual.functional], ['Адаптивность', run.manual.adaptivity]]) {
      row(label, number(result.confirmedPercent) + '% подтверждено · ' + result.unverified + ' без проверки');
    }
    row('Все обязательные пункты', run.manual.allRequiredConfirmed ? 'Подтверждены' :
      run.manual.hasConfirmedFailure ? 'Есть невыполненные' : 'Проверка неполная');
  }
  for (const [name, entry] of [['API модели', metrics.api], ['Сборка Vite', metrics.build], ['Готовность HTTP', metrics.readiness]]) {
    row(name, state(entry) + (Number.isFinite(entry?.seconds) ? ' · ' + number(entry.seconds) + ' с' : '') +
      (entry?.reason ? ' · ' + entry.reason : ''));
  }
  for (const [label, entry] of [['Входные токены', metrics.api?.tokens?.input], ['Выходные токены', metrics.api?.tokens?.output]]) {
    row(label, Number.isFinite(entry?.value) ? number(entry.value) : states.no_data);
  }
  row('Ошибки консоли', metrics.browser?.console?.status === 'measured'
    ? number(metrics.browser.console.errorCount) + ' за ' + metrics.browser.console.windowSeconds + ' с' : states.unavailable);
  if (metrics.browser?.console?.status === 'measured') row('Необработанные исключения', number(metrics.browser.console.pageErrorCount));
  for (const value of Object.values(metrics.browser?.lint?.tools ?? {})) {
    row(value.tool, value.count === null ? state(value) : number(value.count) + ' · ' + number(value.perKloc) + ' на 1000 строк');
  }
  for (const audit of metrics.browser?.lighthouse ?? []) {
    const scores = Object.entries(audit.scores ?? {}).map(([category, score]) => category + ' ' + number(score)).join(' · ');
    row('Lighthouse ' + audit.repeat, scores || state(audit));
  }
  section.append(table);
  return section;
}

async function select(id, scroll = false) {
  const run = await get('/api/runs/' + id);
  selectedId = id;
  selectedStatus = run.manifest.status;
  detail.replaceChildren(element('h2', run.manifest.task.title));
  detail.append(element('p', (states[selectedStatus] ?? selectedStatus) + ' · ' + run.manifest.id));
  detail.hidden = false;
  if (run.previewUrl) {
    const sizes = preview(run, detail);
    detail.append(addChecklist(run, sizes));
  }
  if (run.metrics) detail.append(metricsPanel(run));
  if (run.manifest.reason) detail.append(element('p', run.manifest.reason));
  if (scroll) detail.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

document.querySelector('#refresh').onclick = () => refresh().catch((error) => notify(error.message, true));
await refresh();
setInterval(() => refresh().catch(() => {}), 4000);
