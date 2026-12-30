# W0 report: pose freshness in Chromium (issue #10)

**Status (2026-12-29):** the hardware-independent part is complete. **No live run was made**, so every physical criterion is
untested. The points of the first review are addressed below. W1, the native adapter and all physical runs wait for the next
review.

## Changes after the first review

| Review point | What was wrong | Now |
|---|---|---|
| 1. Production age | Age was judged only when a pose arrived, so a pose that arrived 95 ms old stayed "current" | The newest measurement's age is checked on every input and every 10 ms. Over 100 ms it releases output and shows `STALE`, even while callbacks or repeats continue |
| 2. Missing or batched | Dwell credit was capped by callback time, whatever had been measured | The source declares its delivery. **Batched:** consecutive measurements earn their full measured time, however late or bunched; a lost or skipped one resets, by the native gap rule. **Snapshot:** skipped poses are normal, but time in which the sensor made nothing earns nothing |
| 3. Duplicates | Two poses in one animation frame were always a duplicate, which would discard batches | Snapshot: same animation frame. Batched: same sequence number; the animation frame is ignored. Exported statistics follow the same rule |
| 4. First samples invalid | Invalid samples before the first valid pose were ignored by a running calibration, and a request without any data waited for ever | As native: any invalid sample after the request rejects it, with its reason, and the operator asks again. With no usable sample for 100 ms it ends as `no_samples` |
| 5. Regression tests | – | 42 new tests. Those that cover a defect were seen to fail before the fix, or with the fix removed |
| 6. Batched simulation | – | `src/replay/batched.ts`; results below |
| 7. Threshold and gesture | – | 35 ms and all gesture parameters are unchanged |
| 8. Checklist | An untouched F1 could not tell a still pose from a dead one | F1 turns the fixture on purpose. F14 and F15 are deferred |

Found on the way and fixed: a rejected pose (left over, or without identity) was the reference for the 20° jump check, so the
first real pose could be rejected as well. Exports now carry the device timestamp and have a new format number; the first
format is refused, since its rules have changed. No real recording exists in it.

## Verdict

**Conditional / experimental for browser-only tracking. Verified control needs a hybrid.**

- With VITURE Web SDK 2.4.2 alone, a page **cannot** tell a held pose from a stalled sensor. No signal the SDK documents
  for browser use settles it.
- The page therefore shows `UNVERIFIED` for the live SDK, keeps drawing, and blocks control. This is the default and it
  is covered by tests.
- When a source supplies a sequence number and a production time with each pose, the same code is safe: in simulation a
  verified hold commits once and a frozen candidate never commits.
- **Recommendation:** get timestamped poses, either from VITURE or through a small native adapter over the existing G0
  capture. Its design is in [w0-native-adapter-design.md](w0-native-adapter-design.md).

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
measurements counts. An interruption cancels the candidate, releases the latched output, and blocks the key under the head
until the head leaves it. What interrupts depends on what the source can prove:

| | Snapshot without ids (Web SDK) | Snapshot with ids | Batched with ids (adapter) |
|---|---|---|---|
| Newest measurement over 100 ms old | Cannot be known | Interrupts | Interrupts |
| 50 ms without a callback or new evidence | Interrupts | Interrupts | Not used: age covers it |
| Missing measurements | Cannot be known | Earn no dwell time | Interrupt: over 1.5 sample intervals + 1 ms, or a number skipped |

## Results from simulation

These say nothing about the glasses, the SDK's real behaviour or the display path.

### Tests

| Check | Result |
|---|---|
| Web test suite | 161 passed, 0 failed |
| Existing Python suite | 156 passed, 14 skipped (they need glasses, the shim or the Windows SDK); 5 of the 156 are new |
| Port against the native FSM, same trace at the native sample rate | 277 of 277 commits on the same samples |
| Hardest case: identical quaternions, one held, one frozen at 40 ms | With ids: held commits once, frozen never. Without ids: identical output, `UNVERIFIED`, blocked |
| SDK slot frozen while HID traffic continues | Never commits |
| Fault matrix: sensor, SDK and main-thread stalls of 16/33/50/100/250/500 ms, all rates, 12 offsets, two modes | 5,184 runs, no stale commit, duplicate or reactivation |
| **Batched** fault matrix: sensor, transport and page stalls and lost samples, 60 Hz, 120 Hz and variable, 12 offsets, two transports | 1,728 runs. No commit on less than 80 ms of consecutive data, no output at any 10 ms check on data over 100 ms old |
| Hidden tab, resume, unplug, rapid restart, panic, late and duplicate callbacks, 10 connect cycles (fake SDK) | Pass; one subscription and no overlapping SDK commands |
| Replay of an exported recording | Identical logical events |
| Deliberately broken rules | 59 of 59 detected. Nine of the new ones were not at first; that led to seven more tests, one stricter one and one removed special case |

### Gesture agreement and added delay

245 labelled selections, 8 frame phases per rate, compared with the native FSM on the same trace. Delay is a commit-time
difference on that common timeline, **not physical latency**. Reproduce with `npm run report`.

**Snapshots with production ids (default policy).** Unchanged by the review fixes.

| Rate | Agreement % (min 95, target 99) | Missed / extra | Median ms (20 / 10) | p95 ms (35 / 20) |
|---|---|---|---|---|
| 30 | 93.8 **fail** | 103 / 27 | 28.8 **fail** | 68.4 **fail** |
| 60 | 97.9 minimum | 22 / 20 | 9.2 target | **35.4 fail** |
| 90 | 98.8 minimum | 12 / 12 | 10.6 minimum | 28.3 minimum |
| 120 | 98.7 minimum | 7 / 19 | 5.4 target | 20.7 minimum |
| 144 | 98.4 minimum | 7 / 25 | 5.2 target | 16.6 target |
| variable (7–40 ms) | 95.8 minimum | 50 / 33 | 22.0 **fail** | 69.6 **fail** |

**Snapshots without ids, as the Web SDK (experimental policy)**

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

### Every sample, timestamped, in batches

A simulated adapter: all samples of the trace cross an ordered channel with delays, wait for the next animation frame and
arrive together. **The transports are assumptions. No real one has been measured.** All rows use 8 phases of 245 selections.

| Transport (delay per sample) | 60 Hz median / p95 | 120 Hz median / p95 | Variable median / p95 | On arrival median / p95 |
|---|---|---|---|---|
| None | 8.4 / 15.5 | 4.0 / 7.8 | 12.0 / 31.2 | 0 / 0 |
| Local (2–5 ms) | 12.0 / 19.5 | 7.7 / 11.7 | 15.5 / **35.1 fail** | 3.5 / 4.8 |
| Moderate (10–20 ms) | **23.5 fail** / 32.5 | 19.4 / 25.4 | **28.0 / 47.4 fail** | 15.0 / 19.4 |
| Hiccups (local, 30–45 ms stall about every 2 s) | 12.2 / 19.9 | 7.9 / 12.1 | 15.8 / **35.6 fail** | 3.6 / 4.9 |
| Outages (local, 60–250 ms stall about every 5 s) | 11.8 / 19.4 | 7.7 / 11.8 | 15.8 / **35.5 fail** | 3.5 / 4.9 |

Limits in ms: median 20, p95 35. "On arrival" handles each sample when it arrives instead of in the next frame.

- **Agreement with native is 100 % in every row except Outages** (0 missed, 0 extra). This follows from the design: both decide
  on the same samples and the same device times, and transport only delays the decision. It confirms the logic, not the glasses.
- **Outages: 92.7–93.7 %, below the 95 % minimum, on purpose.** Data over 100 ms old releases output and the selection is lost.
  No run committed on old data.
- **60 Hz now meets the 35 ms limit:** p95 falls from 35.4 to 19.5 ms with a local transport.
- **Variable rendering (7–40 ms per frame) still misses it by 0.1 ms.** Its frames alone use 31.2 ms. Handling samples on
  arrival, not per frame, removes the problem, if the main thread is free between frames.
- **Budget for a constant transport delay** (interpolated from 5 ms steps; the median limit binds first): about 11 ms at 60 Hz,
  15 ms at 120 Hz, 3 ms with variable frames (there p95 binds), 20 ms on arrival.

### Real Chromium, synthetic motion

| Check | Result |
|---|---|
| Page cross-origin isolated in dev and in the production build | Yes |
| SDK 2.4.2 loads its WASM and reports its version | Yes, with no HID call made |
| Animation-frame timestamp equals `document.timeline.currentTime`, used to detect duplicate loops | Yes, 0 ms difference |
| Blocked page, frozen pose, Esc, re-arm, hidden page, leaving fullscreen | Each released output; Esc and an unrequested fullscreen exit needed an explicit re-arm |
| Batched demo in the production build: 500 ms delivery freeze | `STALE` and released about 100 ms after the last measurement; late samples did nothing |
| Export, import and replay | 136 of 136 events identical; batched demo 70 of 70 |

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
| Snapshot sources: 50 ms gap limit in place of the native ~8 ms gap rule | A page sees one pose per frame. Shorter stalls are tolerated but earn no dwell time. Batched sources use the native rule |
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
5. Without production ids the age of a pose is unknown, so the continuous age check cannot protect the Web SDK source.
6. **Duplicate device timestamps.** G0 saw about one per 10 s at 240 Hz. As in native, each one resets the gesture, releases the
   chord and rejects a running calibration. The trace contains none, so the 100 % above does not include this effect.
7. Output can outlive the 100 ms limit by one 10 ms check, or by as long as the page itself is blocked.
8. The trace is generated. It resembles the G0 stream (rate, 1 ms timestamps, sign flips) but is not evidence about people.
9. **Licence.** The Web SDK package contains no licence text; its demo server says "All rights reserved". Do not host the page
   publicly with the SDK until VITURE's terms are reviewed. The SDK is not in Git and never enters a build.

## Proposed solutions

| Option | Gives | Cost and risk |
|---|---|---|
| **A. Native adapter (recommended)** | Reuses G0 capture; sends `{seq, production time, quaternion}` to the page over a localhost WebSocket. The engine accepts it, in simulation. [Design](w0-native-adapter-design.md) | One small local process, clock mapping between process and page to be measured, no pure-web demo |
| **B. Ask VITURE** for a sequence number and device timestamp in `onPose` | Verified control in the browser alone | Outside our control. Worth asking now, in parallel |
| **C. Pose change as evidence** | Browser-only, experimental | Only if the fixture shows that a still pose changes with every measurement. Never "verified" |

The 60 Hz delay is solved by full samples (option A), not by a looser limit. Snapshots at 60 Hz still miss it.

## Decisions for the review

1. Approve, change or reject the [adapter design](w0-native-adapter-design.md), including its open questions.
2. Approve or change the fixture runs F1–F13.
3. Duplicate timestamps: keep the native reset, or decide native question Q12 ("skip") for both sides.
