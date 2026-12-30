/** Linear-interpolation quantile (numpy's default definition). NaN for no data. */
export function quantile(values: readonly number[], p: number): number {
  if (!values.length) return NaN;
  const s = Float64Array.from(values).sort();
  const pos = (s.length - 1) * p;
  const lo = Math.floor(pos);
  const a = s[lo]!;
  return a + ((s[lo + 1] ?? a) - a) * (pos - lo);
}
