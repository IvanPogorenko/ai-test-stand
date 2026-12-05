import { median, quantileSorted } from 'd3';

export function describe(samples) {
  const values = samples.filter(Number.isFinite).sort((a, b) => a - b);
  if (!values.length) return { n: 0, median: null, q1: null, q3: null, iqr: null, range: null };
  const q1 = quantileSorted(values, 0.25);
  const q3 = quantileSorted(values, 0.75);
  return { n: values.length, median: median(values), q1, q3, iqr: q3 - q1, range: values.at(-1) - values[0] };
}

// Invert the binomial tails for the two-sided Clopper–Pearson interval.
export function exactInterval(successes, n) {
  if (!n) return null;
  const alpha = 0.025;
  function distribution(k, p) {
    if (p === 0) return 1;
    if (p === 1) return k >= n ? 1 : 0;
    let sum = 0;
    let logCoefficient = 0;
    for (let x = 0; x <= k; x++) {
      if (x > 0) logCoefficient += Math.log(n - x + 1) - Math.log(x);
      sum += Math.exp(logCoefficient + x * Math.log(p) + (n - x) * Math.log1p(-p));
    }
    return sum;
  }
  function invert(k, target) {
    let low = 0;
    let high = 1;
    for (let step = 0; step < 55; step++) {
      const mid = (low + high) / 2;
      if (distribution(k, mid) > target) low = mid;
      else high = mid;
    }
    return (low + high) / 2;
  }
  const lower = successes === 0 ? 0 : invert(successes - 1, 1 - alpha);
  const upper = successes === n ? 1 : invert(successes, alpha);
  return [100 * lower, 100 * upper];
}
