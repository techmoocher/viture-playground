# W0 fixture checklist (issue #10)

**Nothing here has been run. F1–F10 are retained, F11–F15 are deferred** (third review). These runs use the VITURE Web SDK; those
through the native adapter are in [w0-adapter-checklist.md](w0-adapter-checklist.md). Each run is described, set up
with the operator and approved separately, as in [bench-checklist.md](bench-checklist.md). Its standard fixture placement
applies. Fixture only: never worn.

## Before the first run

- [ ] Operator and run approved. One VITURE Pro only, other VITURE apps closed.
- [ ] Desktop Chrome or Chromium, current version noted. **Not a browser pane inside another app:** a covered pane stops
      animation frames while it still reports itself visible.
- [ ] SDK unpacked (`python scripts/setup_web_sdk.py`), page open at `http://localhost:5173`, "SDK 2.4.2 loaded" shown.
- [ ] Display cadence read from the page ("Display … fps") and compared with the system setting. Note both.
- [ ] On Linux the browser needs permission for the HID device. If Connect fails, stop and report; change no system rule
      without approval.
- [ ] Glasses upright on a rigid, flat table, nobody touching the table. Cable taped, with slack for the turns in F1, F8 and F9.
- [ ] For F1: two tape lines at a right angle on the table, the glasses aligned with the first.

One run = choose setup → Connect → … → Stop → **Export** → New run. Keep the window in front and uncovered.
Exports go into `data/` (git-ignored).

## Runs

| Run | What | Setup | Duration | Operator |
|---|---|---|---|---|
| **F1** | First connection, **deliberate rotation**, listener beside the SDK | 240 Hz, minimal | 2 min | Guided, steps below |
| F2 | 10 connect cycles | 240 Hz, minimal; Connect, 5 s, Stop, ×10 in one run | 3 min | Untouched |
| F3–F6 | Pose rates | 60, 90, 120, 240 Hz, "untouched" ticked | 4 × 60 s | Untouched |
| F7 | Stationary: how often is a snapshot repeated? | 240 Hz, "untouched" ticked | 10 min | Untouched |
| F8 | Axes and signs | 240 Hz; `N`, then Space before and after each move, holding still 2 s: left 90°, right 90°, nose down, right side down | 5 min | Guided, one move at a time |
| F9 | Recenter | `N`, turn about 45°, `N` | 2 min | Guided |
| F10 | Unplug and replug | Unplug 5 s, replug, Connect, `N` | 2 min | Guided |
| F11–F13 | *Deferred.* Load | minimal, normal, heavy | 3 × 60 s | Untouched |
| F14 | *Deferred.* Endurance | 240 Hz, normal | 30 min | Untouched |
| F15 | *Deferred.* 120 Hz display, if available | Repeat F6 and F7 | 11 min | Untouched |

### F1, step by step

An untouched pair of glasses cannot show whether a constant pose is a still one or a dead one. F1 therefore turns them on
purpose. Turn by hand, flat on the table, in about 2 s, and take the hand away before each marker.

1. Connect. Leave untouched for 10 s, then `N` and wait until the calibration is shown (3 s).
2. `Space`. **Turn 90° left**, from the first tape line to the second. Let go, `Space`, untouched for 5 s.
3. `Space`. **Turn back** to the first line. Let go, `Space`, untouched for 5 s.
4. Stop, Export.

| F1 result | Meaning |
|---|---|
| Yaw goes from about 0° to about +90° and back to about 0°, in step with the markers | The pose stream is live, and left is positive as in G0. Continue |
| The pose never changes, although HID reports arrive | The SDK is not decoding. **Stop** |
| The pose changes, but yaw is negative, or pitch or roll carries the turn | The frame differs from G0. **Stop**: F8 and every gesture setting depend on it |
| The glasses do not connect, or control is ever unblocked | **Stop** |

About ±5° is expected from placing by hand. F1 checks response and sign, not accuracy.

### F7: what it asks, and what it cannot answer

**Question:** while the fixture is untouched and HID reports keep arriving, how often is one frame's pose bit-identical to the
previous frame's, and how long do such repeats last?

The earlier question, "does a still pose change with every measurement?", **cannot be answered by this run**. The page sees one
pose per display frame, about 60 of some 200 measurements a second at 60 Hz. What happened between two frames is not visible, and
the SDK gives no number that links a pose to a measurement.

| Result | What it supports | What it does not |
|---|---|---|
| Repeats are common, or longer than 50 ms | The experimental pose-change policy would interrupt a still head. It is unsuitable | That the sensor or the SDK stalled |
| Repeats are rare or absent | The stored pose was usually rewritten between two frames, in this run | That every measurement changes the pose, that a changed pose is recent, or that the policy is safe |

Either way the result is descriptive. It can rule the policy out; it cannot validate it, and the live SDK stays `UNVERIFIED`.

## What to read

| Question | Where | Accept |
|---|---|---|
| **How often, and for how long, are snapshots of an untouched fixture bit-identical?** | F7 `summary.json`: `unchangedFraction`, `longestUnchangedMs` | Descriptive. Repeats longer than 50 ms rule out the experimental policy; their absence does not support it |
| Did HID reports continue during those repeats? | F7 `reports.csv` beside `poses.csv` | Descriptive |
| Does the pose follow a real rotation? | F1: relative yaw between the markers | About +90°, then about 0° |
| Are IMU and control traffic separable? | F1 `reports.csv`: `role` not `ambiguous` | Descriptive |
| Callbacks/s at 60 / 120 Hz | `acceptance` | ≥ 55 / 105 (target 59 / 115) |
| Callback interval p95 / p99 in display periods | `acceptance` | ≤ 1.5 / 2 (target 1.25 / 1.5) |
| Jitter / drift | F7 `acceptance` | ≤ 0.1° / 0.25 °/min (target 0.05° / 0.1) |
| Signs | F8, relative yaw, pitch, roll at the markers | Left +, nose down +, right side down +, as G0 |
| Pose from the old session | F2, F10: events after `session_start` | No commit; `leftover_pose` only until the pose changes |
| Unplug | F10 | `session_end device_unplugged`; new neutral needed |
| Duplicate loops | F2: `callbacks.duplicates` | 0 |
| Endurance (deferred) | F14: `pageErrors`, callbacks/s of the first and last minute (from `poses.csv`) | 0 errors, no decline |

With the live SDK the page must show `UNVERIFIED` and block control in every run. Anything else is a defect: stop.

With F11–F13 deferred, behaviour under load stays untested. With F15 deferred, the 120 Hz criteria are measured only if the display used already runs at 120 Hz. Otherwise they stay
untested, and so does endurance.

These runs **cannot** show that the page detects a stalled sensor: nothing in them stalls the sensor on purpose, and the
page has no reference to check against. They measure delivery, stability and how often snapshots repeat.
