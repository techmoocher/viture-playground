/** Quaternion math, ported from headmusic.orientation (quaternion.py, euler.py, regions.py). */
import type { Quat } from './types.ts';

const DEG = 180 / Math.PI;

export function mul(a: Quat, b: Quat): Quat {
  const [aw, ax, ay, az] = a;
  const [bw, bx, by, bz] = b;
  return [
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
  ];
}

export const conj = (q: Quat): Quat => [q[0], -q[1], -q[2], -q[3]];
export const neg = (q: Quat): Quat => [-q[0], -q[1], -q[2], -q[3]];
export const dot = (a: Quat, b: Quat): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
export const norm = (q: Quat): number => Math.sqrt(dot(q, q));
export const canonical = (q: Quat): Quat => (q[0] >= 0 ? q : neg(q));
export const align = (q: Quat, ref: Quat): Quat => (dot(q, ref) >= 0 ? q : neg(q));

export function normalize(q: Quat): Quat {
  const n = norm(q);
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

/** Geodesic angle in degrees; sign-invariant and accurate for small angles. */
export function angleDeg(a: Quat, b: Quat): number {
  const d = mul(conj(a), b);
  return DEG * 2 * Math.atan2(Math.hypot(d[1], d[2], d[3]), Math.abs(d[0]));
}

export function rotate(q: Quat, v: readonly [number, number, number]): [number, number, number] {
  const p = mul(mul(q, [0, v[0], v[1], v[2]]), conj(q));
  return [p[1], p[2], p[3]];
}

/** Heading and elevation of the glasses' forward axis in the neutral head frame (+ = turn left, + = nose up). */
export function yawElevationDeg(qRel: Quat): [number, number] {
  const [fx, fy, fz] = rotate(qRel, [1, 0, 0]);
  return [DEG * Math.atan2(fy, fx), DEG * Math.asin(Math.max(-1, Math.min(1, fz)))];
}

/** Display angles, intrinsic Z-Y'-X'' (yaw, pitch, roll) in degrees. */
export function toZyx(q: Quat): [number, number, number] {
  const [w, x, y, z] = q;
  const s = Math.max(-1, Math.min(1, 2 * (w * y - z * x)));
  return [
    DEG * Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)),
    DEG * Math.asin(s),
    DEG * Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)),
  ];
}

export function fromZyx(yawDeg: number, pitchDeg: number, rollDeg: number): Quat {
  const half = (d: number): [number, number] => [Math.cos(d / DEG / 2), Math.sin(d / DEG / 2)];
  const [cz, sz] = half(yawDeg);
  const [cy, sy] = half(pitchDeg);
  const [cx, sx] = half(rollDeg);
  return mul(mul([cz, 0, 0, sz], [cy, 0, sy, 0]), [cx, sx, 0, 0]);
}

/** Rotation vector (axis times angle, degrees). */
export function toRotvecDeg(q: Quat): [number, number, number] {
  const [w, x, y, z] = canonical(q);
  const s = Math.hypot(x, y, z);
  if (s < 1e-300) return [0, 0, 0];
  const a = (DEG * 2 * Math.atan2(s, w)) / s;
  return [x * a, y * a, z * a];
}

/** Normalised arithmetic mean after aligning every sign to the first sample. */
export function meanSignAligned(qs: readonly Quat[]): Quat {
  const ref = qs[0];
  if (!ref) throw new Error('no quaternions to average');
  let [w, x, y, z] = [0, 0, 0, 0];
  for (const q of qs) {
    const a = align(q, ref);
    w += a[0]; x += a[1]; y += a[2]; z += a[3];
  }
  return normalize([w, x, y, z]);
}
