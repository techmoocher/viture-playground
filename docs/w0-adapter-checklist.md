# W0 adapter checklist: runs A1–A6 (issue #10)

**Nothing here has been run.** Each run needs its own approval from the operator, directly before it starts. An approval for one
run does not cover the next. Fixture only: never worn.

**The content of A1–A6 is a proposal.** The review asked for an A1–A6 checklist, but neither the issue nor the repository defines
these runs. They cover step 5 of the [adapter design](w0-native-adapter-design.md). Change them before the first approval.

## Before the first run, without glasses

On the Windows PC that will be used, with the glasses unplugged:

- [ ] `.venv\Scripts\python -m pytest` passes. It includes the capture shim and SDK binding tests that are skipped on Linux.
- [ ] In `web/`: `npm ci`, `npm run build` and `npm test` pass, with `HEADMUSIC_PYTHON` set to `.venv\Scripts\python.exe`. Two tests that
      freeze the adapter process are skipped: Windows has no signal for it.
- [ ] `headmusic bridge --source synthetic --diagnostics`, one minute in the page, Export, `npm run adapter-run -- <export.zip>`:
      nothing missing, `replayIdentical` true. Note the delay: it is the first one measured on Windows.
- [ ] `headmusic bridge --source replay --session <G0 run R2> --diagnostics`, whole session, same analysis. This gives the real G0
      duplicates under both policies **without a new hardware run**. R6a adds duplicates while the glasses are being turned.

Any failure here: stop. No glasses are connected until it is understood.

## Before each run

- [ ] Operator and this one run approved. One VITURE Pro, other VITURE apps closed, no other `headmusic` command running.
- [ ] Glasses upright on a rigid, flat table, cable taped with slack. `headmusic check-placement` is a hardware run of its own and
      is part of the approval.
- [ ] Desktop Chrome or Chromium in front, not covered, display cadence noted. Diagnostics panel visible unless the run says otherwise.
- [ ] Start `headmusic bridge --source viture --diagnostics`. In the page (`http://localhost:5173`): "Native adapter on this
      computer", port and token, Connect. **The glasses are opened at Connect, not before.**

Afterwards: Stop, **Export**, Ctrl+C in the terminal, `npm run adapter-run -- <export.zip>`. Exports go into `data/` (git-ignored).

## Runs

| Run | Question | Steps | Duration | Operator |
|---|---|---|---|---|
| **A1** | Does it connect and stream? | Connect, 60 s untouched, Stop | 2 min | Untouched |
| **A2** | Does the pose follow a real turn, with the G0 signs? | `N`; then, with `Space` before and after each: 90° left, back, nose down, back, right side down, back | 5 min | Guided, one move at a time |
| **A3** | Delay, stability and duplicates | Tick "Glasses untouched", Connect, `N` after 10 s, hide the panel (`D`), leave alone. The visible panel alone adds about 18 ms at p99 | 10 min | Untouched |
| **A4** | Unplug and replug | `N`, 10 s, unplug 5 s, replug, wait for the stream, `N`, 10 s | 2 min | Guided |
| **A5** | Page and adapter failures | `N`, then 10 s apart: close the page's tab and connect again, `N`, Ctrl+C in the terminal. Export before the tab is closed and at the end | 3 min | Glasses untouched |
| **A6** | PC sleep | `N`, 10 s, sleep the PC for 30 s, wake it, wait 30 s, `N` if asked | 3 min | Glasses untouched |

Order: A1 first. Each later run only if the one before it was accepted. A3 needs A2, because an untouched run cannot tell a still pose
from a dead one.

## Accept

| Run | Accept | Stop at once |
|---|---|---|
| All | `replayIdentical`, no page error, `evidence` begins with "physical", no identifier in the export or terminal | The page shows `VERIFIED` while data is missing or old; a chord stays on without fresh samples |
| A1 | One session; 240 Hz selected; about 202 samples/s (G0: 202.5); `missing` 0; `0 lost in the capture ring`; the glasses are released within 15 s of Ctrl+C | SDK error, or no samples 10 s after "glasses connected" |
| A2 | Relative yaw about +90° then 0°; pitch positive for nose down; roll positive for right side down. About ±5° from placing by hand | A wrong sign or axis |
| A3 | `missing` 0; jitter ≤ 0.1° and drift ≤ 0.25 °/min (the issue's minimum); no sample over 100 ms. Delay p99 is reported against the 10 ms target, not used to stop | The sample rate falls or the age rises steadily |
| A4 | `stream_end` with `usb_device_removed`; chord released at 100–110 ms of age at the latest; connection 2; a new neutral is needed | The old neutral still applies |
| A5 | New tab: a new session, neutral needed again, same glasses connection. Ctrl+C: session ends at once, output released | Anything stays active after the adapter is gone |
| A6 | Every sample from before the sleep is refused. Either the stream resumes with a new session, or an error is shown | A commit from data older than 100 ms |

## Evidence for the duplicate decision (from A2, A3 and the G0 replays)

The default stays `reset`. `npm run adapter-run` lists every duplicate and judges the same recorded stream under both policies.

| Question | Where | Would support "skip isolated" |
|---|---|---|
| Do duplicates still look as in G0? | `duplicates.perMinute`, `arrivalLagMs` | About 6 a minute, about 1 ms after the sample before |
| Do they stand alone? | `duplicates.isolated` of `count` | All, or nearly all |
| Is the extra sample a plausible pose, also during a turn? | `duplicates.stepDeg`, A2 and R6a | Steps like those between normal samples |
| What does each policy cost? | `policies` | Clearly fewer forced releases and rejected calibrations |

These are questions for the decision, not validated limits. In ten minutes about 60 duplicates are expected, so an event rarer than
about 5 % of them can be missed. Adoption means changing both defaults in one commit: `flags.duplicate_timestamp` (native) and
`duplicateTimestamp` (page).

## What these runs cannot show

- A delay that every sample shares, inside the glasses, USB or SDK, and the delay of the display.
- What happens if the sensor freezes while the SDK keeps sending new numbers. Nothing here forces that.
- Use on a head, endurance beyond ten minutes, other firmware or other PCs.
