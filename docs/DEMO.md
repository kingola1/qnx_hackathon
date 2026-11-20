# Interlink demo runbook

A 5-minute presentation script. Everything below assumes the quickstart in
`README.md` has already been completed and the UI is open at
<http://localhost:3000>.

## Before you start

- [ ] QEMU running (`./vm/run.sh -h`), SSH on 2222 works.
- [ ] Supervisor log clean: `tail /data/interlink/sup.log` on the target.
- [ ] `brake_ctl -d /dev/sensor -v -t 60 -c` running on the target.
- [ ] Collector terminal shows `[proxy] connected`.
- [ ] UI shows a full green Timeline and `LIVE` badge.

## 0:00–0:45 — The problem

Talking point: a control loop at 10 ms cannot tolerate a lost reply or a
corrupted reading. We want to observe the driver without instrumenting it, and
break things on purpose to prove the client needs hardening.

Show the architecture on the README diagram: `brake_ctl` → `interlink_proxy`
at `/dev/sensor` → `sensor_srv` at `/dev/sensor_real`; net thread → collector →
browser.

## 0:45–1:30 — Baseline

Point at the UI:

- Messages: `st:"ok"`, `fault:null`, `up_us` ≈ 10–300 µs, `lat_us` ≈ `up_us`.
- Latency: two lines almost on top of each other; budget line at 15 ms.
- Timeline: all green, gaps around 10 ms.

On the target, show `tail /data/interlink/brake.log`: 0 misses, 0 errors.

## 1:30–2:15 — Latency injection

In Chaos, run `delay 15 3` (or `nc localhost 9000`).

Say: "The proxy sleeps after the real driver has already replied, so `up_us`
stays small while `lat_us` jumps to ~15 ms." Point at three red cells and three
`fault:"delay"` rows. Then `clear`.

## 2:15–3:00 — Lost reply

Run `drop 2`.

Say: "This is the interesting QNX part. `_RESMGR_NOREPLY` leaves the client
REPLY-blocked — a real hang, not a simulated error." Show the `dropped` rows.
On the target, show `read: Interrupted function call` from `brake_ctl -t 60`
after 60 ms: the kernel unblock pulse reaches `io_unblock`, which replies
`EINTR`. Without `-t`, the client would stay stuck until `clear` releases the
parked rcvid with `EIO`.

## 3:00–3:40 — Corruption and contracts

Run `corrupt 16 deadbeef 2`.

Point at the raw hex in a selected Messages row: bytes 16–19 are `deadbeef`.
The decoded `speed_mmps` is now a huge bogus value; the Contracts panel turns
red for that field. On the target, the hardened client reports `invalid
readings` in its summary instead of applying a wild brake command. Then
`clear`.

## 3:40–4:20 — Kill and recovery

Run `kill`.

Narrate the sequence as it happens: `srv down` event → short burst of `err`
messages → supervisor restarts `sensor_srv` → `srv up` → green cells resume.
Show `tail /data/interlink/sup.log` with
`sensor_srv exited (signal 9), restarting`. Mention HAM as the QNX-native
alternative (see `docs/HAM.md`).

## 4:20–5:00 — Wrap-up

If stretch features are present: load a recorded session in Replay and show
that the same panels render stored events; point at Contracts as the schema
ranges made visible.

Closing lines:

- The proxy is payload-agnostic: the 24-byte schema lives only in the host.
- The dispatch thread never touches the network; a low-priority thread does.
- Deadlines are judged from what the proxy observes, not from client reports.
- QNX tech used: resource managers, pathname interposition, `_RESMGR_NOREPLY`,
  `io_unblock`, `TimerTimeout`, `ConnectServerInfo`, priority inheritance,
  `posix_spawn`/`waitpid` (and optionally HAM).

## Fallbacks

| if this fails | do this |
|---|---|
| UI empty | check collector terminal, then `nc localhost 9000` for raw events |
| no `srv up` after kill | `ssh -p 2222 root@localhost 'tail /data/interlink/sup.log'`; restart `interlink_sup` |
| port 9000 busy | `./vm/run.sh stop`, then start again |
| deploy fails with `Failure` | `rm -f /data/interlink/<bin>` on target, then `make deploy` |
| demo looks too jittery | increase `SLACK_US` to 3000 or run the client with `-p 20` |

## Screenshots to capture

Save to `docs/screenshots/`:

1. `ui-live.png` — full UI with a green timeline and populated panels.
2. `ui-delay.png` — Chaos panel mid-`delay` with red latency cells.
3. `ui-corrupt.png` — Messages row selected showing `deadbeef` in raw hex and
   decoded fields.
4. `ui-recovery.png` — UI showing a kill/restart cycle (the supervisor/HAM log
   can also be captured from the target terminal).
