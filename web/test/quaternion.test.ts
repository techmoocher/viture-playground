import assert from 'node:assert/strict';
import { test } from 'node:test';
import { angleDeg, canonical, conj, fromZyx, meanSignAligned, mul, neg, toZyx, yawElevationDeg } from '../src/core/quaternion.ts';
import type { Quat } from '../src/core/types.ts';

const near = (a: number, b: number, eps = 1e-9): void => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test('ZYX conversion round-trips with the G0 signs (+yaw left, +pitch nose down, +roll right ear down)', () => {
  const [yaw, pitch, roll] = toZyx(fromZyx(90.5, 39.8, 55.3));
  near(yaw, 90.5); near(pitch, 39.8); near(roll, 55.3);
  // 90 deg left turn about +Z (up) in Hamilton, scalar-first storage
  const q = fromZyx(90, 0, 0);
  near(q[0], Math.SQRT1_2); near(q[3], Math.SQRT1_2); near(q[1], 0); near(q[2], 0);
});

test('neutral-relative rotation is conj(q0) * q in the neutral head frame, not q * conj(q0)', () => {
  // Neutral tilted 55 deg nose-down; the glasses then turn 30 deg about their OWN up axis.
  const q0 = fromZyx(10, 55, 0);
  const rel = canonical(mul(conj(q0), mul(q0, fromZyx(30, 0, 0))));
  near(yawElevationDeg(rel)[0], 30); near(yawElevationDeg(rel)[1], 0);
  const wrong = mul(mul(q0, fromZyx(30, 0, 0)), conj(q0));
  assert.ok(Math.abs(yawElevationDeg(wrong)[0] - 30) > 1);
});

test('region yaw equals display yaw, and elevation is positive nose up', () => {
  for (const [y, p, r] of [[31, 10, 5], [-120, -40, 20], [179, 5, -5]] as const) {
    const [yaw, elev] = yawElevationDeg(fromZyx(y, p, r));
    near(yaw, y, 1e-9); near(elev, -p, 1e-9);
  }
});

test('angular distance ignores quaternion sign and resolves tiny angles', () => {
  const a = fromZyx(170, 3, 2);
  near(angleDeg(a, neg(a)), 0);
  near(angleDeg(a, mul(a, fromZyx(3e-5, 0, 0))), 3e-5, 1e-12);
});

test('neutral mean aligns signs before averaging', () => {
  const qs: Quat[] = [fromZyx(179, 0, 0), neg(fromZyx(181, 0, 0)), fromZyx(180, 0, 0)];
  assert.ok(angleDeg(meanSignAligned(qs), fromZyx(180, 0, 0)) < 1e-9);
});
