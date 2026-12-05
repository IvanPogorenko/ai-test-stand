import { max, min, scaleLinear } from 'd3';
import { describe } from './statistics.js';

const palette = ['#155e52', '#2d5a89', '#a46324', '#8a4773'];
const esc = (x) => String(x).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const line = (x1, y1, x2, y2, color = '#b7c5c6') => '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="' + color + '"/>';
const label = (x, y, value, anchor = 'start') => '<text x="' + x + '" y="' + y + '" text-anchor="' + anchor + '" fill="#173134">' + esc(value) + '</text>';
const circle = (x, y, color) => '<circle cx="' + x + '" cy="' + y + '" r="3" fill="' + color + '" opacity=".76"/>';

export function charts(rows, metric, names, title) {
  const used = rows.filter((row) => Number.isFinite(row[metric]));
  if (!used.length) return null;
  const groups = Map.groupBy(used, (row) => row.task);
  const W = 800;
  const H = 250 + 22 * groups.size;
  const xr = [110, 764];
  const yr = [216, 43];
  const values = used.map((row) => row[metric]);
  const variable = metric.endsWith('Seconds') ? 'с' : 'баллы';
  const low = min(values);
  const high = max(values);
  const axis = scaleLinear().domain(low === high ? [low - 1, high + 1] : [low, high]).nice().range(yr);
  const vector = (header, bytes) =>
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img"><title>' +
    esc(header) + '</title><rect width="100%" height="100%" fill="white"/><g font-family="system-ui,sans-serif" font-size="12">' +
    label(22, 24, header) + bytes + '</g></svg>\n';
  const grid = (y, ticks) => ticks.map((t) => label(xr[0] - 8, y(t) + 4, Number(t.toPrecision(4)), 'end') +
    line(xr[0], y(t), xr[1], y(t))).join('');
  let boxes = grid(axis, axis.ticks(5));
  let ecdf = grid(scaleLinear().domain([0, 1]).range(yr), [0, .25, .5, .75, 1]);
  let trend = boxes;
  const ecdfX = axis.copy().range(xr);
  const ecdfY = scaleLinear().domain([0, 1]).range(yr);
  const sequence = scaleLinear().domain([1, Math.max(2, max(used, (r) => r.sequence))]).range(xr);
  let index = 0;
  for (const [id, observations] of groups) {
    const color = palette[index % palette.length];
    const sample = observations.map((row) => row[metric]).sort((a, b) => a - b);
    const q = describe(sample);
    const x = xr[0] + (xr[1] - xr[0]) * (index + 0.5) / groups.size;
    boxes += line(x, axis(sample[0]), x, axis(sample.at(-1)), color) +
      '<rect x="' + (x - 24) + '" y="' + axis(q.q3) + '" width="48" height="' + Math.max(1, axis(q.q1) - axis(q.q3)) + '" fill="white" stroke="' + color + '"/>' +
      line(x - 24, axis(q.median), x + 24, axis(q.median), color) +
      sample.map((v, i) => circle(x + (i % 7 - 3) * 5, axis(v), color)).join('') +
      label(x, 245, names[id] ?? id, 'middle');
    let step = 'M ' + xr[0] + ' ' + ecdfY(0);
    for (const [i, v] of sample.entries()) step += ' H ' + ecdfX(v) + ' V ' + ecdfY((i + 1) / sample.length);
    ecdf += '<path d="' + step + ' H ' + xr[1] + '" fill="none" stroke="' + color + '" stroke-width="2"/>';
    trend += observations.map((v) => circle(sequence(v.sequence), axis(v[metric]), color)).join('');
    for (const target of ['ecdf', 'trend']) {
      const y = 266 + index * 19;
      const legend = circle(xr[0], y - 4, color) + label(xr[0] + 8, y, names[id] ?? id);
      if (target === 'ecdf') ecdf += legend;
      else trend += legend;
    }
    index += 1;
  }
  ecdf += ecdfX.ticks(6).map((t) => label(ecdfX(t), 242, Number(t.toPrecision(4)), 'middle')).join('');
  trend += sequence.ticks(8).filter(Number.isInteger).map((t) => label(sequence(t), 242, t, 'middle')).join('');
  return {
    boxplot: vector(title + ' · ' + variable, boxes),
    ecdf: vector(title + ' · накопленная доля · ' + variable, ecdf),
    trend: vector(title + ' · порядковый номер прогона · ' + variable, trend),
  };
}
