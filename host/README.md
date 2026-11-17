# Interlink host

The host side of Interlink: a TypeScript collector that receives proxy events over TCP,
forwards them to browsers over WebSocket, and serves the React UI on the same HTTP port.

## Run

```bash
cd host
npm install
npm run build
npm start
```

Open <http://localhost:3000>. The collector **dials** the proxy at `127.0.0.1:9000` and
reconnects automatically every ~1 s, so start the target proxy first:

```sh
# on the QNX target
interlink_proxy -m /dev/sensor -u /dev/sensor_real -p 9000
```

Port **3000** is the host HTTP/WebSocket UI. Port **9000** is the proxy's TCP control port
that the collector dials (it is not served by this project).

`npm run build` compiles the collector with `tsc` into `dist-collector/` and builds the web
UI with Vite into `web/dist/`. The collector serves `web/dist/` with an SPA fallback and
hosts the WebSocket at `/ws` on the same port.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PROXY_HOST` | `127.0.0.1` | TCP host of the QNX proxy |
| `PROXY_PORT` | `9000` | TCP port of the QNX proxy |
| `PORT` | `3000` | HTTP + WebSocket port for the UI |
| `BUDGET_US` | `15000` | Deadline miss threshold for `lat_us` |
| `PERIOD_US` | `10000` | Expected client cycle period, µs |
| `SLACK_US` | `2000` | Allowed jitter added to `PERIOD_US` |

A message is a **miss** when `lat_us > BUDGET_US` or `gap_us > PERIOD_US + SLACK_US`.
A gap miss is shown as *stalled* (grey) in the timeline; a latency miss is red.
Thresholds are sent to the UI in the status message.

Example:

```bash
PORT=8080 PROXY_HOST=192.168.1.50 BUDGET_US=12000 npm start
```

## Controls

From the Chaos panel (or with `nc <target> 9000` by hand):

```
delay <ms> [count]
drop [count]
corrupt <offset> <hexbytes> [count]
clear
kill
```

## Session recordings

Every incoming event, including schema validation errors and hit/miss classification, is
appended as one JSON object per line to `host/sessions/<timestamp>.jsonl`. The directory is
created automatically at startup; these files are the replay recordings. The last 10,000
events stay in memory; new browsers receive the last 500 as a snapshot, then 50 ms batches.

`schemas/sensor.json` is the single source of truth for the 24-byte little-endian payload
(magic, seq, ts_ns, speed_mmps, status and their valid ranges).

## HTTP API

All endpoints are served by the collector on the same port as the UI. Static files and the SPA
fallback continue to work for every other path.

| Endpoint | Response |
|---|---|
| `GET /api/schema` | The parsed `schemas/sensor.json` object (field name, offset, type, ranges/bits). |
| `GET /api/sessions` | JSON array, newest first: `{name, size, bytes, modified, eventCount}`. `size` and `eventCount` are the number of recorded events; `bytes` is the file size; `modified` is an ISO timestamp. |
| `GET /api/sessions/<name>` | `{name, events, total, truncated}`. Only bare `*.jsonl` basenames are accepted (path separators and `..` are rejected). `events` holds the **last 10,000** records; `truncated` is true when the file had more. |

WebSocket remains unchanged for clients: `{type:"snapshot",events}`, `{type:"batch",events}`,
`{type:"status",…}` and browser commands `{type:"cmd",line}`. Commands are rejected by the UI
during replay, and the collector still sends them to the proxy only if a browser sends them
directly over WS.

## Replay

The **Replay** panel lists recorded sessions from `/api/sessions`. *Load* fetches one session and
immediately plays it; *Play/Pause*, *Stop · Return to live*, a 1x/2x/5x/10x speed selector and a
position scrubber control playback. Playback advances virtual time in 50 ms ticks scaled by the
selected speed, so the gaps between stored `receivedAt` timestamps are preserved proportionally.
Events due in a tick are delivered together to the same React event store as live batches, which
means Messages, Latency, Timeline and Contracts all show replayed data without separate code
paths. Scrubbing replaces the store with the events up to the playhead.

**Live-event policy:** while a session is loaded, incoming live batches and snapshots are
**ignored** (not buffered). The TCP connection is left untouched: no reconnect, no commands, no
effect on the target. Returning to live clears the replayed rows and resumes showing live batches.
The header badge reads **LIVE** or **REPLAY** so the current source is unambiguous.

## Contracts

The **Contracts** panel fetches `/api/schema` and shows every schema field with its offset, type,
valid range (min/max, expected magic, or required bits), the latest decoded value, the number of
checks and violations, and a green/red status. Checks and violations are aggregated from the
current event window (live or replayed) using the same per-field validation that produces
`decoded.fields[].valid`. Overall *contract health* is `(checks − violations) / checks`.

For each message event the collector now also attaches `fieldErrors: string[]` — the schema field
names that failed validation (for example `["magic", "speed_mmps"]`) — next to the existing
human-readable `validationErrors`. Both are written into the session JSONL and sent to browsers.

There is no authentication on the control port: this is a lab tool for a private network.
