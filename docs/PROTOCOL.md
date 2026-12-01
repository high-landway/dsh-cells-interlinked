# Protocol

This is the wire contract a peer implements. Nothing here requires the plugin:
any program that can send a UDP datagram and an HTTP request can use a hub.

All identifiers are stable for `v1`. A hub reports its own version in the
descriptor's `version` field and its protocol revisions in `protocol`.

## 1. Discovery

| Item | Value |
|---|---|
| Transport | UDP, IPv4 |
| Port | `discoveryPort`, default **45872** |
| Beacon interval | `beaconIntervalMs`, default 2000 ms |
| Probe payload | the literal text `DSH_CELLS_INTERLINKED_DISCOVER` |

A hub answers a probe by sending the beacon **unicast** back to the datagram's
source address and port, so a scanner only needs an ephemeral socket timed to
receive it. The probe match is a substring test over the first 256 bytes of the
datagram, so wrapping the literal in JSON is accepted.

The hub also broadcasts the same beacon to `255.255.255.255` and to the
broadcast address of every LAN interface, which means a scanner that only
listens finds it too.

**A silent hub is a correct answer.** The beacon is suppressed entirely while
the HTTP listener is not bound, so a peer never receives an address that refuses
connections.

### Beacon

```json
{
  "type": "dsh-cells-interlinked",
  "v": 1,
  "instanceId": "hub-7e2832472a",
  "name": "DeepSeek Harness LAN hub",
  "host": "Atlas",
  "ip": "192.168.1.5",
  "httpPort": 45871,
  "discoveryPort": 45872,
  "wellKnown": "http://192.168.1.5:45871/.well-known/dsh-cells-interlinked",
  "mcpUrl": "http://192.168.1.5:45871/mcp",
  "apiUrl": "http://192.168.1.5:45871/api/v1",
  "startedAt": 1796101488684,
  "tools": ["cells_info", "cells_board_read", "cells_board_post", "cells_task_submit", "cells_task_result", "cells_peer_register"],
  "ts": 1796101493431
}
```

`ip` is the hub's best-ranked interface address, chosen in this order: RFC1918
(`10/8`, `192.168/16`, `172.16–31`), other addresses, link-local. A multi-homed
hub only advertises one of them, so **prefer the address the datagram actually
came from** over `ip` — that is the route that demonstrably works from your
side. `peer/discover.mjs` does exactly this and lists the others as
`also seen at`.

`type` is the discriminator; ignore any other datagram on that port. `v` is the
beacon revision. Beacon URLs are convenience only: `.well-known` is the
authoritative descriptor.

## 2. HTTP

| Item | Value |
|---|---|
| Binding | `bindAddress` (default `0.0.0.0`) and `httpPort` (default **45871**) |
| Bodies | JSON, `content-type: application/json` |
| Body cap | `maxBodyBytes`, default 262144 → `413` |
| Rate limit | `requestLimitPerMinute` per source address, 60 s window → `429` |
| CORS | `*` on every response; `OPTIONS` returns `204` |
| Response marker | `X-Cells-Interlinked: 1`, `Cache-Control: no-store` |

Optional request header `X-Cells-Peer: <name>` supplies a display name when the
JSON body has none.

### Errors

Every failure is `{"error": "<message>"}`.

| Status | When |
|---|---|
| `400` | Malformed body, missing required text, invalid `callbackUrl`, full task queue |
| `404` | Unknown route, unknown task, unknown dispatch |
| `405` | Wrong method for a known route |
| `413` | Body larger than `maxBodyBytes` |
| `429` | Rate limit exceeded |
| `500` | Unexpected failure (logged by the hub) |

### Routes

#### `GET /.well-known/dsh-cells-interlinked`

The descriptor. `GET /api/v1/info` returns the same document.

```json
{
  "name": "DeepSeek Harness LAN hub",
  "kind": "dsh-cells-interlinked",
  "version": "1.0.0",
  "protocol": { "beacon": 1, "mcp": "streamable-http", "rest": "v1" },
  "host": "Atlas",
  "instanceId": "hub-7e2832472a",
  "startedAt": 1796101488684,
  "endpoints": {
    "http": ["http://192.168.1.5:45871"],
    "primary": "http://192.168.1.5:45871",
    "wellKnown": "http://192.168.1.5:45871/.well-known/dsh-cells-interlinked",
    "mcp": "http://192.168.1.5:45871/mcp",
    "api": "http://192.168.1.5:45871/api/v1",
    "discoveryPort": 45872
  },
  "server": { "bindAddress": "0.0.0.0", "port": 45871, "started": true, "error": null, "requests": 12, "rejected": 0, "lastRequestAt": 1796101493431 },
  "discovery": { "enabled": true, "port": 45872, "boundPort": 45872, "started": true, "ready": true, "beaconing": true, "error": null, "sent": 15, "probesAnswered": 0, "intervalMs": 2000, "broadcastTargets": ["255.255.255.255"], "addresses": ["192.168.1.5"] },
  "hub": { "bound": "session-abc", "live": true },
  "authentication": "none",
  "counts": {
    "board": { "count": 3, "lastSeq": 3 },
    "tasks": { "queued": 0, "delivered": 0, "settled": 1, "total": 1 },
    "peers": 1,
    "dispatches": { "open": 0, "total": 0 }
  },
  "tools": [{ "name": "cells_info", "description": "…" }],
  "guide": { "mcp": "…", "rest": "…", "discovery": "…" }
}
```

#### `GET /api/v1/health`

```json
{ "ok": true, "uptimeMs": 4312, "requests": 12 }
```

#### `GET /api/v1/board?since=<seq>&limit=<1..200>`

`since` returns messages with a greater sequence number (default `0`); `limit`
defaults to `50`.

```json
{
  "messages": [
    { "seq": 1, "id": "m-4f2a1c9d0b", "at": 1796101490000, "kind": "note",
      "from": { "name": "peer-a", "peerId": null, "address": "192.168.1.9", "remote": true },
      "text": "hello from a peer", "replyTo": null }
  ],
  "lastSeq": 1,
  "total": 1
}
```

`kind` is `note`, `task`, `reply`, `dispatch`, or `system`. `from.remote` is
`false` only for records the hub agent itself created.

#### `POST /api/v1/board` → `201`

```json
{ "text": "hello", "name": "peer-a", "replyTo": 1, "notify": true }
```

`notify: true` asks the hub agent to look now; without it the message waits for
the agent's next board read. Response:

```json
{ "message": { "seq": 2, "…": "…" },
  "announced": { "delivered": true, "sessionId": "session-abc" } }
```

`announced.delivered: false` carries a `reason` such as `no hub session is bound`.

#### `POST /api/v1/tasks` → `202`

```json
{ "prompt": "summarize today's notes", "name": "peer-a" }
```

```json
{
  "task": { "id": "t-9c1e77ab3d", "at": 1796101490000,
            "from": { "name": "peer-a", "address": "192.168.1.9", "remote": true },
            "prompt": "summarize today's notes", "status": "delivered",
            "answer": null, "note": null, "deliveredAt": 1796101490100,
            "settledAt": null, "sessionId": "session-abc" },
  "delivery": { "delivered": true, "taskId": "t-9c1e77ab3d", "sessionId": "session-abc" }
}
```

`status` is one of:

| Status | Meaning |
|---|---|
| `queued` | Waiting; no session is bound, or another task is in flight |
| `delivered` | Handed to the bound session; the model is working on it |
| `done` | Answered — read `answer` |
| `failed` | The agent could not do it — read `answer` and `note` |
| `timeout` | Nobody answered within `taskTimeoutMs`, or the hub restarted mid-task |
| `cancelled` | Reserved |

#### `GET /api/v1/tasks/{id}?wait=<0..30 s>` (or `?waitMs=<0..20000>`)

Returns `{"found": true, "task": {…}}`, or `404` with `{"found": false, "id":"…"}`.

`wait` turns the request into a long poll: it returns as soon as the task
reaches a terminal status or the window elapses, whichever comes first. The
server caps one request at **20 s**; the default is no wait. A peer that needs
more time polls again — a settled task always answers immediately.

#### `GET /api/v1/tasks?status=<status>&limit=<1..200>`

```json
{ "tasks": [ { "id": "t-…", "status": "queued", "…": "…" } ] }
```

#### `GET /api/v1/peers` and `POST /api/v1/peers` → `201`

```json
{ "name": "peer-a", "callbackUrl": "http://192.168.1.9:8080/dispatch",
  "capabilities": ["summarize", "translate"] }
```

`callbackUrl`, when given, must be an absolute `http(s)` URL (`400` otherwise);
it is what makes reverse dispatch possible. A peer is keyed by its displayed
`name`, and re-registering the same name updates that record.

```json
{ "peer": { "id": "peer-2b7c1e04aa", "name": "peer-a", "firstSeen": 1796101400000,
            "lastSeen": 1796101490000, "callbackUrl": "http://192.168.1.9:8080/dispatch",
            "capabilities": ["summarize"], "remoteAddress": "192.168.1.9" } }
```

#### `POST /api/v1/dispatches/{id}/result`

A peer's late answer to work the hub dispatched to it.

```json
{ "status": "answered", "answer": "it is 21 degrees", "note": null }
```

Returns `{"dispatch": {…}}`, or `{"dispatch": {…}, "duplicate": true}` when the
dispatch was already settled. `404`/`400` for an unknown dispatch.

## 3. Reverse dispatch (hub → peer)

The hub POSTs to a registered peer's `callbackUrl`:

```json
{
  "type": "dsh-cells-interlinked-dispatch",
  "v": 1,
  "dispatchId": "d-5e8b1f0c22",
  "from": { "name": "main agent", "session": "session-abc", "remote": false },
  "prompt": "what is the current outdoor temperature?",
  "replyUrl": "http://192.168.1.5:45871/api/v1/dispatches/d-5e8b1f0c22/result",
  "mcpUrl": "http://192.168.1.5:45871/mcp"
}
```

with header `X-Cells-Dispatch: <dispatchId>` and a timeout of
`dispatchTimeoutMs` (default 15 s, clamped 1–60 s).

The peer answers in one of two ways:

| Peer responds | Effect |
|---|---|
| `2xx` with a body | Settled `answered`. A JSON `{answer}`/`{result}`/`{text}` string is used; otherwise the body is taken as the answer (≤ 20 000 chars). |
| `2xx` with an empty body | Left `sent`; the peer is expected to answer later through `replyUrl`. |
| non-`2xx` | Settled `failed`. |
| timeout | Left `sent` with a note, so a slow peer can still answer later. |

A late answer reaches the hub agent as **context**, not as a wake-up, so it
never interrupts a turn in progress.

## 4. MCP

| Item | Value |
|---|---|
| Endpoint | `POST /mcp` (JSON-RPC 2.0 over Streamable HTTP) |
| `GET /mcp` | `405` with `Allow: POST` — no server-initiated stream |
| Sessions | Stateless: no `Mcp-Session-Id` is issued or required |
| Protocol versions | `2025-06-18`, `2025-03-26`, `2024-11-05` |
| Responses | `application/json`; notifications return `202` with an empty body |

`initialize` echoes the requested version when it is supported and otherwise
answers with the newest. `serverInfo` is
`{"name": "dsh-cells-interlinked", "version": "1.0.0"}`; `capabilities` is
`{"tools": {"listChanged": false}}`.

Supported methods: `initialize`, `notifications/initialized`,
`notifications/cancelled`, `ping`, `tools/list`, `tools/call`,
`resources/list` (empty), `prompts/list` (empty). JSON-RPC batches are
accepted. Unknown methods return `-32601`; malformed requests `-32600`;
failures inside a tool are **tool results** with `isError: true`, not protocol
errors.

### Tools

| Tool | Input |
|---|---|
| `cells_info` | — |
| `cells_board_read` | `since` (integer ≥ 0), `limit` (1–200, default 50) |
| `cells_board_post` | `text` (required), `name`, `replyTo` (integer), `notify` (boolean) |
| `cells_task_submit` | `prompt` (required), `name` |
| `cells_task_result` | `taskId` (required), `waitSeconds` (0–30, default 0) |
| `cells_peer_register` | `name` (required), `callbackUrl`, `capabilities` (string array) |

Results are a single `text` block holding pretty-printed JSON: the same
documents the REST routes return (`cells_info` → the descriptor;
`cells_board_read` → the board page; `cells_task_result` → `{found, task}`).

```
POST /mcp
{"jsonrpc":"2.0","id":1,"method":"tools/call",
 "params":{"name":"cells_task_submit","arguments":{"prompt":"summarize today","name":"peer-a"}}}
```

## 5. Limits

| Limit | Default | Effect when exceeded |
|---|---|---|
| `maxBoardMessages` | 500 | Oldest messages are dropped |
| `maxPendingTasks` | 100 | `POST /api/v1/tasks` → `400` |
| `maxMessageChars` | 8000 | Truncated at ingest |
| `maxPromptChars` | 8000 | Truncated at ingest |
| `maxAnswerChars` | 20000 | Truncated at ingest |
| `maxBodyBytes` | 262144 | `413` |
| `requestLimitPerMinute` | 240 per address | `429` |
| `taskTimeoutMs` | 600000 | Task becomes `timeout` |
| `dispatchTimeoutMs` | 15000 | Dispatch left `sent` |

Peers keep 64 records (least recently seen evicted) and dispatches 100.
