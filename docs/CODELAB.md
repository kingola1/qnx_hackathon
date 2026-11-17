# Interlink codelab

A hands-on walkthrough of the QNX 8.0 demo. Target audience: someone comfortable
with C and the command line, new to QNX resource managers. Budget about 2 hours.

The repository already contains the finished implementation. Each lab explains
what the code does and how to demonstrate it; the original scaffold had `TODO`
markers in `sensor_srv.c` and `brake_ctl.c` if you want to recreate those steps
from scratch.

## Lab 0 — Setup

Prerequisites on the host: QNX SDP 8.0 at `~/qnx806`, Node.js, npm, `ssh`, and
KVM (`/dev/kvm`) for the QEMU target.

```sh
# 1. Boot the target (forwarded ports: 2222=ssh, 9000=proxy)
cd vm && ./run.sh -h

# 2. Build and deploy the QNX binaries
source ~/qnx806/qnxsdp-env.sh
cd ../target
make
make deploy

# 3. Start the supervised demo (server + proxy) and the client loop
ssh -p 2222 root@localhost \
  '/data/interlink/interlink_sup -m /dev/sensor -u /dev/sensor_real -p 9000 >/data/interlink/sup.log 2>&1 &'
ssh -p 2222 root@localhost \
  '/data/interlink/brake_ctl -d /dev/sensor -v -t 60 -c >/data/interlink/brake.log 2>&1 &'

# 4. Start the collector/UI
cd ../host
npm install
npm run build
npm start
```

Open <http://localhost:3000>. Confirm the Messages panel fills and the Timeline
is green. If it does not, check `host` terminal output and
`vm/output/qemu.out`.

## Lab 1 — The sensor resource manager

`target/sensor_srv/sensor_srv.c` is a single-threaded QNX resource manager at
`/dev/sensor_real`. Read `main()` first:

1. `dispatch_create()` — creates a channel for client messages.
2. `iofunc_func_init()` — installs the default POSIX handlers.
3. `io_funcs.read = io_read` — overrides only `read()`.
4. `resmgr_attach(..., "/dev/sensor_real", ...)` — claims the pathname.
5. `dispatch_block()` / `dispatch_handler()` — the receive loop.

`io_read()` does four things:

- verifies the client opened for reading (`iofunc_read_verify`);
- rejects reads smaller than the 24-byte reading;
- fills `sensor_reading_t` with a timestamp, sequence number and a simulated
  sine-wave speed around 20 m/s;
- replies with `_IO_SET_READ_NBYTES()` + `SETIOV()` + `_RESMGR_NPARTS(1)`.

Try it directly (bypassing the proxy):

```sh
ssh -p 2222 root@localhost '/data/interlink/brake_ctl -n 3 -v -d /dev/sensor_real'
```

`cat /dev/sensor_real` never ends: it is a stream device, and every read
returns a fresh 24-byte binary record.

## Lab 2 — The wire format

`target/common/sensor_proto.h` defines the payload; `host/schemas/sensor.json`
is the host-side copy. They must stay in sync.

| offset | type | field | meaning |
|---|---|---|---|
| 0 | uint32 LE | `magic` | `0x534E5352` ("SNSR") |
| 4 | uint32 LE | `seq` | increments per reading |
| 8 | uint64 LE | `ts_ns` | monotonic timestamp |
| 16 | int32 LE | `speed_mmps` | wheel speed, 0–70 000 |
| 20 | uint32 LE | `status` | bit 0 = sensor OK |

Decode one event from the live stream yourself:

```sh
python3 - <<'PY'
import socket, json, struct
s = socket.create_connection(('127.0.0.1', 9000), timeout=2)
f = s.makefile('rb')
for line in f:
    e = json.loads(line)
    if e.get('t') == 'msg' and e.get('data'):
        b = bytes.fromhex(e['data'])
        print(struct.unpack('<IIQII', b))
        break
PY
```

Compare the decoded `seq`/`speed_mmps` with the `brake_ctl -v` output on the
target.

## Lab 3 — The proxy forward path

`target/interlink_proxy/interlink_proxy.c` mounts a second pathname,
`/dev/sensor`, and forwards each read to `/dev/sensor_real`. It never includes
`sensor_proto.h`: the payload is opaque bytes to it.

In `io_read()` follow the timestamps:

- `t0` at entry;
- `t1` just before `read(up_fd, ...)`;
- `t2` just after;
- `t3` after faults.

The event carries `up_us = t2 - t1` (real driver time) and
`lat_us = t3 - t0` (what the client waited). This split is the key idea: it
lets the UI tell injected latency from real driver latency.

Verify the forward path with no collector connected:

```sh
ssh -p 2222 root@localhost '/data/interlink/brake_ctl -n 5 -v -d /dev/sensor'
```

## Lab 4 — Telemetry without perturbing the control loop

The proxy has exactly two threads:

- the **dispatch thread** (main) runs `io_read()` and never touches the socket;
- the **net thread** (created with `pthread_create`) listens on TCP 9000,
  drains the event ring, and parses command lines.

They share only a ring buffer and a fault table, each behind a mutex. If the
ring fills, events are dropped and a `lost` counter rides in the next event.

Watch the raw protocol by hand:

```sh
nc localhost 9000
# you should see hello, then one JSON msg line per read
```

Each line is one JSON object. `st` is `ok`, `dropped` or `err`; `fault` names
the injected fault or is `null`.

## Lab 5 — Chaos

Send commands from the Chaos panel in the UI or by hand with `nc localhost 9000`.

| command | observe in the UI | observe on the target |
|---|---|---|
| `delay 15 3` | three `msg` events with `fault:"delay"`, `lat_us` ≈ 15 000 µs, `up_us` small | `brake_ctl -v` shows ~15 ms cycles, red/missed timeline cells |
| `drop 2` | two `st:"dropped"` rows | client with `-t 60` unblocks with `read: Interrupted function call` (EINTR) after 60 ms |
| `corrupt 16 deadbeef 2` | `data` contains `deadbeef` at byte 16; decoded `speed_mmps` / Contracts panel flags violations | naive client uses the corrupted speed and computes a wrong brake command |
| `kill` | `srv down`, a short burst of `err` events, then `srv up` | `interlink_sup` logs `sensor_srv exited (signal 9), restarting` |
| `clear` | faults stop; parked clients are released | readings return to normal |

`drop` is implemented with `_RESMGR_NOREPLY`: the proxy deliberately does not
reply, so the client remains REPLY-blocked — a genuine QNX lost-reply hang. The
`io_unblock` handler replies `EINTR` when the client times out, and `clear`
replies `EIO` to any parked clients.

`kill` finds the upstream pid with `ConnectServerInfo(0, up_fd, &info)` — no
pid files, no configuration.

## Lab 6 — Hardening the client

`brake_ctl` ships with two fixes:

- `-t <ms>` arms `TimerTimeout(CLOCK_MONOTONIC,
  _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, ...)` around the read, bounding a
  lost reply.
- `-c` validates `magic`, `speed_mmps` range, the `status` OK bit and the
  rate of change between readings.

Compare:

```sh
# naive: trusts the corrupted reading, waits forever on a drop
/data/interlink/brake_ctl -n 30 -v -d /dev/sensor

# hardened: rejects bad readings, times out
/data/interlink/brake_ctl -n 30 -v -t 60 -c -d /dev/sensor
```

Inject `corrupt 16 deadbeef 5` and `drop 2` while each runs. The hardened run
reports `read errors` and `invalid readings` in its summary instead of using
bad data.

## Lab 7 — Recovery

Two mechanisms are provided:

1. **Supervisor (default)** — `interlink_sup` uses `posix_spawn` + `waitpid`
   and restarts either child after 100 ms. Verified: `kill` → ~150 ms of errors
   → clean readings.
2. **HAM (optional)** — HAM is installed in the image. See `docs/HAM.md` for
   job configuration if you want to use QNX's built-in high-availability
   manager instead.

Watch the recovery live:

```sh
ssh -p 2222 root@localhost 'tail -f /data/interlink/sup.log'
```

## Lab 8 — Inspect, replay and contracts in the UI

- **Messages** — click a row to see decoded fields and raw hex.
- **Latency** — `up_us` and `lat_us` over time; the budget line is 15 ms by
  default (`BUDGET_US`).
- **Timeline** — one cell per cycle: green hit, red latency miss, grey stalled
  (gap miss).
- **Chaos** — all five commands plus connection/server state.
- **Replay** (stretch) — choose a recorded `host/sessions/*.jsonl` session and
  scrub through it; the same panels render recorded events.
- **Contracts** (stretch) — `host/schemas/sensor.json` rendered as field ranges
  with live pass/fail counts.

Session files are the recording half of replay: the collector appends every
event as one JSON object per line.

## QNX concepts cheat sheet

| concept | where it appears |
|---|---|
| `resmgr_attach`, `iofunc_*`, `dispatch_*` | `sensor_srv`, `interlink_proxy` |
| pathname-space interposition | proxy mounts `/dev/sensor` in front of `/dev/sensor_real` |
| `_RESMGR_NOREPLY`, `io_unblock` | lost-reply fault |
| `TimerTimeout` | `brake_ctl -t` |
| `ConnectServerInfo` | `kill` command |
| priority inheritance | client's priority propagates through message passing |
| low-priority telemetry thread | net thread keeps observation off the request path |
| `posix_spawn`/`waitpid` | `interlink_sup` |

## Troubleshooting

- **`resmgr_attach (are you root?)`** — run the binaries as root on the target.
- **`open /dev/sensor_real: No such file or directory`** — `sensor_srv` is not
  running; start `interlink_sup` again.
- **`scp: dest open ... Failure`** — the binary is running; `rm` it on the
  target, then `make deploy`.
- **No events in the UI** — check that port 9000 is forwarded (`vm/run.sh`),
  the collector terminal shows `proxy connected`, and `brake_ctl` is running.
- **Jittery 10 ms loop** — nested KVM adds jitter; widen `SLACK_US` or use
  `-p 20` for a 20 ms period.

## Cleanup

```sh
ssh -p 2222 root@localhost 'slay brake_ctl; slay interlink_sup; slay interlink_proxy; slay sensor_srv'
# host: Ctrl-C the npm start process
# target VM: cd vm && ./run.sh stop
```
