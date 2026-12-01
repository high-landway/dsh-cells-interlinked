# Configuration

The plugin's Cordis row carries no configuration keys. All settings live in one
JSON document the plugin owns:

```
<DSH_HOME>/dsh-cells-interlinked/config.json
```

`DSH_HOME` is `$DSH_HOME` when set, otherwise `~/.dsh`. On Windows the default
path is `C:\Users\<you>\.dsh\dsh-cells-interlinked\config.json`.

The file is created with the defaults below on first start. Every value is
normalized on read, so a typo or an out-of-range number falls back to its
default instead of disabling the plugin. **Changing a value requires reloading
the plugin** (disable and enable its row, or restart DSH); there is no live
reload of this file.

## Settings

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | When `false`, nothing is started: no listener, no beacon, and no tools are registered. |
| `displayName` | string | `DeepSeek Harness LAN hub` | Name shown to peers in the beacon, the descriptor, and status output. |
| `bindAddress` | string | `0.0.0.0` | Interface the HTTP listener binds. A loopback value (`127.0.0.1`, `::1`, `localhost`) turns the hub local-only: the advertised endpoints become `http://127.0.0.1:<port>` and the beacon goes silent, because there is no network address to advertise. |
| `httpPort` | number | `45871` | HTTP + MCP port. `0` asks the OS for a free port; the bound port is reported in the descriptor and used in every advertised URL. |
| `discoveryPort` | number | `45872` | UDP discovery port (beacon target and probe listener). `0` behaves as above. |
| `discoveryEnabled` | boolean | `true` | When `false` the UDP socket is not opened at all; peers must be given the URL directly. |
| `beaconIntervalMs` | number | `2000` | Broadcast interval, clamped to 200–3 600 000. |
| `wakeOnTask` | boolean | `true` | When `false`, peer tasks queue but the bound session is never woken. |
| `wakeOnBoardPost` | boolean | `false` | `false`: a board post with `notify: true` is injected as context without interrupting a turn. `true`: it wakes the session. |
| `wakeOnDispatchResult` | boolean | `true` | A peer's answer to an outbound dispatch wakes the session. Set it `false` to only inject the answer as context. A caller that is already waiting for that dispatch never gets a duplicate wake-up. |
| `taskTimeoutMs` | number | `1800000` | Timeout measured from the task's **last activity** — a progress update resets it — after which the task is settled as `timeout`. |
| `dispatchTimeoutMs` | number | `15000` | How long the outbound POST waits for a synchronous peer answer. |
| `dispatchWaitSeconds` | number | `60` | Default for `cells_dispatch`'s `waitSeconds`: how long one call keeps waiting for a late answer, 0–300. `0` returns as soon as the peer accepts. |
| `dispatchSecret` | string | `""` | When set, outbound dispatches carry `X-Cells-Dispatch-Token: <secret>`. Set the same value as the peer bridge's `--token` so only this hub can make that bridge spend API quota. Empty means no header. |
| `dispatchAutoApply` | boolean | `true` | When a peer returns files, write them into the bound session's workspace if that file still matches the baseline it was sent. A drifted file becomes a reported conflict instead of an overwrite. `false` records the change and the diff without touching the workspace. |
| `maxOpenDispatchesPerPeer` | number | `1` | How many dispatches one peer may have running at once, 1–10. A peer at the limit is skipped and reported, never queued. |
| `inboxLeaseMs` | number | `60000` | How long an inbox message stays leased to the peer that pulled it. Expiry puts it back in the queue, which is what makes inbox delivery at-least-once. |
| `peerStaleAfterMs` | number | `180000` | Silence after which a registered peer is reported `stale` and stops being `available`; broadcast dispatch skips it. Any request carrying the peer's name refreshes its clock, so a dead bridge is what actually goes stale. |
| `maxBoardMessages` | number | `500` | Board ring size; the oldest messages are dropped. |
| `maxPendingTasks` | number | `100` | New tasks are refused with `400` above this. |
| `maxMessageChars` | number | `8000` | Board text cap (truncated at ingest). |
| `maxPromptChars` | number | `8000` | Task prompt cap. |
| `maxAnswerChars` | number | `20000` | Answer cap for tasks and dispatches. |
| `requestLimitPerMinute` | number | `240` | Per-source-address HTTP request budget over a 60 s window. |
| `maxBodyBytes` | number | `262144` | Request body cap; larger bodies get `413`. |
| `filesEnabled` | boolean | `true` | When `false`, no upload, download, share, or take happens; the routes answer `400`. |
| `allowPeerUploads` | boolean | `true` | When `false`, peers may download but not upload; the hub may still share its own files. |
| `maxFileBytes` | number | `26214400` | Largest single file (25 MiB), for uploads and for `cells_files share`. |
| `maxStoreBytes` | number | `524288000` | Total blob budget (500 MiB); the oldest files are pruned past it. |
| `maxFiles` | number | `200` | File-record cap; the oldest are pruned past it. |
| `fileRetentionMs` | number | `604800000` | Retention window (7 days) for stored files. |
| `maxInlineBytes` | number | `1048576` | Largest file accepted by the MCP inline upload (1 MiB). |
| `maxEventStreams` | number | `8` | Concurrent SSE connections; the next one gets `429`. |
| `maxEventsBuffered` | number | `500` | Replay ring for `/api/v1/events`; older positions get a `reset`. |

Normalization rules: `*Port` keys are clamped to 0–65535, `*Bytes` keys to
1 KiB–10 GiB, `*Ms` keys to 200 ms–30 days, `requestLimitPerMinute` to
10–100 000, every other number to 1–1 000 000; a string is trimmed to 200
characters and an empty one restores the default; a non-boolean restores the
boolean default.

## Files

Uploaded and shared files are stored as content-addressed blobs under
`<DSH_HOME>/dsh-cells-interlinked/files/<ab>/<sha256>`. Identical content
collapses onto one blob, while each upload keeps its own record so its name,
media type, uploader, and task association survive. The record index lives in
`state.json`; deleting a record does not delete a blob that another record still
references.

Three rules bound the store:

1. Every transfer passes through this private store. A workspace path is never
   served directly, and no peer-supplied path is opened.
2. `cells_files share` may only read a file inside the calling session's
   workspace, and `take` may only write inside it. Both resolve symlinks and
   refuse anything that escapes, because the Host process itself is unsandboxed.
3. Pruning runs after every upload and on the recovery tick: retention first,
   then the count cap, then the byte cap, oldest first. A blob is removed only
   when no remaining record references its hash.

## State

Runtime state is persisted next to the settings, in
`<DSH_HOME>/dsh-cells-interlinked/state.json`. Writes are throttled (about
600 ms) and atomic (write to a sibling file, then rename), so the file is never
half-written.

```json
{
  "v": 1,
  "instanceId": "hub-7e2832472a",
  "startedAt": 1796101488684,
  "hubSessionId": "session-abc",
  "seq": 3,
  "board": [ { "seq": 1, "id": "m-…", "at": 0, "kind": "note",
               "from": { "name": "peer-a", "peerId": null, "address": "192.168.1.9", "remote": true },
               "text": "…", "replyTo": null } ],
  "tasks": [ { "id": "t-…", "status": "done", "prompt": "…", "answer": "…" } ],
  "peers": [ { "id": "peer-…", "name": "peer-a", "callbackUrl": "http://…" } ],
  "dispatches": [ { "id": "d-…", "peerId": "peer-…", "status": "answered" } ],
  "files": [ { "id": "f-…", "sha256": "9f2c…", "size": 2048, "name": "chart.png",
               "mediaType": "image/png", "taskId": null, "downloads": 1 } ]
}
```

Notes on what survives a restart:

- `instanceId` and `hubSessionId` persist, so the bound session is remembered.
  It is re-resolved against the live agent registry; a session that is no longer
  running shows as `live: false` in status.
- `board` keeps the last `maxBoardMessages`, tasks the last 400, peers the 64
  most recently seen, and dispatches the last 100.
- A task that was `delivered` when the process stopped cannot have a waiter
  anymore, so it is loaded as `timeout` with a note
  (`hub restarted before this task was answered`) rather than being silently
  resumed.
- Deleting `state.json` is safe: the hub starts with an empty board, no peers,
  no binding, and an empty file index, and generates a new `instanceId`. Blobs
  left behind by the lost index become unreachable, so delete the `files/`
  directory as well if you want the disk space back.

## Where these limits come from

`lib/config.js` holds `DEFAULTS` and the normalization rules; `lib/store.js`
enforces the text and collection limits; `lib/http-api.js` enforces the body cap
and the request budget. Each is documented once, in the table above.
