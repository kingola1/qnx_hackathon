# Interlink

A QNX 8.0 demo that puts a transparent `read()` proxy between a 10 ms control
loop and a sensor resource manager, records every request, injects faults, and
shows the result live in a browser.

**Status (23 Nov 2026):** all features are implemented and verified end-to-end,
including the replay UI, contracts UI and codelab. An end-to-end tutorial PDF is
available at `docs/INTERLINK_TUTORIAL.pdf`.
**Submission:** Tue 15 Dec 2026, 14:00 Eastern (20:00 CET).

## Architecture

```
QNX 8.0 target (QEMU)                         host (this machine)        browser
┌──────────────────────────────────────────┐  ┌──────────────┐          ┌────────┐
│ brake_ctl ─read()→ interlink_proxy ─→ sensor_srv│  │ collector    │  WS │ React  │
│   10 ms        /dev/sensor   /dev/sensor_real   │  │ TCP + HTTP   │◄───►│ UI     │
│                    ▲ ring + fault table         │  └──────────────┘      └────────┘
│              net thread ──TCP 9000──────────────┼──────────┘
│ interlink_sup ── restarts server/proxy           │
└──────────────────────────────────────────┘
```

See `docs/DESIGN.md` for the full design, wire format and decisions.

## Quickstart

### 1. Boot the QNX target

```sh
cd vm
./run.sh -h                       # headless; console in output/qemu.out
ssh -p 2222 root@localhost        # key-based login
```

`run.sh` forwards host port **2222** → target SSH and host port **9000** →
proxy. It uses KVM when available.

### 2. Build and deploy the target binaries

```sh
source ~/qnx806/qnxsdp-env.sh
cd target
make
make deploy                       # scp to /data/interlink on the target
```

If a binary is already running on the target, remove it before redeploying:

```sh
ssh -p 2222 root@localhost rm -f /data/interlink/interlink_proxy
```

### 3. Start the supervised demo on the target

```sh
ssh -p 2222 root@localhost \
  '/data/interlink/interlink_sup -m /dev/sensor -u /dev/sensor_real -p 9000 >/data/interlink/sup.log 2>&1 &'
ssh -p 2222 root@localhost \
  '/data/interlink/brake_ctl -d /dev/sensor -v -t 60 -c >/data/interlink/brake.log 2>&1 &'
```

`interlink_sup` starts both `sensor_srv` and `interlink_proxy` and restarts
either one 100 ms after it dies.

As an alternative, QNX HAM can manage the same two jobs. HAM has no text config
file in 8.0; registration is done by a small `libham` program. See
`docs/HAM.md`, and do not run HAM and `interlink_sup` at the same time.

### 4. Start the collector and UI

```sh
cd host
npm install
npm run build
npm start
```

Open **http://localhost:3000**. The collector dials the proxy at
`127.0.0.1:9000`, keeps a 10 000-event buffer, records every event to
`host/sessions/*.jsonl`, and serves the React UI + WebSocket on port 3000.

## Demo script

| Step | Chaos command | What the UI shows |
|---|---|---|
| Baseline | — | green timeline cells, `up_us` ≈ 10–300 µs, `lat_us` ≈ `up_us` |
| Inject latency | `delay 15 3` | three red latency misses, `lat_us` ≈ 15 000 µs while `up_us` stays small |
| Lost reply | `drop 2` | two `dropped` rows; client with `-t 60` unblocks with `EINTR`; grey/red cells |
| Corrupt field | `corrupt 16 deadbeef 2` | decoded `speed_mmps` becomes garbage and validation errors appear |
| Kill server | `kill` | `srv down`, a burst of `err` events, then `srv up` and clean readings (~150 ms) |
| Reset | `clear` | faults cleared and any parked clients released |

Commands can also be sent by hand: `nc localhost 9000` then type
`delay 15`, `drop`, `corrupt 16 deadbeef`, `kill`, `clear`.

## Verification done so far

- `make` builds all four target binaries cleanly with `qcc -Wall -Wextra`.
- `npm run build` passes `tsc` for the collector and Vite for the UI.
- Live run: 602/602 events `st:"ok"`, zero validation errors, WebSocket command
  `delay 10 2` acked by the proxy.
- Fault commands verified against the real target; `kill` produced
  `srv down` → 15 `err` events → `srv up` → 724 clean readings via supervisor.
- Baseline jitter under nested KVM: typical read 70–400 µs, well inside the
  15 ms budget.

## Repository layout

```
docs/DESIGN.md       design, decisions, risks, milestone map
target/              QNX C sources + Makefile
  common/            shared 24-byte sensor wire format and time helpers
  sensor_srv/        resource manager at /dev/sensor_real
  brake_ctl/         10 ms client, with -t timeouts and -c validation
  interlink_proxy/   proxy, ring, net thread, fault table, io_unblock
  interlink_sup/     spawn/waitpid restart supervisor
  ham_jobs/          libham registrar (optional HAM-based recovery)
  ham_unreg/         rollback: detach HAM entities
host/                TypeScript collector + React/Vite UI
vm/                  mkqnximage sources and run.sh for the QEMU target
```

## Further reading

- `docs/DESIGN.md` — architecture, decisions, risks, milestone map.
- `docs/CODELAB.md` — hands-on walkthrough of all eight labs.
- `docs/DEMO.md` — 5-minute presentation runbook and fallbacks.
- `docs/HAM.md` — optional HAM-based recovery (API-driven in QNX 8.0).
- `docs/INTERLINK_TUTORIAL.pdf` — end-to-end tutorial: fresh boot to closing lines.
- `host/README.md` — collector APIs, environment variables, session files.

All originally planned work is complete, including the demo screenshots in
`docs/screenshots/`. Optional future polish: HAM auto-start at boot and a more
elaborate replay scrubber.
