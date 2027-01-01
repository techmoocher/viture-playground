# W0 report: pose freshness in Chromium (issue #10)

**Status (2026-12-31):** the hardware-independent part is complete, now including the native adapter (steps 1–4 of its design)
with synthetic and recorded sources. **No live run was made**, so every physical criterion is untested. Physical runs, the
adapter's live source, public hosting and W1 wait for separate approval.

## Changes after the second review

| Request | Result |
|---|---|
| 1. Blockage simulator | It was wrong in four ways (below). Corrected, and the matrix rerun: 5,184 batched runs, no violation |
| 2. Duplicate timestamps | Simulated at the G0 rate: **5.7 forced releases per minute, 7.7 % of holds interrupted, 24 % of calibrations rejected**, agreement 97.1 % |
| 3. Reset or skip | An experimental "skip isolated" policy removes nearly all of that. **The default is still reset** |
| 4. Clock uncertainty | Enforced at every tick, frame and message, with expiry, sleep and recovery |
| 5. Diagnostics and backlogs | `--diagnostics` sends the native findings; the page counts disagreements. A backlog is limited to about 0.5 s |
| 6. Ten-minute benchmark | Done, 121,671 and 121,726 samples. None dropped, all native commits matched. Delay p99 8.2 ms in Node, **28.1 ms in the Chromium page, which misses the 10 ms target** |
| 7. Limits kept | Localhost only. No glasses, no public deployment, no W1. Gesture parameters, thresholds and `ca0f780` are unchanged |

**What was wrong in the blockage simulator.** The earlier result "1,728 runs, no violation" was partly untested, because:
- a block that fell between two frames did not block anything, and the page's timer kept running;
- timer ticks just before a block were lost;
- an overdue frame ran at the next regular frame, not at the end of the block;
- the timer always ran first afterwards, which a browser does not promise, and handling on arrival was not modelled.

Now the page is an event loop: nothing runs during a block, and everything overdue runs at its end, in all three orders. The judge
looks after every task, not only at ticks. One page defect came out of this: after a block a frame could draw before the timer had
released outdated output. The page now checks age before it draws.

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
  capture. The adapter now exists and works without glasses; see [its design](w0-native-adapter-design.md).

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
- `src/headmusic/bridge/`: the native adapter, started with `headmusic bridge`. Existing native modules and the capture shim are
  unchanged, except for the new command in `cli.py`.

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
| Web test suite | 242 passed, 0 failed |
| Python suite | 199 passed, 14 skipped (they need glasses, the shim or the Windows SDK) |
| Port against the native FSM, same trace at the native sample rate | 277 of 277 commits on the same samples |
| Hardest case: identical quaternions, one held, one frozen at 40 ms | With ids: held commits once, frozen never. Without ids: identical output, `UNVERIFIED`, blocked |
| SDK slot frozen while HID traffic continues | Never commits |
| Fault matrix: sensor, SDK and main-thread stalls of 16/33/50/100/250/500 ms, all rates, 12 offsets, two modes | 5,184 runs, no stale commit, duplicate or reactivation |
| **Batched** fault matrix, corrected: sensor, transport and page stalls and lost samples, 60 Hz, 120 Hz and variable, 12 offsets, two transports, per frame and on arrival, three orders after a block | 5,184 runs. No commit on less than 80 ms of consecutive data, no output after any page task on data over 100 ms old |
| Real adapter process and socket, each failure forced | 8 of 8 pass, see below |
| Hidden tab, resume, unplug, rapid restart, panic, late and duplicate callbacks, 10 connect cycles (fake SDK) | Pass; one subscription and no overlapping SDK commands |
| Replay of an exported recording | Identical logical events |
| Deliberately broken rules | Earlier rounds 59 of 59 detected. This round: 64 of 65. 14 were not detected at first, which led to new or stricter tests. The last one changes no result: it guards number precision that whole-millisecond timestamps do not need |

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
arrive together. **The transports are assumptions**; the real socket is measured further below. All rows use 8 phases of 245 selections.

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

### Duplicate device timestamps

G0 saw 61 duplicates in 600 s at 240 Hz: one extra sample about 1 ms after the previous, with the same millisecond and a different
value. The simulation adds such samples at random times, which is an assumption. 8 placements of 245 selections, local transport, on
arrival; agreement is with native on the trace **without** duplicates. 1,000 calibrations per row.

| Duplicates | Policy | Agreement % | Forced releases / min | Interrupted holds | Sound lost % | Calibrations rejected % |
|---|---|---|---|---|---|---|
| G0 rate | reset (default) | 97.1 | 5.73 | 147 (7.7 %) | 11.0 | 24.4 |
| G0 rate | skip isolated | 100.0 | 0.02 | 0 | 0.1 | 0.2 |
| 10 × G0 rate | reset | 77.7 | 23.94 | 724 (45.2 %) | 59.8 | 95.5 |
| 10 × G0 rate | skip isolated | 97.6 | 4.69 | 132 (6.9 %) | 8.9 | 23.5 |
| Two at once | reset | 97.0 | 5.71 | 147 (7.7 %) | 11.1 | 24.4 |
| Two at once | skip isolated | 97.0 | 5.71 | 148 (7.8 %) | 11.1 | 24.4 |
| Two within 50 ms | reset | 96.7 | 5.73 | 147 (7.8 %) | 11.3 | 24.7 |
| Two within 50 ms | skip isolated | 97.3 | 5.73 | 155 (8.1 %) | 10.9 | 24.7 |

- **Commit agreement hides the problem.** 97.1 % passes the 95 % minimum, yet a held chord stops about every 10 s, and one
  calibration in four fails.
- **"Sound lost"** is longer than the fault, because the key under the head stays blocked until the head leaves it.
- **Skip isolated** ignores a sample only if the repeated timestamp is its sole fault, no sample is missing before it, its pose
  did not jump, and no other duplicate was skipped in the last 100 ms. It earns no dwell time and does not renew the data's age.
  Everything else still resets, as the two-duplicate rows show. No run of either policy broke a safety rule.
- **Parity:** on a trace with isolated duplicates, "reset" and "skip isolated" give exactly the commits of `ca0f780` with its
  settings `reset` and `skip`. One difference remains: native rejects a calibration with a skipped sample, W0 does not.
- **Recommendation:** adopt skip isolated on both sides together (native question Q12), after the fixture run confirms that
  duplicates still look as in G0. Until then the default stays.

### Native adapter without glasses

The page's own source, engine and recorder against a real `headmusic bridge` process over a real WebSocket.

| Forced failure, while G is held | Result |
|---|---|
| None | Every sample once; same commits as the direct run |
| Adapter killed | Released when the socket closes; newest data 6 ms old |
| Adapter frozen 500 ms, socket open | Released by age at 108 ms; recovers |
| Adapter frozen 4.5 s | Released by age at 103 ms; synchronisation expires as well |
| Connection stalled 60 ms | Delay only, nothing lost |
| Connection stalled 300 ms | Released by age at 101 ms; the backlog does not act |
| Page blocked 2 s | Adapter drops the 280 oldest samples. The page releases on its first task afterwards, so output lasted 2 s (limitation 7) |
| Sensor paused 500 ms | Released by age |

**Ten-minute benchmark** (601 s, 364 selections, `npm run benchmark`). Two adapters ran at the same time on one laptop (4-core
i5-10310U, Linux, normal desktop in use). Node shares the adapter's clock, so its delays are exact. The Chromium page can only give
an upper bound, too long by at most its clock uncertainty (2.3 ms).

| | Node client, clean trace | Page in headless Chromium 159, duplicates at the G0 rate |
|---|---|---|
| Delay p50 | 3.5 ms | 4.7 ms |
| Delay p95 | 6.3 ms | 13.7 ms |
| Delay p99 (target 10 ms) | 8.2 ms | **28.1 ms, misses** |
| Delay maximum | 86.9 ms | 81.4 ms |
| Samples received / dropped | 121,671 / 0 | 121,726 / 0 |
| Interruptions while running | 0 | 55, one for each of the 55 duplicates |
| Native commits matched / missed / extra | 412 / 0 / 0 | 413 / 0 / 0 (deciding sample differs by at most 5 ms) |
| Clock uncertainty, highest; losses | 2.9 ms; 0 | 2.3 ms; 0 |
| Native and page verdicts that differ | 0 | 0 |
| Replay of the whole run | Identical | Identical |
| Adapter: CPU, memory | 23 % of one core, at most 24 MB | 22 % of one core, at most 24 MB |
| Client: CPU, memory | 9 % of one core, 449 MB at the end | 70 % of one core, 454 → 561 MB (all browser processes) |

- **Delay** runs from the simulated SDK callback to the page's handler. Up to 5 ms of it is the adapter's own drain interval.
- **The data never looked fresher than it was:** in Node the page took each sample as 0.2–1.4 ms older than the truth.
- **Why the page misses the target:** the samples wait for its main thread. A trace showed layout and painting of the diagnostic panel
  (about 10 ms, four times a second); with the panel hidden, p99 was 8.4 ms in an 8 s run. That does not explain the whole tail of the
  ten minutes, which also holds other load on the laptop. The page had a worse defect, a needless layout on every frame, now fixed.
- **What it means:** the gesture limits (20 ms median, 35 ms p95) are not at risk, and the maximum stayed under 100 ms, but by less
  than 20 ms. W1 should keep heavy page work away from sample handling, for example in a worker, and measure again on Windows.
- **Memory** grows because the whole run is kept for export, about 120,000 poses. The adapter's own memory did not grow.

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
6. **Duplicate device timestamps** still reset by default, with the cost measured above. The 100 % of the transport table does not
   include them.
7. Output can outlive the 100 ms limit by one 10 ms check, or by as long as the page itself is blocked (2 s in the test above). W1's audio must therefore
   not depend on the page's main thread to fall silent.
8. The trace is generated. It resembles the G0 stream (rate, 1 ms timestamps, sign flips) but is not evidence about people.
9. **Adapter timing was measured on Linux with simulated samples.** Windows timers, the real capture shim and USB are not covered.
10. If the page's clock stands still during sleep while the adapter's runs, one message already under way can look fresh. The next
    message shows the jump and ends the session.
11. **Licence.** The Web SDK package contains no licence text; its demo server says "All rights reserved". Do not host the page
   publicly with the SDK until VITURE's terms are reviewed. The SDK is not in Git and never enters a build.

## Proposed solutions

| Option | Gives | Cost and risk |
|---|---|---|
| **A. Native adapter (recommended)** | Reuses G0 capture; sends `{seq, production time, quaternion}` to the page over a localhost WebSocket. The engine accepts it, in simulation. [Design](w0-native-adapter-design.md) | Built and tested without glasses. Left: the live source on Windows, and a fixture run. No pure-web demo |
| **B. Ask VITURE** for a sequence number and device timestamp in `onPose` | Verified control in the browser alone | Outside our control. Worth asking now, in parallel |
| **C. Pose change as evidence** | Browser-only, experimental | Only if the fixture shows that a still pose changes with every measurement. Never "verified" |

The 60 Hz delay is solved by full samples (option A), not by a looser limit. Snapshots at 60 Hz still miss it.

## Decisions for the review

1. Duplicate timestamps: keep reset, or adopt skip isolated on both sides.
2. Approve the adapter's live source (`--source viture`) and step 5 of its design, or change them first.
3. Approve or change the fixture runs F1–F13.
