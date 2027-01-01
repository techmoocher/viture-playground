import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Engine, type EngineEvent } from '../src/core/engine.ts';
import { fromZyx } from '../src/core/quaternion.ts';
import type { EngineInput } from '../src/core/types.ts';
import { environmentProblems } from '../src/live/environment.ts';
import type { ReportRow } from '../src/live/hid-monitor.ts';
import { WebSdkSource } from '../src/live/web-sdk-source.ts';
import { FakeBrowser, FakeHid, FakeHidDevice, FakeSdk } from './fake-sdk.ts';

function setup() {
  const browser = new FakeBrowser();
  const hid = new FakeHid();
  const sdk = new FakeSdk(browser, hid);
  const inputs: EngineInput[] = [];
  const events: EngineEvent[] = [];
  const reports: ReportRow[] = [];
  const engine = new Engine(DEFAULT_CONFIG, (e) => events.push(e));
  const source = new WebSdkSource({
    hid, runtime: async () => sdk, now: () => browser.now, frameTime: () => browser.now, cleanupTimeoutMs: 20,
    push: (i) => { inputs.push(i); engine.push(i); }, onReport: (r) => reports.push(r),
  });
  let n = 0;
  const run = (frames: number): void => {
    for (let i = 0; i < frames; i++) { sdk.slot.q = [...fromZyx(0.01 * n++, 0, 0)]; browser.frame(); }
  };
  const poses = (session?: number) => inputs.filter((i) => i.type === 'pose' && (session === undefined || i.session === session));
  return { browser, hid, sdk, inputs, events, reports, engine, source, run, poses };
}

test('connect streams one callback per frame, requests 240 Hz, and never invents a production identity', async () => {
  const s = setup();
  await s.source.start(240);
  s.run(10);
  assert.equal(s.source.state, 'streaming');
  assert.deepEqual(s.sdk.log, ['connect', 'onPose(3)']);
  assert.equal(s.poses().length, 10);
  assert.ok(s.poses().every((i) => i.type === 'pose' && i.production === null));
  const start = s.inputs.find((i) => i.type === 'session_start')!;
  assert.deepEqual(start.source, { kind: 'web-sdk', label: 'VITURE Web SDK 2.4.2, Pro', productionIds: false, delivery: 'snapshot', sampleIntervalMs: null, requestedHz: 240, selectedHz: 240 });
});

test('an unsupported rate falls back to the highest supported rate below it, never above', async () => {
  const s = setup();
  s.sdk.supported = new Set([0, 1]);
  await s.source.start(120);
  assert.equal(s.source.info!.selectedHz, 90);
  const none = setup();
  none.sdk.supported = new Set([3]);
  await assert.rejects(none.source.start(120), /no supported pose rate/);
  assert.equal(none.source.state, 'idle');
});

test('rapid stop and start leaves exactly one subscription, serialised commands and no late effects', async () => {
  const s = setup();
  await s.source.start(240);
  s.run(5);
  const pending: Promise<void>[] = [];
  for (let i = 0; i < 5; i++) pending.push(s.source.stop('operator'), s.source.start(240)); // no frame in between
  await Promise.all(pending);
  assert.equal(s.sdk.overlaps, 0, 'the SDK allows one asynchronous command at a time');
  const before = s.inputs.length;
  s.run(10);
  assert.equal(s.browser.pendingLoops, 1);
  assert.equal(s.inputs.slice(before).filter((i) => i.type === 'pose').length, 10, 'one callback per frame');
  assert.equal(s.hid.listenerCount, 1);
  assert.ok(s.hid.devices.every((d) => d.listeners.size === 1));
  assert.equal(new Set(s.sdk.created).size, 6, 'each session has its own device object, so an old loop cannot revive');
  const status = s.engine.status(s.browser.now);
  assert.deepEqual([status.counters.duplicateCallbacks, status.counters.staleSessionCallbacks], [0, 0]);
});

test('ten connect cycles do not accumulate loops, listeners or open devices', async () => {
  const s = setup();
  for (let i = 0; i < 10; i++) {
    await s.source.start(240); s.run(3);
    await s.source.stop('operator'); s.run(2);
    assert.equal(s.browser.pendingLoops, 0);
    assert.equal(s.hid.listenerCount, 0);
    assert.ok(s.hid.devices.every((d) => !d.opened && d.listeners.size === 0 && d.oninputreport === null));
  }
});

test('a double click starts one session', async () => {
  const s = setup();
  const [a, b] = await Promise.allSettled([s.source.start(240), s.source.start(240)]);
  assert.deepEqual([a.status, b.status], ['fulfilled', 'rejected']);
  assert.equal(s.sdk.created.length, 1);
});

test('stop during connect wins, and leaves nothing running', async () => {
  const s = setup();
  await Promise.all([s.source.start(240), s.source.stop('operator')]);
  s.run(3);
  assert.equal(s.source.state, 'idle');
  assert.equal(s.browser.pendingLoops, 0);
  assert.ok(s.hid.devices.every((d) => !d.opened));
});

test('unplug ends the session at once, although the SDK would keep delivering the last pose', async () => {
  const s = setup();
  await s.source.start(240);
  s.run(5);
  s.hid.unplug();
  assert.equal(s.events.at(-1)!.type, 'session_end');
  assert.equal(s.events.at(-1)!.reason, 'device_unplugged');
  const n = s.poses(1).length;
  s.run(1); // already scheduled when the cable came out
  await s.source.idle();
  s.run(3);
  assert.equal(s.poses(1).length - n, 1);
  assert.equal(s.engine.status(s.browser.now).tracking, 'NO_SESSION');
  assert.equal(s.events.filter((e) => e.type === 'session_end').length, 1, 'two HID interfaces, one end');
  assert.equal(s.source.state, 'idle');
});

test('the pose left in the SDK slot by the previous session is rejected until it changes', async () => {
  const s = setup();
  await s.source.start(240); s.run(5);
  const left = [...s.sdk.slot.q];
  await s.source.stop('operator'); await s.source.start(240);
  s.sdk.slot.q = left;
  s.browser.frame(); s.browser.frame();
  assert.equal(s.engine.status(s.browser.now).tracking, 'NO_VALID_POSE');
  assert.equal(s.engine.last!.flags.includes('leftover_pose'), true);
  s.run(1);
  assert.equal(s.engine.status(s.browser.now).tracking, 'UNVERIFIED');
});

test('cancelling the picker is harmless; the next click works', async () => {
  const s = setup();
  s.sdk.fail = 'picker';
  await assert.rejects(s.source.start(240), /no device selected/);
  assert.equal(s.inputs.length, 0);
  await s.source.start(240);
  assert.equal(s.source.state, 'streaming');
});

test('a half-open connect closes the HID interfaces that the SDK leaves open, and requires a page reload', async () => {
  const s = setup();
  s.sdk.fail = 'half-open';
  await assert.rejects(s.source.start(240), /start failed/);
  assert.ok(s.hid.devices.every((d) => !d.opened && d.oninputreport === null));
  assert.equal(s.source.needsReload, true);
  await assert.rejects(s.source.start(240), /reload/);
});

test('a failing pose stream is cleaned up through the SDK and can be retried', async () => {
  const s = setup();
  s.sdk.fail = 'open_imu';
  await assert.rejects(s.source.start(240), /open_imu/);
  assert.equal(s.events.at(-1)!.type, 'session_end');
  assert.equal(s.hid.listenerCount, 0);
  await s.source.start(240);
  s.run(2);
  assert.equal(s.source.state, 'streaming');
});

test('a cleanup that hangs does not block the page forever, but requires a reload', async () => {
  const s = setup();
  await s.source.start(240);
  s.sdk.fail = 'hang-disconnect';
  await s.source.stop('operator');
  assert.equal(s.source.needsReload, true);
  assert.equal(s.source.state, 'idle');
});

test('two Pros, or another VITURE model, are refused before any pose is used', async () => {
  const two = setup();
  two.hid.devices.push(new FakeHidDevice('imu'), new FakeHidDevice('control'));
  await assert.rejects(two.source.start(240), /one Pro/);
  assert.equal(two.sdk.log.length, 0);
  const other = setup();
  other.hid.devices = [new FakeHidDevice('both', 0x1121)];
  await assert.rejects(other.source.start(240), /VITURE Pro/);
  assert.ok(other.hid.devices.every((d) => !d.opened));
});

test('the passive HID listener keeps the vendor handler and separates IMU from control interfaces', async () => {
  const s = setup();
  await s.source.start(240);
  const [imu, control] = s.hid.devices as [FakeHidDevice, FakeHidDevice];
  imu.report(64, 1); imu.report(64, 6); control.report(64, 7);
  assert.equal(s.sdk.created[0]!.handlers, 3, 'the vendor handler still sees every report');
  assert.deepEqual(s.reports.map((r) => [r.role, r.byteLength, r.tEvent]), [['imu_interface', 64, 1], ['imu_interface', 64, 6], ['control_interface', 64, 7]]);
  assert.deepEqual(Object.keys(s.reports[0]!).sort(), ['byteLength', 'reportId', 'role', 'session', 'tArrival', 'tEvent'], 'no payload, no device identity');
});

test('one combined HID interface cannot separate the traffic, and is labelled so', async () => {
  const s = setup();
  s.hid.devices = [new FakeHidDevice('both')];
  await s.source.start(240);
  s.hid.devices[0]!.report(64, 1);
  assert.equal(s.reports[0]!.role, 'ambiguous');
});

test('HID traffic with a frozen SDK slot changes no decision and creates no evidence', async () => {
  const run = async (traffic: boolean) => {
    const s = setup();
    await s.source.start(240); s.run(3);
    for (let i = 0; i < 30; i++) { if (traffic) s.hid.devices[0]!.report(64, i); s.browser.frame(); }
    return { events: s.events, status: s.engine.status(s.browser.now), reports: s.reports.length };
  };
  const [quiet, busy] = [await run(false), await run(true)];
  assert.deepEqual([quiet.reports, busy.reports], [0, 30]);
  assert.deepEqual(busy.events, quiet.events);
  assert.deepEqual(busy.status, quiet.status);
  assert.equal(busy.status.control, 'blocked');
});

test('missing browser prerequisites are named', () => {
  assert.deepEqual(environmentProblems({ isSecureContext: true, crossOriginIsolated: true, hasHid: true }), []);
  assert.equal(environmentProblems({ isSecureContext: false, crossOriginIsolated: false, hasHid: false }).length, 3);
});
