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
| `taskTimeoutMs` | number | `600000` | A delivered task older than this is settled as `timeout`. |
| `dispatchTimeoutMs` | number | `15000` | How long reverse dispatch waits for a synchronous peer answer. |
| `maxBoardMessages` | number | `500` | Board ring size; the oldest messages are dropped. |
| `maxPendingTasks` | number | `100` | New tasks are refused with `400` above this. |
| `maxMessageChars` | number | `8000` | Board text cap (truncated at ingest). |
| `maxPromptChars` | number | `8000` | Task prompt cap. |
| `maxAnswerChars` | number | `20000` | Answer cap for tasks and dispatches. |
| `requestLimitPerMinute` | number | `240` | Per-source-address HTTP request budget over a 60 s window. |
| `maxBodyBytes` | number | `262144` | Request body cap; larger bodies get `413`. |

Normalization rules: `*Port` keys are clamped to 0–65535, `*Ms` keys to
200–3 600 000, `requestLimitPerMinute` to 10–100 000, every other number to
1–1 000 000; a string is trimmed to 200 characters and an empty one restores the
default; a non-boolean restores the boolean default.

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
  "dispatches": [ { "id": "d-…", "peerId": "peer-…", "status": "answered" } ]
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
  and no binding, and generates a new `instanceId`.

## Where these limits come from

`lib/config.js` holds `DEFAULTS` and the normalization rules; `lib/store.js`
enforces the text and collection limits; `lib/http-api.js` enforces the body cap
and the request budget. Each is documented once, in the table above.
