/** The acceptance table of the W0 brief (issue #10): one criterion per row and condition. */
export type Verdict = 'target' | 'minimum' | 'fail' | 'untested';

interface Criterion { readonly label: string; readonly minimum: number; readonly target: number; readonly higherIsBetter?: true }

export const CRITERIA = {
  callbacks60: { label: 'Callbacks/s, 60 Hz display', minimum: 55, target: 59, higherIsBetter: true },
  callbacks120: { label: 'Callbacks/s, 120 Hz display', minimum: 105, target: 115, higherIsBetter: true },
  intervalP95: { label: 'Callback interval p95 (display periods)', minimum: 1.5, target: 1.25 },
  intervalP99: { label: 'Callback interval p99 (display periods)', minimum: 2, target: 1.5 },
  rmsJitterDeg: { label: 'Stationary RMS jitter (deg)', minimum: 0.1, target: 0.05 },
  driftDegPerMin: { label: 'Apparent drift (deg/min)', minimum: 0.25, target: 0.1 },
  agreementPct: { label: 'Native gesture agreement (%)', minimum: 95, target: 99, higherIsBetter: true },
  delayMedianMs: { label: 'Added commit delay, median (ms)', minimum: 20, target: 10 },
  delayP95Ms: { label: 'Added commit delay, p95 (ms)', minimum: 35, target: 20 },
} as const satisfies Record<string, Criterion>;
export type CriterionId = keyof typeof CRITERIA;

export function grade(id: CriterionId, value: number | null): Verdict {
  if (value === null || !Number.isFinite(value)) return 'untested';
  const c: Criterion = CRITERIA[id];
  const meets = (limit: number): boolean => (c.higherIsBetter ? value >= limit : value <= limit);
  return meets(c.target) ? 'target' : meets(c.minimum) ? 'minimum' : 'fail';
}
