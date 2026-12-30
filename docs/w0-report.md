# W0 report: pose freshness in Chromium (issue #10)

**Status (2026-12-29):** the hardware-independent part is complete. **No live run was made**, so every physical criterion is
untested. W1 has not been started and waits for the review of this report.

## Verdict

**Conditional / experimental for browser-only tracking. Verified control needs a hybrid.**

- With VITURE Web SDK 2.4.2 alone, a page **cannot** tell a held pose from a stalled sensor. No signal the SDK documents
  for browser use settles it.
- The page therefore shows `UNVERIFIED` for the live SDK, keeps drawing, and blocks control. This is the default and it
  is covered by tests.
- When a source supplies a sequence number and a production time with each pose, the same code is safe: in simulation a
  verified hold commits once and a frozen candidate never commits.
- **Recommendation:** get timestamped poses, either from VITURE or through a small native adapter over the existing G0
  capture (see "Proposed solutions").

## Which freshness signal can be trusted

| Signal | What it proves | Use in W0 |
|---|---|---|
| SDK pose callback | The page drew a frame. The SDK re-reads one stored pose per animation frame | Delivery statistics only |
| Pose value changed | Something wrote the slot since the last frame. Not how old the measurement is | Opt-in `pose-change` policy, labelled EXPERIMENTAL |
| Pose value unchanged | Nothing: a held pose and a frozen one look the same | Never evidence |
| HID `inputreport` | The transport is active. Not that the SDK turned the report into a pose | Logged, never given to the gesture engine |
| `onRaw` IMU timestamp | When a raw sample was taken. No documented pairing with a pose | Not used |
| **Sequence number + production time supplied with the pose** | **A new measurement, and its age** | **The only signal that enables control by default** |

## What was built

- `web/`: diagnostic page (strict TypeScript, Vite, Three.js). See [web/README.md](../web/README.md).
- `scripts/setup_web_sdk.py`: unpacks the separately obtained SDK into the git-ignored `vendor/`.
- `scripts/w0_native_reference.py`: runs the unchanged Python gesture code of `ca0f780` on the shared trace.
- Native code, the capture shim and existing files are unchanged, except for links in the main README.

**How dwell works here.** The native 80 ms dwell timer runs on an evidence clock. Only time covered by proof of new
measurements counts. More than 50 ms without evidence, or without a callback, interrupts: the candidate is cancelled, the
latched output is released, and the key under the head stays blocked until the head leaves it.

## Results from simulation

These say nothing about the glasses, the SDK's real behaviour or the display path.

### Tests

| Check | Result |
|---|---|
| Web test suite | 119 passed, 0 failed |
| Existing Python suite | 156 passed, 14 skipped (they need glasses, the shim or the Windows SDK); 5 of the 156 are new |
| Port against the native FSM, same trace at the native sample rate | 277 of 277 commits on the same samples |
| Hardest case: identical quaternions, one held, one frozen at 40 ms | With ids: held commits once, frozen never. Without ids: identical output, `UNVERIFIED`, blocked |
| SDK slot frozen while HID traffic continues | Never commits |
| Fault matrix: sensor, SDK and main-thread stalls of 16/33/50/100/250/500 ms, all rates, 12 offsets, two modes | 5,184 runs, no stale commit, duplicate or reactivation |
| Hidden tab, resume, unplug, rapid restart, panic, late and duplicate callbacks, 10 connect cycles (fake SDK) | Pass; one subscription and no overlapping SDK commands |
| Replay of an exported recording | Identical logical events |
| Deliberately broken safety rules | 29 of 29 detected by the tests |

### Gesture agreement and added delay

245 labelled selections, 8 frame phases per rate, compared with the native FSM on the same trace. Delay is a commit-time
difference on that common timeline, **not physical latency**. Reproduce with `npm run report`.

**Source with production ids (default policy)**

| Rate | Agreement % (min 95, target 99) | Missed / extra | Median ms (20 / 10) | p95 ms (35 / 20) |
|---|---|---|---|---|
| 30 | 93.8 **fail** | 103 / 27 | 28.8 **fail** | 68.4 **fail** |
| 60 | 97.9 minimum | 22 / 20 | 9.2 target | **35.4 fail** |
| 90 | 98.8 minimum | 12 / 12 | 10.6 minimum | 28.3 minimum |
| 120 | 98.7 minimum | 7 / 19 | 5.4 target | 20.7 minimum |
| 144 | 98.4 minimum | 7 / 25 | 5.2 target | 16.6 target |
| variable (7–40 ms) | 95.8 minimum | 50 / 33 | 22.0 **fail** | 69.6 **fail** |

**No ids, as the Web SDK (experimental policy)**

| Rate | Agreement % | Missed / extra | Median ms | p95 ms |
|---|---|---|---|---|
| 30 | 93.8 **fail** | 103 / 27 | 28.8 **fail** | 68.4 **fail** |
| 60 | 98.2 minimum | 13 / 22 | 7.6 target | 28.1 minimum |
| 90 | 98.8 minimum | 12 / 12 | 10.7 minimum | 28.3 minimum |
| 120 | 98.7 minimum | 7 / 19 | 4.4 target | 17.5 target |
| 144 | 98.5 minimum | 5 / 25 | 4.1 target | 14.2 target |
| variable (7–40 ms) | 58.4 **fail** | 889 / 31 | 35.9 **fail** | 167.5 **fail** |

- Counts are out of 1,960 windows per row (245 × 8).
- **60 Hz with ids misses the 35 ms p95 limit by 0.4 ms.** The rules were not tuned to hide it. An 80 ms dwell is 4.8 frames
  at 60 Hz, so some commits wait for a sixth frame; the result moves by several ms with the frame phase.
- **The experimental row is not evidence that the policy is safe.** It assumes that every new measurement changes the pose
  value, which only a fixture run can show.
- **Against the labels** the native FSM itself agrees in 216 of 245 windows (2 missed, 34 extra). Nearly all of that is slow
  crossings (16 of 35), where the direct profile activates the keys it passes. The browser results against the labels are
  88–91 %, except 54.9 % for the last row.

### Real Chromium, synthetic motion

| Check | Result |
|---|---|
| Page cross-origin isolated in dev and in the production build | Yes |
| SDK 2.4.2 loads its WASM and reports its version | Yes, with no HID call made |
| Animation-frame timestamp equals `document.timeline.currentTime`, used to detect duplicate loops | Yes, 0 ms difference |
| Blocked page, frozen pose, Esc, re-arm, hidden page, leaving fullscreen | Each released output; Esc and an unrequested fullscreen exit needed an explicit re-arm |
| Export, import and replay | 136 of 136 events identical |

The Chromium was Electron's, drawing offscreen at 60 fps; the hidden page was a simulated event. **One unplanned finding:** a
covered browser pane stopped its animation frames for about 1 s at a time while the page still reported itself visible.
`visibilitychange` alone would have missed it; the 50 ms callback watchdog caught it.

## Physical evidence

| Criterion | Status |
|---|---|
| Callbacks/s, callback interval p95/p99 at 60 and 120 Hz | **Untested** |
| Stationary jitter and drift through the Web SDK | **Untested** (native G0 at 240 Hz: 0.00077° RMS, 0.0014 °/min) |
| Quaternion order, signs and direction through the Web SDK | **Untested.** Assumed equal to G0, `q_WH` |
| 10/10 connect cycles, 30 min endurance, load levels | **Untested** |
| HID listener beside the real SDK, interface layout of a real Pro | **Untested** |
| Does a still pose change with every measurement? | **Untested.** Decides whether the experimental policy means anything |

The proposed runs are in [w0-fixture-checklist.md](w0-fixture-checklist.md). None starts without approval.

## Findings in the shipped Web SDK 2.4.2 (read in its JavaScript, not observed on glasses)

1. `onPose` is a `requestAnimationFrame` loop that copies one shared WASM slot. It has no sequence number, timestamp or lock,
   so a torn read is possible.
2. The slot starts as zeros and survives a session, so the first pose after a reconnect can be the old one. W0 rejects it
   until it changes. If the first new pose is bit-identical, it is rejected as well.
3. `offPose()` followed by `onPose()` on one device object within a frame leaves two loops. W0 creates one device object per
   session.
4. The wrapper has no HID `disconnect` handler. After an unplug `isConnected` stays true and the last pose keeps arriving.
   W0 ends the session on the browser's own event.
5. If `connect()` fails half-way, `disconnect()` does nothing and HID interfaces stay open. W0 closes them and asks for a page
   reload.
6. Only one asynchronous SDK command may run at a time. W0 queues them.

## Deviations from the brief and from native

| Deviation | Reason |
|---|---|
| `R` resets the calibration; native `R` releases the chord | The brief asks for it |
| Hold playback, neutral-transition mode, cooldown and neutral-rest release are not ported | Outside the direct, latched profile |
| 50 ms gap limit in place of the native ~8 ms gap rule | A page sees one pose per frame. Shorter stalls are tolerated but earn no dwell time |
| An exit from fullscreen that `F` did not ask for counts as Esc | Chromium may not deliver Esc to the page in fullscreen |
| Tests ran on Electron's Node 22 | Node is not installed on this machine. The project needs Node ≥ 22.18 |
| The offscreen browser check is not in the repository | It would add a browser-automation dependency. The unit tests and page demo are |

## Unresolved limitations

1. **No verified live control with the Web SDK.** This is the central result, not a defect of the page.
2. Head motion between two frames is unseen, at every rate.
3. 30 fps and strongly variable frame times fail the delay limits. The experimental policy degrades to 58 % agreement on
   variable frames, because one changed pose never earns more than a typical frame.
4. The experimental policy cannot detect an SDK that keeps computing poses without new measurements (coasting). Whether
   it does is unknown.
5. The trace is generated. It resembles the G0 stream (rate, 1 ms timestamps, sign flips) but is not evidence about people.
6. **Licence.** The Web SDK package contains no licence text; its demo server says "All rights reserved". Do not host the page
   publicly with the SDK until VITURE's terms are reviewed. The SDK is not in Git and never enters a build.

## Proposed solutions

| Option | Gives | Cost and risk |
|---|---|---|
| **A. Native adapter (recommended)** | Reuses G0 capture; sends `{seq, production time, quaternion}` to the page over a localhost WebSocket. The engine already accepts it | One small local process, clock mapping between process and page to be measured, no pure-web demo |
| **B. Ask VITURE** for a sequence number and device timestamp in `onPose` | Verified control in the browser alone | Outside our control. Worth asking now, in parallel |
| **C. Pose change as evidence** | Browser-only, experimental | Only if the fixture shows that a still pose changes with every measurement. Never "verified" |

For the 60 Hz delay: prefer a 120 Hz display, or review the 35 ms limit for 60 Hz. Shortening the 80 ms dwell would break the
comparison with native.

## Decisions for the review

1. Accept the verdict, and choose A, B or both.
2. Approve, change or drop the fixture runs.
3. Accept or reject the 60 Hz p95 miss (35.4 ms against 35 ms).
