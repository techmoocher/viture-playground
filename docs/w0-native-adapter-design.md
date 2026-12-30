# Native pose adapter: design (issue #10)

**Status (2026-12-29): design for review. Nothing of it is implemented, and no hardware was used.**

## Purpose

Give the browser what the Web SDK cannot: every pose sample, with a sequence number and a production time. The adapter reuses
the G0 acquisition pipeline and adds one thing, a local connection to the page.

**It does not** know about neutral, yaw regions, dwell, chords, music or gameplay. It does not smooth, resample, repair or
drop invalid samples, does not record, and never decides whether a pose may control anything. The page's engine decides that.

## Overview

```
 Windows PC
┌──────────────────────── adapter process ─────────────────────────┐        ┌───────── page (Chromium) ─────────┐
│ G0, unchanged                        new: headmusic/bridge/      │        │ new: src/live/adapter-source.ts   │
│ SDK callback → capture shim ring                                 │        │                                   │
│   → VitureSdkSource thread ── sink ──► stamper ──► bounded queue │  WS    │ parse → clock mapping → Engine    │
│     (drains every 5 ms)                (gate's      │            │ local- │                         (as is)   │
│                                         o_min)      └► sender ───┼─ host ─►                                   │
└──────────────────────────────────────────────────────────────────┘        └───────────────────────────────────┘
```

| Part | Task | Must not |
|---|---|---|
| `CaptureShim`, `VitureSdkSource` | As in G0: connect, capture, drain, detect unplug, reconnect | Be changed |
| Stamper | Adds the estimated production time to each `RawPoseSample` | Block; judge or drop samples |
| Queue | Holds at most 250 ms of samples. When full, drops the **oldest** | Block the acquisition thread |
| Sender | One thread or event loop: batches what is waiting, writes to the socket, answers clock pings | Touch the SDK |
| `adapter-source.ts` | Turns messages into the engine's existing inputs: `session_start`, `pose`, `session_end` | Contain gesture rules |

`headmusic.bridge` may import acquisition, orientation, tracking, types and config. Nothing imports `headmusic.bridge` except
the CLI. `tests/test_architecture.py` gets both rules, plus: no `gesture`, `instrument` or `music` import in the bridge.

Start: `headmusic bridge`, with `--source viture` (default), `synthetic` or `replay <session>`. The last two need no glasses.
Only one process may own the glasses, so `view`, `record` and the page's Web SDK source are not used at the same time.

## Measurement identity and time

| Field | From | Used by the page for |
|---|---|---|
| `seq` | Shim callback counter. Assigned before the overflow check, so a lost record leaves a hole | Duplicates and lost samples |
| Device time | `device_ts_raw` (1 ms resolution, restarts on replug) | Order, gaps and dwell |
| Production time | Estimated on the host clock (below), then mapped to the page clock | Age, watermark after an interruption |

In pose mode the shim only counts raw IMU callbacks and gives them no `seq`. The adapter must therefore run in pose mode.

**Production time** = device time + `o_min`, the G0 gate's rule (least-delayed arrival on this connection, allowed to rise by
200 ppm). The stamper runs the existing `OrientationProcessor` and `TrackingGate` unchanged and reads the age that the gate
reports, so the rule exists once. An invalid sample gets the last valid sample's estimate plus the device-time difference; it
never moves the baseline. Neutral is never requested there.

What this cannot see: a delay that every sample of a connection shares, inside the glasses, USB or SDK. The gate's age is
therefore a lower bound of the true age. G0 measured lateness above that floor of at most 2.64 ms in stationary runs.

**Host clock to page clock.** Python's and the page's clocks have different origins.

1. The page sends a ping with its time `t0`. The adapter answers with its host time `h`. The page receives it at `t3`.
2. The true offset lies in `[t0 − h, t3 − h]`. The page intersects the ranges of recent pings and widens them slowly for drift.
3. It uses the **lower end**. The error then only makes data look older, by at most the width of the range, never fresher.
4. No session starts before a range narrower than 5 ms exists. Pings repeat every second. An empty intersection, as after PC
   sleep, ends the session and starts the mapping again.

A corrected mapping changes age only. Dwell runs on device time; this is already tested in the engine.

## Protocol (version 1)

JSON text over a WebSocket on `127.0.0.1`. About 200 samples/s in at most 200 messages/s; a binary format is not needed.

| Message | Direction | Content |
|---|---|---|
| `hello` | Page → adapter | Protocol version, token |
| `ping` / `pong` | Page → adapter → page | `t0`; `h` |
| `stream_start` | → page | Connection number, source kind, requested and selected Hz, sample interval from the measured G0 rate |
| `samples` | → page | Rows of `[seq, device_ns, produced_ns, qw, qx, qy, qz]` in order; `null` for a non-finite number |
| `stream_end` | → page | Reason: unplugged, stopped, error |
| `status` | → page | Waiting for device, SDK error code, dropped-sample count |

- Nanosecond times are sent as decimal strings: they can exceed what a JavaScript number holds exactly.
- The quaternion is the SDK's own, unnormalised and in its own sign. The page validates it, as it does now.
- **Not sent:** serial number or its hash, firmware, PID, USB path, log text.
- An unknown version or malformed message closes the connection with a reason. Nothing is guessed.

**In the page:** each connection number becomes a new engine session with `kind: 'native-adapter'` (new value), `productionIds: true`,
`delivery: 'batched'`, and the sample interval. A new session needs a new neutral, as in G0. Samples are pushed **when the
message arrives**, not in the next animation frame, with `tFrame: null`. Drawing stays per frame.

## Failure behaviour

Limits are the existing ones. The adapter adds none.

| Failure | Noticed by | Result |
|---|---|---|
| Sensor or USB stops | Page: age over 100 ms. The adapter's own unplug check takes about 1 s | Output released at 100–110 ms; `stream_end` follows |
| Samples lost in the ring or the queue | Page: hole in `seq` | Gesture reset |
| Transport stall under 100 ms | – | Delay only, nothing lost |
| Transport stall over 100 ms | Page: age | Released; the late samples cannot act |
| Adapter crashes or is closed | Page: socket closes, or age | Released at once |
| Adapter hangs with the socket open | Page: age | Released at 100–110 ms |
| Page blocked | Page, on its next input | Queue drops its oldest; age and hole both interrupt |
| Page closed | Adapter: socket closes | Queue is emptied. Acquisition continues until `bridge` stops |
| Two pages | Adapter | The second is refused |
| Replug or PC sleep | New connection number, or the mapping check | New session, new neutral |
| Duplicate device timestamp (about one per 10 s in G0) | Page | Gesture reset, as native. See open question 1 |

## Security and privacy

A local port can be reached by any web page the user has open, so all of these apply:

- Bind to `127.0.0.1` only. There is no option for other interfaces.
- Exact `Origin` allow-list (`http://localhost:5173` by default) and a check of the `Host` header.
- A random token per start, printed in the terminal, typed into the page and sent in `hello`. It is not put in a URL or log.
- One client. No command can reach the glasses: the page can only say hello, ping and close.

## Delay budget

From the batched simulation in the [report](w0-report.md). The limits stay at 20 ms median and 35 ms p95, in addition to native.

| Handling in the page | Constant transport delay that still passes |
|---|---|
| On arrival (chosen) | 20 ms |
| Per frame, 120 Hz | about 15 ms |
| Per frame, 60 Hz | about 11 ms |
| Per frame, 7–40 ms frames | about 3 ms |

Known part: the acquisition thread drains every 5 ms, so a sample waits 0–5 ms. Socket and browser event-loop time are
**unknown** until measured. Target for the software-only measurement below: p99 of capture-to-page delay ≤ 10 ms.

## Alternatives

| Option | Why not |
|---|---|
| Server-sent events from Python's standard library | No new dependency, but one-way: clock pings need separate requests, which widens the offset range |
| Our own WebSocket code | No dependency, but we would own handshake, framing and their security |
| WebTransport or WebRTC | Certificates or signalling, for nothing we need on one machine |
| Native messaging or an extension | An installation per browser; harder to test |
| Move the gesture engine into the adapter | Breaks the required separation, and the page could no longer show why it blocks |

**Proposed dependency:** the `websockets` package, as an optional extra (`pip install -e .[bridge]`). Core install stays NumPy only.
Its licence and current version are to be checked when it is added.

## Implementation and test plan, once approved

| Step | Content | Done when |
|---|---|---|
| 1 | Stamper and queue, driven by synthetic and replayed sessions | Production times equal the gate's; overflow leaves a hole; the producer never blocks |
| 2 | Server and protocol | Wrong origin, host, token, version and second client are refused; no identifier is in any message |
| 3 | `adapter-source.ts` with clock mapping | A fake server with offset, drift, delay and a jump never makes data look fresher than it is |
| 4 | Both together, no glasses | The trace through a real socket gives the native commits; each row of the failure table is forced; delay p50/p95/p99 measured over 10 min |
| 5 | **Separate approval:** fixture run with the glasses | F1 rotation, stationary run, unplug and replug, through the adapter |

Steps 1–4 need no hardware. Existing tests must pass unchanged, and the capture shim, G0 modules and page engine keep their
behaviour. The live source works on Windows only, because the shim does; steps 1–4 also run on Linux.

## Open questions for the review

1. **Duplicate timestamps.** About one per 10 s at 240 Hz releases a held chord and rejects about one calibration in four (3 s window).
   Proposal: keep the native reset for now, and decide "skip" (native question Q12) for both sides together.
2. **Dependency.** Is `websockets` as an optional extra acceptable?
3. **Which clock-range limit?** 5 ms is proposed. It adds up to 5 ms to the reported age, never less.
4. **Recording.** Should a run be recorded natively as well, for comparison? Proposal: no. The page's export already holds sequence
   numbers, device and production times.
5. **Hosted page.** A page from a public site would face Chromium's local-network rules, and VITURE's licence is not reviewed.
   Proposal: localhost only.
