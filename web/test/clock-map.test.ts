import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLOCK, ClockMap } from '../src/live/clock-map.ts';

const ns = (ms: number): bigint => BigInt(Math.round(ms * 1e6));
/** page = host + 500. Each way takes `up` and `down` ms. */
const ping = (c: ClockMap, t0: number, up = 0.5, down = 0.5, offset = 500): string => c.pong(t0, ns(t0 + up - offset), t0 + up + down);

test('nothing is mapped before a precise answer', () => {
  const c = new ClockMap();
  assert.equal(c.problem(0), 'not_synchronised');
  ping(c, 1000, 4, 4);
  assert.equal(c.problem(1010), 'not_synchronised', 'an 8 ms round trip proves too little');
  ping(c, 1020);
  assert.equal(c.problem(1021), null);
});

test('the mapping uses the end of the range that makes data look older', () => {
  const c = new ClockMap();
  ping(c, 1000, 2, 1);
  const page = c.toPage(ns(600), 1003);
  assert.ok(page <= 1100 && page >= 1100 - 2 - 2 * CLOCK.resolutionMs - 0.01);
});

test('uncertainty grows with time and a later precise answer narrows it again', () => {
  const c = new ClockMap();
  ping(c, 1000);
  const width = c.uncertaintyMs(1001);
  assert.ok(Math.abs(c.uncertaintyMs(2001) - width - 2 * CLOCK.driftPpm * 1e-3) < 1e-9);
  ping(c, 2001, 0.1, 0.1);
  assert.ok(c.uncertaintyMs(2001.2) < width);
});

test('the range follows a slow drift in either direction without a false step', () => {
  for (const ppm of [-150, 150]) {
    const c = new ClockMap();
    for (let s = 0; s < 120; s++) {
      const t0 = 1000 * s;
      const offset = 500 + (t0 * ppm) / 1e6;
      assert.equal(ping(c, t0, 0.2, 0.2, offset), 'ok', `${ppm} ppm after ${s} s`);
      assert.ok(c.toPage(ns(t0 - offset), t0 + 1) <= t0, 'never fresher');
    }
  }
});

test('a page clock that is coarsened to 0.1 ms, and so reads up to that much late or early, causes no step', () => {
  const c = new ClockMap();
  // Both true times are 1000.05; the page reads 1000.1 and then 1000.0.
  assert.equal(c.pong(1000.1, ns(500.05), 1000.1), 'ok');
  assert.ok(c.toPage(ns(500.05), 1000.1) <= 1000.05);
  assert.equal(c.pong(1100, ns(600.05), 1100), 'ok');
});

test('synchronisation expires; imprecise answers do not renew it', () => {
  const c = new ClockMap();
  ping(c, 1000);
  for (let t = 1500; t < 4000; t += 500) ping(c, t, 4, 4);
  assert.equal(c.problem(1000 + CLOCK.expiryMs), null);
  assert.equal(c.problem(1001 + CLOCK.expiryMs), 'expired');
  ping(c, 4100);
  assert.equal(c.problem(4101), null);
});

test('an answer that contradicts the range is a clock step, in both directions', () => {
  for (const offset of [490, 510]) {
    const c = new ClockMap();
    ping(c, 1000);
    assert.equal(ping(c, 2000, 0.5, 0.5, offset), 'step');
  }
});

test('a message received before it was sent, by the current mapping, is a clock step; a late one is not', () => {
  const c = new ClockMap();
  ping(c, 1000);
  assert.equal(c.received(ns(1000), 1400), 'step');
  const d = new ClockMap();
  ping(d, 1000);
  assert.equal(d.received(ns(1000), 9000), 'ok');
});

test('after distrust only an answer to a later ping counts', () => {
  const c = new ClockMap();
  ping(c, 1000);
  c.distrust(1500);
  assert.equal(c.problem(1500), 'revalidating');
  ping(c, 1499);
  assert.equal(c.problem(1501), 'revalidating');
  ping(c, 1500);
  assert.equal(c.problem(1502), null);
});

test('the 5 ms limit includes the timer resolution: an answer only counts if its whole range fits', () => {
  const fits = CLOCK.maxUncertaintyMs - 2 * CLOCK.resolutionMs; // round trip, 4.8 ms
  const c = new ClockMap();
  ping(c, 1000, fits / 2 + 0.05, fits / 2);
  assert.equal(c.problem(1000 + fits + 0.05), 'not_synchronised', 'a round trip of 4.85 ms leaves a range of 5.05 ms');
  ping(c, 1100, fits / 2 - 0.05, fits / 2);
  assert.equal(c.problem(1100 + fits - 0.05), null);
});

test('whenever the clocks count as synchronised, the whole range is at most 5 ms, growth by drift included', () => {
  for (let rtt = 0.1; rtt < 6; rtt += 0.05) {
    const c = new ClockMap();
    ping(c, 1000, rtt / 2, rtt / 2);
    for (let t = 1000 + rtt; t < 5000; t += 10) {
      if (c.problem(t) === null) assert.ok(c.uncertaintyMs(t) <= CLOCK.maxUncertaintyMs, `${rtt} ms, ${t}: ${c.uncertaintyMs(t)}`);
    }
  }
});

test('a range that drift widens past 5 ms is too uncertain before it expires', () => {
  const c = new ClockMap();
  ping(c, 1000, 2.3, 2.3); // 4.8 ms, and 0.4 ms more per second
  assert.equal(c.problem(1400), null);
  assert.equal(c.problem(1600), 'too_uncertain');
});
