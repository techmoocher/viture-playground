# W0 fixture checklist (issue #10)

**Nothing here has been run.** Each run is described, set up with the operator and approved separately, as in
[bench-checklist.md](bench-checklist.md). Its standard fixture placement applies. Fixture only: never worn.

## Before the first run

- [ ] Operator and run approved. One VITURE Pro only, other VITURE apps closed.
- [ ] Desktop Chrome or Chromium, current version noted. **Not a browser pane inside another app:** a covered pane stops
      animation frames while it still reports itself visible.
- [ ] SDK unpacked (`python scripts/setup_web_sdk.py`), page open at `http://localhost:5173`, "SDK 2.4.2 loaded" shown.
- [ ] Display cadence read from the page ("Display … fps") and compared with the system setting. Note both.
- [ ] On Linux the browser needs permission for the HID device. If Connect fails, stop and report; change no system rule
      without approval.
- [ ] Glasses upright on a rigid, flat table, cable taped, nobody touching the table.

One run = choose setup → Connect → … → Stop → **Export** → New run. Keep the window in front and uncovered.
Exports go into `data/` (git-ignored).

## Runs

| Run | What | Setup | Duration | Operator |
|---|---|---|---|---|
| F1 | First connection, listener beside the SDK | 240 Hz, minimal | 1 min | Untouched, then Stop |
| F2 | 10 connect cycles | 240 Hz, minimal; Connect, 5 s, Stop, ×10 in one run | 3 min | Untouched |
| F3–F6 | Pose rates | 60, 90, 120, 240 Hz, "untouched" ticked | 4 × 60 s | Untouched |
| F7 | Stationary | 240 Hz, "untouched" ticked | 10 min | Untouched |
| F8 | Axes and signs | 240 Hz; `N`, then Space before and after each move, holding still 2 s: left 90°, right 90°, nose down, right side down | 5 min | Guided, one move at a time |
| F9 | Recenter | `N`, turn about 45°, `N` | 2 min | Guided |
| F10 | Unplug and replug | Unplug 5 s, replug, Connect, `N` | 2 min | Guided |
| F11–F13 | Load | minimal, normal, heavy | 3 × 60 s | Untouched |
| F14 | Endurance | 240 Hz, normal | 30 min | Untouched |
| F15 | 120 Hz display, if available | Repeat F6 and F7 | 11 min | Untouched |

F1 decides whether the rest makes sense. Stop there if the glasses do not connect or the pose never changes.

## What to read

| Question | Where | Accept |
|---|---|---|
| **Does a still pose change with every measurement?** | F7 `summary.json`: `unchangedFraction`, `longestUnchangedMs` | No threshold. Repeats longer than 50 ms rule out the experimental policy |
| Do HID reports pause when the pose does? | F7 `reports.csv` beside `poses.csv` | Descriptive |
| Are IMU and control traffic separable? | F1 `reports.csv`: `role` not `ambiguous` | Descriptive |
| Callbacks/s at 60 / 120 Hz | `acceptance` | ≥ 55 / 105 (target 59 / 115) |
| Callback interval p95 / p99 in display periods | `acceptance` | ≤ 1.5 / 2 (target 1.25 / 1.5) |
| Jitter / drift | F7 `acceptance` | ≤ 0.1° / 0.25 °/min (target 0.05° / 0.1) |
| Signs | F8, relative yaw, pitch, roll at the markers | Left +, nose down +, right side down +, as G0 |
| Pose from the old session | F2, F10: events after `session_start` | No commit; `leftover_pose` only until the pose changes |
| Unplug | F10 | `session_end device_unplugged`; new neutral needed |
| Duplicate loops | F2, F14: `callbacks.duplicates` | 0 |
| Endurance | F14: `pageErrors`, callbacks/s of the first and last minute (from `poses.csv`) | 0 errors, no decline |

With the live SDK the page must show `UNVERIFIED` and block control in every run. Anything else is a defect: stop.

These runs **cannot** show that the page detects a stalled sensor: nothing in them stalls the sensor on purpose, and the
page has no reference to check against. They measure delivery, stability and whether pose changes carry any information.
