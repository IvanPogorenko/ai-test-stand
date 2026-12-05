import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isId, results, writeJson } from '../shared/files.js';
import { records, savedRuns, summarize } from './data.js';
import { charts } from './plots.js';

const series = process.argv[2];
if (!isId(series)) throw new Error('Укажите UUID серии: npm run analyze -- UUID');
const runs = (await savedRuns()).filter(({ manifest }) => manifest.type === 'experiment' && manifest.seriesId === series);
if (!runs.length) throw new Error('Для этой серии нет завершённых прогонов');
const rows = records(runs);
const directory = join(results, 'processed', series);
await mkdir(directory, { recursive: true });
const header = Object.keys(rows[0]);
const quote = (value) => '"' + String(value ?? '').replaceAll('"', '""') + '"';
await writeFile(join(directory, 'runs.csv'), [header, ...rows.map((row) => header.map((key) => row[key]))].map((row) => row.map(quote).join(',')).join('\n') + '\n');
await writeJson(join(directory, 'summary.json'), summarize(rows));
const labels = Object.fromEntries(runs.map(({ manifest }) => [manifest.task.id, manifest.task.title]));
for (const [metric, title] of Object.entries({
  apiSeconds: 'Задержка API', buildSeconds: 'Сборка Vite', readinessSeconds: 'Готовность HTTP', totalSeconds: 'Длительность прогона',
  performance: 'Lighthouse Performance', accessibility: 'Lighthouse Accessibility', 'best-practices': 'Lighthouse Best Practices', seo: 'Lighthouse SEO',
})) {
  const plots = charts(rows, metric, labels, title);
  if (!plots) continue;
  for (const [name, svg] of Object.entries(plots)) {
    if (name === 'ecdf' && !metric.endsWith('Seconds')) continue;
    await writeFile(join(directory, metric + '-' + name + '.svg'), svg);
  }
}
console.log('results/processed/' + series);
