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
            "progress": null, "progressHistory": [], "files": [],
            "answer": null, "note": null, "deliveredAt": 1796101490100,
            "settledAt": null, "sessionId": "session-abc" },
  "delivery": { "delivered": true, "taskId": "t-9c1e77ab3d", "sessionId": "session-abc" }
}
```

`progress` is `{ stage, percent, note, at }` or `null`; `percent` may be `null`
when the work is not measurable. `progressHistory` keeps the last 20 updates.
`files` holds the file records attached to the result (see [Files](#files)).

A delivered task times out only after `taskTimeoutMs` **of inactivity**: every
progress update resets that clock, so a long job that keeps reporting itself
alive is never killed mid-work.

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
{ "tasks": [ { "id": "t-…", "status": "queued", "progress": null, "files": [], "…": "…" } ] }
```

#### `GET /api/v1/progress?limit=<1..200>`

The live progress board: what is running, how far it has got, and what came
back. The same tasks appear here as on `/tasks`, with progress and attachments.

```json
{
  "tasks": [
    { "id": "t-…", "status": "delivered",
      "progress": { "stage": "reading files", "percent": 40, "note": "two of five", "at": 1796101495000 },
      "progressHistory": [ { "stage": "reading files", "percent": 40, "note": "two of five", "at": 1796101495000 } ],
      "files": [], "…": "…" }
  ],
  "dispatches": [
    { "id": "d-…", "peerName": "peer-a", "status": "sent",
      "progress": { "stage": "asking the peer", "percent": 50, "note": null, "at": 1796101496000 },
      "prompt": "what is the outdoor temperature?", "answer": null }
  ],
  "counts": { "tasks": { "queued": 0, "delivered": 1, "settled": 0, "total": 1 }, "files": { "count": 2, "bytes": 4096 }, "…": "…" },
  "files": { "count": 2, "bytes": 4096 },
  "hub": { "bound": "session-abc", "live": true }
}
```

#### `GET /api/v1/results?limit=<1..200>`

Settled work and every upload that belongs to no task.

```json
{
  "results": [ { "id": "t-…", "status": "done", "answer": "42",
                 "files": [ { "id": "f-…", "name": "chart.png", "size": 2048, "mediaType": "image/png" } ] } ],
  "uploads": [ { "id": "f-…", "name": "note.txt", "size": 10, "mediaType": "text/plain", "taskId": null } ],
  "files": { "count": 2, "bytes": 2058 },
  "hub": { "bound": "session-abc", "live": true }
}
```

#### `GET /view` → `200 text/html`

A read-only overview page for a person: peers, dispatches, changes, and the board,
each refreshed from the public routes above every two seconds. It renders nothing
the API does not already expose, which is why it needs no separate permission
model. The address is advertised as `endpoints.view` (in the descriptor and in
`cells_status`) and listed on `GET /`.

#### `GET /api/v1/peers` and `POST /api/v1/peers` → `201`

```json
{ "name": "peer-a", "callbackUrl": "http://192.168.1.9:8080/dispatch",
  "capabilities": ["summarize", "translate"],
  "description": "summarizes long logs, translates zh/en" }
```

`callbackUrl`, when given, must be an absolute `http(s)` URL (`400` otherwise);
it is what makes reverse dispatch possible. `capabilities` are short labels the
hub may plan against, and `description` is one or two sentences about what the
peer is good at. A peer is keyed by its displayed `name`; re-registering the same
name updates the record, which is also how a peer refreshes what it declares.

**`DELETE /api/v1/peers/<name-or-id>` → `200`**

Forgets a roster entry, typically one whose bridge is gone; dispatch history is
kept. `404` when nothing matches.

```json
{ "removed": true, "peer": { "name": "ghost", "stale": true, "seenSecondsAgo": 412 } }
```

**Liveness.** `lastSeen` is refreshed by registration *and* by every request that
names the peer (`X-Cells-Peer` or `?peer=`), because a dead bridge stops speaking.
After `peerStaleAfterMs` (default 3 min) of silence the peer reports
`stale: true`, `available: false`; `dispatch(target: "all" | "idle")` skips it with
`stale: last heard <n>s ago`, and `lastError` keeps the reason its last dispatch
failed.

Both routes answer with **views**, which add what the hub measured itself:

```json
{
  "peers": [
    { "id": "peer-2b7c1e04aa", "name": "peer-a",
      "callbackUrl": "http://192.168.1.9:8080/dispatch",
      "description": "summarizes long logs, translates zh/en",
      "capabilities": ["summarize"],
      "firstSeen": 1796101400000, "lastSeen": 1796101490000,
      "seenSecondsAgo": 0, "stale": false, "lastError": null,
      "remoteAddress": "192.168.1.9",
      "available": true,
      "delivery": "callback",
      "stats": { "dispatches": 3, "answered": 2, "failed": 0, "notified": 0,
                 "open": 1, "avgLatencyMs": 4200, "lastAnswerAt": 1796101480000 } }
  ],
  "maxOpenDispatchesPerPeer": 1
}
```

`available` means "has fewer than `maxOpenDispatchesPerPeer` dispatches open", so
it is the hub's enforced concurrency state, not a guess about the peer being
awake. `delivery` is `callback` when the peer gave a URL and `inbox` when it
pulls instead. `stats` is derived from the hub's own dispatch records — a peer
cannot inflate its record.

#### Files

Binary transfer. Bytes travel over HTTP; MCP only hands out metadata and a URL.

**`POST /api/v1/files?name=<display name>&note=<text>&taskId=<id>&dispatchId=<id>` → `201`**

The request body **is** the file; `content-type` becomes its media type,
`X-Cells-Peer` names the uploader. The body cap is `maxFileBytes`.

```json
{ "file": { "id": "f-8c1d2a94ef", "name": "chart.png", "mediaType": "image/png",
            "size": 2048, "at": 1796101490000,
            "from": { "name": "peer-a", "address": "192.168.1.9", "remote": true },
            "note": null, "taskId": null, "sha256": "9f2c…", "downloads": 0 } }
```

Uploads are refused with `400` when `filesEnabled` is off or, for a peer
(`remote: true`), when `allowPeerUploads` is off.

**`GET /api/v1/files?limit=<1..200>`** → `{ "files": [ … ], "summary": { "count": 2, "bytes": 2058 } }`

**`GET /api/v1/files/{id}`** → the raw bytes, with `content-type`, a
`content-disposition` attachment name, and `x-cells-file-id`. `404` for an
unknown id, `410` when the record survives but the blob was pruned.

Blobs are content-addressed inside the plugin's own
`<DSH_HOME>/dsh-cells-interlinked/files/` directory. Nothing is served from a
workspace path, and no peer-supplied path is ever opened, so an upload cannot
read or overwrite a file on the hub host.

#### Events (SSE)

**`GET /api/v1/events?since=<seq>`** → `text/event-stream`

Every state change is published exactly once, numbered, and replayable:

```
id: 42
event: task
data: {"seq":42,"type":"task","at":1796101490000,"data":{"id":"t-…","status":"delivered","…":"…"}}

id: 43
event: progress
data: {"seq":43,"type":"progress","at":1796101490500,"data":{"taskId":"t-…","status":"delivered","progress":{"stage":"reading files","percent":40,"note":null,"at":1796101490500}}}
```

`event` is `board`, `task`, `progress`, `file`, or `dispatch`. `since` replays
the buffered events after that sequence number; a `: stream open` comment is
sent first, and a `: keepalive` comment every 15 s. If the caller fell behind
the buffer, the stream starts with `event: reset` and the current `lastSeq`,
which means "re-read `/progress` and `/board` in full". At most
`maxEventStreams` streams may be open at once (`429` beyond that).

#### `POST /api/v1/dispatches/{id}/result`

A peer's late answer to work the hub dispatched to it.

```json
{ "status": "answered", "answer": "it is 21 degrees", "note": null }
```

Returns `{"dispatch": {…}}`, or `{"dispatch": {…}, "duplicate": true}` when the
dispatch was already settled. An unknown dispatch id is a `400`.

#### `POST /api/v1/dispatches/{id}/progress`

A peer working on an outbound dispatch can report progress so the hub agent can
follow it on the progress board.

```json
{ "stage": "geocoding the address", "percent": 50, "note": null }
```

Returns `{"dispatch": {…}}` with the new `progress` field; `400` for an unknown
dispatch, and a no-op once the dispatch is no longer `sent`.

## 3. Reverse dispatch (hub → peer)

The hub POSTs to a registered peer's `callbackUrl`:

```json
{
  "type": "dsh-cells-interlinked-dispatch",
  "v": 1,
  "dispatchId": "d-5e8b1f0c22",
  "kind": "dispatch",
  "from": { "name": "main agent", "session": "session-abc", "remote": false },
  "prompt": "what is the current outdoor temperature?",
  "replyUrl": "http://192.168.1.5:45871/api/v1/dispatches/d-5e8b1f0c22/result",
  "progressUrl": "http://192.168.1.5:45871/api/v1/dispatches/d-5e8b1f0c22/progress",
  "mcpUrl": "http://192.168.1.5:45871/mcp",
  "files": [
    { "id": "f-8c1d2a94ef", "name": "source.ts", "size": 19, "mediaType": "text/plain",
      "url": "http://192.168.1.5:45871/api/v1/files/f-8c1d2a94ef" }
  ]
}
```

`kind` is `dispatch` (do the work and answer) or `notify` (show it and acknowledge).
A notification asks for no work: the receiver displays the prompt, replies with
`{"status": "noted"}` and spends no model call unless its operator opted in. It
still counts toward the per-peer limit until acknowledged, and `noted` is its own
counter — it is never counted as answered or failed.

`files` carries whatever the hub agent attached with `cells_dispatch(files: [...])`; the
URLs are the same download route the hub serves, so a receiver only has to fetch
them. A receiver that produces files uploads them with
`POST /api/v1/files?dispatchId=<id>` and lists their ids in the result body:

```json
{ "status": "answered", "answer": "tests added", "files": ["f-…", "f-…"] }
```

Those files show up on the dispatch in the hub's progress board, and the hub agent
can materialise them with `cells_files(action: "take")`.

### Attribution

Every file a peer returns is attributed to that peer and to that dispatch, and the
hub computes the diff itself — the peer only supplies bytes:

| Field | Meaning |
|---|---|
| `path` | The workspace-relative path the file stands for. The hub sends it in `files[]`, and the peer sends it back on upload (`?path=`), so both sides agree on the target. |
| baseline | The file the hub handed out for that path. It is what the returned bytes are compared with. |
| `status` | `applied` (written to the workspace), `conflict` (refused, with `reason`), `recorded` (not applied), `rejected` (unsafe path or missing bytes). |
| `added` / `removed` | Line counts from the hub's unified diff. |
| `diff` | The unified diff, capped at 20 000 characters per file. |

Applying is optimistic: the file is written only when the workspace copy still
matches the baseline. Any drift becomes a reported `conflict` instead of a silent
overwrite, and the record says which peer's change it was.

`GET /api/v1/changes?limit=&dispatchId=` returns those records; the hub agent reads
the same data through `cells_changes`, optionally with the full diff text.

with header `X-Cells-Dispatch: <dispatchId>` and a timeout of
`dispatchTimeoutMs` (default 15 s, clamped 1–60 s). When the hub's
`dispatchSecret` is set, the request also carries
`X-Cells-Dispatch-Token: <secret>`; a receiver that requires a token should
reject everything else with `401`.

A receiver normally answers `202` immediately and posts the result to
`replyUrl` later, because a model call can outlive the POST timeout. `peer/bridge.mjs`
implements exactly that contract.

**One task per peer by default.** Before sending, the hub counts that peer's
dispatches still open (`queued` or `sent`): at `maxOpenDispatchesPerPeer`
(default 1) the peer is skipped and reported in the result's `skipped` list
instead of being queued. So one fan-out never stacks a second task on a busy
peer, and the caller learns exactly who was left out and why. Dispatches to
different peers run in parallel.

### Two delivery modes

| Peer has | Delivery | What happens |
|---|---|---|
| a `callbackUrl` | `callback` | The hub POSTs the payload above; the peer answers with the reply URL. |
| no `callbackUrl` | `inbox` | The dispatch is stored as `queued` and waits until the peer polls for it. Nothing needs to be reachable on the peer side. |

This is what lets a machine behind NAT, behind a firewall, or a pure API client
take part: it registers without a callback URL and pulls.

#### `GET /api/v1/inbox?peer=<name>&wait=<0..25>&lease=<ms>`

Long-polls one peer's inbox and returns the oldest waiting message, **leased** so
a second poller cannot take it:

```json
{ "message": { "id": "d-…", "delivery": "inbox", "status": "queued",
               "prompt": "summarize the log", "leasedUntil": 1796101600000, "…": "…" } }
```

`{ "message": null }` means nothing arrived before the wait elapsed. The lease
(default `inboxLeaseMs`, 60 s) is the at-least-once guarantee: if the peer never
answers, the message is offered again after the lease expires; a peer that
crashed mid-work therefore returns to the queue instead of vanishing. A peer that
finished posts its answer to the normal `POST /api/v1/dispatches/{id}/result`,
which settles the dispatch and releases the inbox slot.

Peers may also follow `GET /api/v1/events` and watch for `dispatch` events
carrying their own `peerName`; the event stream is only an accelerator, the
long-poll remains the reliable path.

The peer answers in one of two ways:

| Peer responds | Effect |
|---|---|
| `2xx` with a body | Settled `answered`. A JSON `{answer}`/`{result}`/`{text}` string is used; otherwise the body is taken as the answer (≤ 20 000 chars). |
| `2xx` with an empty body | Left `sent`; the peer is expected to answer later through `replyUrl`. |
| non-`2xx` | Settled `failed`. |
| timeout | Left `sent` with a note, so a slow peer can still answer later. |

A late answer reaches the hub agent in one of two ways, never both:

- If the dispatch call is still waiting (`waitSeconds` in `cells_dispatch`), the
  answer is returned by that call. The hub suppresses the wake-up because the
  caller already holds the result.
- If nobody is waiting — the wait elapsed, or the call used `waitSeconds: 0` —
  the answer **wakes** the hub session by default (`wakeOnDispatchResult`), which
  is what lets a collaboration continue without anyone polling. With that setting
  off, the answer is only injected as context for the next turn.

Either way the text is framed as untrusted peer data.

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
| `cells_peer_register` | `name` (required), `callbackUrl`, `capabilities` (string array), `description` |
| `cells_peers` | `limit` (1–200) — declared capabilities plus the hub's measured record |
| `cells_progress` | `limit` (1–200) |
| `cells_file_list` | `limit` (1–200) |
| `cells_file_get` | `fileId` (required) — returns metadata plus a download `url` |
| `cells_file_upload` | `name` and `base64` (required), `mediaType`, `note`, `taskId` — capped by `maxInlineBytes` |

Task results carry `progress`, `progressHistory`, and `files`. `cells_file_upload`
is for small files only: above `maxInlineBytes` the tool answers `isError: true`
and tells the peer to POST the raw bytes to the files route instead, which is
where large transfers belong.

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
| `maxFileBytes` | 26214400 | Upload `413`; `cells_files` `share` refuses a larger file |
| `maxInlineBytes` | 1048576 | `cells_file_upload` answers `isError` |
| `maxStoreBytes` | 524288000 | Oldest files are pruned |
| `maxFiles` | 200 | Oldest files are pruned |
| `fileRetentionMs` | 604800000 | Files older than this are pruned |
| `maxEventStreams` | 8 | `429` on the next `/events` connection |
| `maxEventsBuffered` | 500 | Older events need a `reset` and a full re-read |
| `requestLimitPerMinute` | 240 per address | `429` |
| `taskTimeoutMs` | 600000 | Task becomes `timeout` |
| `dispatchTimeoutMs` | 15000 | Dispatch left `sent` |
| `maxOpenDispatchesPerPeer` | 1 | The peer is skipped and reported instead of receiving another task |

Peers keep 64 records (least recently seen evicted) and dispatches 100.
