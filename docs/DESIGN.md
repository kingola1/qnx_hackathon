# Interlink — System Design

Status: v2, 17 Nov 2026. Must-have features (intercept, inspect, chaos, timeline) are implemented and verified end-to-end. Replay/contracts remain stretch items; session JSONL is already recorded.

## 1. Goals and non-goals

**Goals**

- Put a proxy between a QNX client and a resource manager without changing either one's code, only the path the client opens.
- Record every request: when it arrived, how long the real driver took, how long the client waited, what bytes came back.
- Inject faults on command: delay, drop the reply, corrupt bytes, kill the server.
- Show all of it live in a browser, with a hit/miss timeline for the client's 10 ms loop.
- Never let the tooling disturb the thing it measures: no network I/O on the request path.

**Non-goals**

- Generic interception of raw `MsgSend()` traffic. Interlink proxies `read()` on a resource manager. `write()` and `devctl()` are future work.
- Multiple upstream drivers per proxy instance. Run one proxy per driver.
- Authentication on the control port. It is a lab tool on a private network; the README says so.

## 2. System overview

```
 QNX 8.0 target (QEMU)                                    Ubuntu VM            Browser
┌───────────────────────────────────────────────────┐   ┌──────────────┐    ┌─────────┐
│ brake_ctl ──read()──► interlink_proxy ──read()──► │   │              │    │         │
│  10 ms loop          /dev/sensor       sensor_srv │   │  collector   │    │   web   │
│  prio 20             │  ▲              /dev/      │   │  (Node/TS)   │    │ (React) │
│                      │  │              sensor_real│   │              │    │         │
│              ring buffer  fault table             │   │              │    │         │
│                      │  ▲                         │   │              │    │         │
│                      ▼  │                         │   │              │    │         │
│                  net thread (prio 8) ◄────TCP 9000 (NDJSON out,──────►│◄──WebSocket─►│
│                                           text commands in)           │   + HTTP     │
│ interlink_sup ── spawns and restarts sensor_srv   │   │              │    │         │
└───────────────────────────────────────────────────┘   └──────────────┘    └─────────┘
```

Data flows left to right as events; control flows right to left as commands. The proxy is the only component that talks to both worlds.

## 3. Target components (C, `qcc`)

### 3.1 Shared wire format: `target/common/sensor_proto.h`

One fixed-size little-endian struct per read. Binary rather than text, because that is what real drivers return and it makes "decoded fields" and "corrupt a field" real features.

| Offset | Type | Field | Meaning |
|---|---|---|---|
| 0 | `uint32_t` | `magic` | `0x534E5352` ("SNSR") |
| 4 | `uint32_t` | `seq` | Increments per reading |
| 8 | `uint64_t` | `ts_ns` | `CLOCK_MONOTONIC` when sampled |
| 16 | `int32_t` | `speed_mmps` | Wheel speed, mm/s. Valid range 0 to 70 000 |
| 20 | `uint32_t` | `status` | Bit 0 = sensor OK |

24 bytes. The proxy never interprets these fields; only `sensor_srv`, `brake_ctl` and the host-side schema know the layout.

Consequence: `cat /dev/sensor_real` prints binary and never ends, because the device is a stream. Use `brake_ctl -n 1 -v` as the one-shot reader for the Week 1 check.

### 3.2 `sensor_srv`

Single-threaded resource manager at `/dev/sensor_real`, built from QNX's skeleton. Overrides `io_read` only: fills a `sensor_reading_t` with a simulated speed (slow sine around 20 m/s) and replies. Short reads (`nbytes < 24`) get `EINVAL`.

### 3.3 `interlink_proxy`

```
interlink_proxy -m /dev/sensor -u /dev/sensor_real -p 9000
```

**Threads**

| Thread | Priority | Job |
|---|---|---|
| Dispatch (main) | Inherits the client's, via QNX message-passing priority inheritance | Runs `io_read`: forward, time, apply faults, reply, push one event |
| Net | 8, below everything on the request path | Accepts one collector, drains the event ring to the socket, parses command lines into the fault table |

The two share exactly two things, each behind one mutex: the event ring and the fault table. The dispatch thread never touches the socket. If the ring is full the event is dropped and a `lost` counter is carried in the next event, so the UI can say so instead of silently lying.

**`io_read` path**

1. `t0` = now. Snapshot the fault table.
2. `t1` = now; `read(up_fd, buf, n)`; `t2` = now. On `EBADF`/`ESRCH` the upstream is gone: reply `EIO`, mark upstream down, emit a `srv` event, and let the net thread reopen with retry.
3. Apply faults in order: corrupt (overwrite bytes at an offset), delay (`nanosleep`), drop.
4. `t3` = now; `MsgReply` unless dropped.
5. Push an event with `up_us = t2 − t1` (the driver's real service time) and `lat_us = t3 − t0` (what the client saw). Keeping both lets the UI separate real latency from injected latency.

**Drop** means the proxy returns `_RESMGR_NOREPLY` and parks the `rcvid`. The client stays REPLY-blocked, which is exactly the hang a lost reply causes on QNX. Parked `rcvid`s are released by the `io_unblock` handler (client timed out or was signalled, reply `EINTR`) or by the `clear` command (reply `EIO`).

**Kill** uses `ConnectServerInfo()` on `up_fd` to find the upstream's pid, then `kill(pid, SIGKILL)`. No pid files, no configuration.

**Fault table** is one slot per kind (delay, drop, corrupt), each with a remaining-count (0 = until cleared). Rules, probabilities and matching are deliberately left out of v1.

### 3.4 `brake_ctl`

10 ms periodic loop using `clock_nanosleep(TIMER_ABSTIME)` so error does not accumulate. Each cycle: read the sensor, compute a brake command, log cycle time and late/on-time.

It ships deliberately naive, and two flags are the "fix" shown at the end of the demo:

| Flag | Fix | QNX mechanism |
|---|---|---|
| `-t <ms>` | Bounded wait on the read | `TimerTimeout(_NTO_TIMEOUT_SEND \| _NTO_TIMEOUT_REPLY)` |
| `-c` | Validate magic, range and rate of change before using a reading | — |

Other flags: `-d <path>` device, `-n <count>` cycles, `-v` print every reading.

### 3.5 `interlink_sup`

Supervisor: `posix_spawn` the server and proxy, `waitpid`, restart with a 100 ms backoff. This is the default recovery mechanism (see D4). Verified: `kill` produces a `srv down`, ~150 ms of `err` events, then `srv up` and clean readings.

## 4. Wire protocol (target ↔ collector)

The proxy listens; the collector dials and reconnects. That way the target needs no knowledge of the host's address and survives collector restarts.

**Events, target → host: one JSON object per line.** Emitted with `snprintf`, no JSON library.

```json
{"t":"hello","v":1,"mount":"/dev/sensor","upstream":"/dev/sensor_real"}
{"t":"msg","id":4211,"ts_ns":98123456789,"pid":65551,"n":24,"up_us":38,"lat_us":15071,"gap_us":10004,"st":"ok","fault":"delay","lost":0,"data":"52534e53..."}
{"t":"srv","state":"down"}
{"t":"ack","cmd":"delay 15","ok":true}
```

`st` is `ok`, `dropped`, `err`. `gap_us` is the time since the same client's previous request. `data` is the reply payload in hex, after faults.

**Commands, host → target: one plain-text line each.** Parsed with `sscanf`. Plain text keeps the C trivial and means you can drive the proxy by hand with `nc <target> 9000`, which is also a good codelab step.

```
delay <ms> [count]
drop [count]
corrupt <offset> <hexbytes> [count]
clear
kill
```

## 5. Host components (TypeScript)

### 5.1 `collector`

- TCP client to the proxy with reconnect and line framing.
- Decodes `data` against a schema file (`schemas/sensor.json`: field name, offset, type, valid range). The schema is what lets the UI say "corrupt `speed_mmps`" while the proxy only ever sees "offset 16, 4 bytes". It is also the whole basis of the contracts stretch feature.
- Classifies each message as a deadline hit or miss: miss if `lat_us > budget_us` or `gap_us > period_us + slack_us`. Thresholds live here, not in C, so they can be tuned without redeploying.
- Keeps the last 10 000 events in memory, appends everything to a JSONL session file (which is the recording half of replay, for free), and pushes batches to browsers over WebSocket every 50 ms.
- Serves the built web UI over HTTP on the same port, so the whole host side is one process and one URL.

### 5.2 `web`

Vite + React, four panels:

- **Messages**: virtualised table of the latest requests; selecting a row shows decoded fields and raw hex.
- **Latency**: `up_us` and `lat_us` over time.
- **Timeline**: one cell per cycle on a canvas, green for hit and red for miss, grey gap when the client is stalled.
- **Chaos**: delay / drop / corrupt / kill / clear controls, plus connection and server up/down state.

WebSocket messages: server sends `{type:"batch",events:[…]}` and `{type:"status",…}`; browser sends `{type:"cmd",line:"delay 15"}`.

## 6. Decisions and why

| # | Decision | Reason |
|---|---|---|
| D1 | Deadlines are judged from what the proxy observes (`lat_us`, `gap_us`), not reported by the client | A gateway that needs the client instrumented is not a gateway. `brake_ctl` still logs its own view to the console as ground truth |
| D2 | Binary payload, schema on the host | Proxy stays payload-agnostic and reusable for any `read()`-based driver |
| D3 | JSON out, plain text in | Easy to emit from C, easy to parse in C, debuggable with `nc` |
| D4 | Use the small supervisor (3.5) by default; HAM stays installed as an optional upgrade | The supervisor is self-contained, needs no image-specific HAM job configuration, and was verified working on 17 Nov. HAM is still installed in the image (`vm/local/snippets/system_files.custom`) and counts toward "Best use of QNX tech" if configured later |
| D5 | Proxy is the TCP server | Target needs no host address; collector owns reconnect |
| D6 | Thresholds in the collector | Tunable live; see risk R1 |

## 7. Where QNX-specific technology is used

For the README and the "Best use of QNX tech" judging:

- Resource manager framework (`resmgr_attach`, `iofunc_*`, `dispatch_*`) in both `sensor_srv` and the proxy.
- Pathname-space interposition: the proxy is a driver that fronts another driver.
- `_RESMGR_NOREPLY` and `io_unblock` to model a lost reply as a genuinely REPLY-blocked client.
- `TimerTimeout()` kernel timeouts as the client-side fix.
- `ConnectServerInfo()` to discover the upstream pid from a file descriptor.
- Priority inheritance across message passing, and a low-priority telemetry thread so observation does not perturb the control loop.
- `posix_spawn`/`waitpid` supervisor restart, with HAM available in the image as an upgrade path.

## 8. Risks found while surveying this VM

| # | Finding | Impact | Action |
|---|---|---|---|
| R1 | Resolved 13 Nov: KVM is now available (`/dev/kvm` present, `vmx` exposed, QEMU starts with `-accel kvm`). Timing is still nested virtualization, not bare metal | A 10 ms loop may still show some jitter on a clean run | Make sure the target is launched with KVM enabled. Measure baseline jitter with `brake_ctl` in Week 1. If it is noisy, widen `slack_us` or move to a 20 ms period |
| R2 | The VM now has 5 GB RAM and 4 cores (was 3 GB and 2) | Workable, but QEMU, VS Code, Node and a browser together will be tight | Open the UI from the Mac's browser at the VM's address rather than a browser inside the VM |
| R3 | Resolved 13 Nov: HAM was missing from the SDP; now installed and in the image | Anyone rebuilding from the repo needs the HAM package too | Documented in `vm/README.md` |
| R4 | Resolved 17 Nov: Node v26.13.1 and npm 11 are installed via nvm | Was blocking the host stack | No action; `host/` builds and runs |
| R5 | Resolved 13 Nov: there was no target image on this VM, so one is now built with `mkqnximage` in `vm/` and boots under KVM | The plan named the Quick Start Target Image; this is a plain SDP image instead, which is smaller and reproducible from the repo | Start it with `vm/run.sh -h`, reach it with `ssh -p 2222 root@localhost`. See `vm/README.md` |

## 9. Build and deploy

- `make` in `target/` builds `sensor_srv`, `brake_ctl`, `interlink_proxy`, `interlink_sup` and the optional `ham_jobs`/`ham_unreg` HAM tools for `x86_64` with `qcc -Vgcc_ntox86_64` into `target/build/`.
- `make deploy` copies them to `/data/interlink` on the target with `scp` (defaults to `root@localhost`, port 2222). If a binary is running, remove it on the target first (`rm -f /data/interlink/<bin>`).
- `cd host && npm install && npm run build && npm start` builds/runs the collector and UI (HTTP+WS on port 3000).
- The proxy and `sensor_srv` must run as root, since registering a pathname needs the `PROCMGR_AID_PATHSPACE` ability.
- Full quickstart: `README.md` at the repo root.

## 10. Milestone map

| Milestone | Proves | Files | Status (17 Nov) |
|---|---|---|---|
| Week 1 | Two processes talk; baseline jitter known | `sensor_srv`, `brake_ctl`, `common/` | Done; baseline ~70–400 µs per read under KVM |
| Gate 1 | One read passes through the proxy | `interlink_proxy` forward path only, no threads | Done |
| Week 2 | Events reach a browser | Ring, net thread, `collector`, bare page | Done |
| Week 3 | Faults and recovery | Fault table, `io_unblock`, `interlink_sup`, React UI | Done; verified delay/drop/corrupt/kill/clear |
| Week 4 | Stretch and docs | Schema ranges as contracts, JSONL replay, codelab | Done: replay UI, contracts panel, session JSONL, codelab and demo runbook |
