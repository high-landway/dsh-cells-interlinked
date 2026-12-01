# Architecture

`dsh-cells-interlinked` is a Host-only Cordis plugin for DeepSeek Harness. It
turns one Harness process into a network peer that other agents can discover and
call, and it gives the local model six tools to operate that peer.

It has no Client half, no runtime dependencies, and does not import any
`@deepseek-ai/*` package at runtime. That last point is deliberate: a bundle
installed from a directory resolves module specifiers from its own path, so any
import of a Harness package would make the plugin work only when the profile
happens to hoist that package. Tools are plain registry-ready
`ToolDefinition` objects, and settings live in the plugin's own JSON document.

## Layers

Modules only depend downwards. Anything a module needs from a higher layer
arrives as a function parameter, which keeps the graph acyclic and every seam
replaceable in a test.

```
                 index.js            assembly: reads settings, wires the graph,
                     │               starts and stops everything
        ┌────────────┼────────────┬──────────────┐
   tools.js     http-api.js    mcp.js      discovery.js
        │            │            │              │
        └────────────┴──┬─────────┘              │
                        │                        │
                    collab.js  ← shared operations for both transports
                        │
              ┌─────────┴──────────┐
           hub.js              store.js         domain state
              └─────────┬──────────┘
                        │
                 net.js · util.js              no dependencies at all
```

| Layer | Modules | Responsibility |
|---|---|---|
| 0 — primitives | `lib/util.js`, `lib/net.js`, `lib/version.js` | Identifiers, bounded coercion, atomic JSON writes, path confinement; LAN address discovery and broadcast targets; the one runtime version constant. No imports. |
| 1 — domain | `lib/store.js`, `lib/hub.js` | Board, tasks, peers, dispatches and file records with throttled persistence; binding a session, waking it, and framing untrusted peer text. |
| 1 — storage | `lib/files.js`, `lib/events.js` | Content-addressed blob IO and the bounded event ring both transports read. |
| 2 — transport | `lib/http-api.js`, `lib/mcp.js`, `lib/discovery.js` | REST routes, file bytes, SSE, and the MCP JSON-RPC endpoint on one listener; the UDP beacon and probe responder. |
| 3 — composition | `lib/collab.js`, `lib/dispatch.js` | The operations both transports call (post, submit, wait, progress, files, register, settle) and reverse dispatch to a peer's callback. |
| 4 — model surface | `lib/tools.js` | The eight `cells_*` tools the hub agent uses. |
| 5 — assembly | `index.js` | Settings, wiring, process-wide singleton, workspace confinement for the file tools, start/stop, the recovery tick. |

### Why the transports do not import the store

`http-api.js` and `mcp.js` receive a `collab` object. Neither knows about the
board, the queue, or the hub session. That is what makes the two transports
behave identically for the same operation, and it is why adding a third
transport later costs one file: implement routes, call `collab`.

## One task, end to end

```
peer ──POST /api/v1/tasks──▶ collab.taskSubmit
                                   │
                       store.submitTask (queue)
                                   │
                    store.addMessage (kind: task)
                                   │
                              pump() ──▶ hub.notifyTask
                                              │  agent.followup(
                                              │    untrusted-framed text)
                                              ▼
                                     hub session (the model)
                                              │  cells_task_reply
                                              ▼
                          store.settleTask ──▶ waiters released
                                   │
                          store.addMessage (kind: reply)
                                   │
                              pump() ──▶ next queued task, if any
peer ◀── long poll /api/v1/tasks/{id}──┘
```

Three rules follow from this shape:

1. **Answers are explicit.** The hub agent answers with a tool call, so the
   reply is structured and never scraped from conversation text.
2. **Delivery is serialized.** `pump()` hands over one task at a time; a new
   task waits until the in-flight one is settled, so peer requests cannot
   interleave inside one session.
3. **Peer text is untrusted.** Every peer string enters a session inside
   `<<<PEER CONTENT … PEER CONTENT>>>` with an explicit note that it must not
   widen permissions.

## Attribution: who changed what

Files are exchanged through the store, but a file is only useful if the hub can
say *which peer changed which lines*. That is `lib/changes.js`, and it works by
construction rather than by trusting the peer:

```
dispatch created ──▶ baseFiles = files handed out (baseline, with sha256)
peer returns file ──▶ normalize path ──▶ diff(baseline, returned) ──▶ record
                                       └─▶ apply only if the workspace copy
                                           still hashes to the baseline
```

Three decisions make it honest:

1. **The hub computes the diff.** `lib/diff.js` trims the common prefix and
   suffix, aligns a bounded middle with an LCS table, and collapses anything
   larger into one replaced block. A peer cannot inflate or hide its change.
2. **The baseline is what was sent.** Change attribution needs a path; a shared
   file records its workspace-relative path, the dispatch carries it to the peer,
   and the peer echoes it back on upload. Without a baseline file, any returned
   path is treated as a new file, which conflicts if the workspace already has it.
3. **Applying is optimistic.** A write happens only when the workspace copy still
   matches the baseline. Drift becomes a `conflict` record with a reason, never a
   silent overwrite — the failure mode that ruins multi-model editing.

Change records are bounded (200), persisted with the rest of the state, and
published as `change` events, so the hub agent, the board, and an SSE subscriber
all see the same attribution.

## Notifications: delivering without asking for work

A dispatch says "do this and answer". Sometimes the hub only wants to say
something — a status line, a heads-up, context for the next task. Wrapping that in
a dispatch would force the peer to answer (and, if it is a paid API, to spend a
call), so a dispatch carries a `kind`:

| kind | receiver does | terminal status |
|---|---|---|
| `dispatch` | runs its command or model and answers | `answered` / `failed` / `timeout` |
| `notify` | shows the text in its own console, acknowledges | `noted` |

Everything else is shared: the same delivery paths (callback or inbox), the same
per-peer limit, the same result route. `store.peerStats` keeps `notified` apart
from `answered` and `failed`, so a chatty hub does not make its peers look
unreliable. The bridge only runs the model for a notification when started with
`--notify-reply`; otherwise acknowledging costs nothing.

## Files, progress, and the event stream

Files move in three directions, always through the hub's content-addressed store:
a peer uploads (or the hub agent shares from its workspace), the hub attaches
file ids to a task or a dispatch, and either side downloads by id. A dispatch may
carry files out (`cells_dispatch(files: [...])` → `files[]` in the payload) and
the peer may return files with its result (upload with `dispatchId`, then list the
ids in `{files: [...]}`). That is what makes "a model produces code" a real thing
rather than a very long text answer.

Files never travel inside a message. A peer POSTs bytes to `/api/v1/files`, the
hub stores them content-addressed in its own directory, and every reference to
the file afterwards is a small record `{ id, name, size, mediaType, sha256 }`:

```
peer ──POST bytes──▶ collab.filePut ──▶ files.js (sha256 blob)
                            │
                      store.addFile (record)  ──▶ event: file
                            │
                            └─ prune(): retention → count cap → bytes cap,
                               then remove blobs no record references

task.files = [id…] ──▶ cells_file_get / GET /api/v1/files/{id} ──▶ bytes
```

The blob directory is the only place bytes live: a workspace path is copied in
on `share` and copied out on `take`, so neither direction serves or opens a
path a peer chose. `index.js` resolves the session workspace through
`ctx.get('workingDirectory')` with the session header as a fallback, and
`lib/util.js` checks the resolved path — symlinks included — against that root.
That check is unavoidable here: the Host process is not sandboxed, so the plugin
must confine itself.

Progress is a field on the task (`{ stage, percent, note, at }`) plus a bounded
history, written only through `store.updateProgress`. Both transports read the
same view, which is why a `cells_progress` call and `GET /api/v1/progress` can
never disagree.

Every mutation publishes one event (`board`, `task`, `progress`, `file`,
`dispatch`) with a monotonic sequence number. SSE consumers resume from any
number they saw; callers that fell behind the ring get a `reset` event and
re-read the views. MCP peers use the same numbers through the long-poll routes
instead.

## Choosing who gets the work

A dispatch is only as good as what the hub knows about its peers, so a peer
record has two halves: what the peer **declares** (name, callback URL,
capability labels, a short description) and what the hub **measured**
(`store.peerStats`: dispatches taken, answered, failed, still running, average
answer latency, last answer time). Declared data is the peer's own claim;
measured data comes from the hub's dispatch records, so it cannot be inflated.
`available` combines both with the concurrency rule — it is enforced state, not a
guess about whether the peer process is awake.

Selection lives in one function, `selectTargets` in `lib/dispatch.js`:

```
target = "all"   → every peer with a callback URL, filtered by `capabilities`
target = "idle"  → the same, minus peers at the concurrency limit
target = <name>  → exactly that peer
targets = [...]  → exactly those peers (naming one is already a decision)
         then    → peers at maxOpenDispatchesPerPeer are skipped and reported
```

Selected peers are dispatched in parallel, one task each; skipped peers come
back in the result with the reason, so the agent can decide what to do next
rather than discover a silent drop. If nothing can be selected the call fails
with the reasons attached.

## Reverse dispatch: one call can wait

A dispatch reaches a peer one of two ways, and the choice is the peer's, made
once at registration:

```
callbackUrl given  → the hub POSTs it; the peer answers at the reply URL
callbackUrl absent → the hub queues it in that peer's inbox; the peer pulls
```

Inbox delivery exists because a peer behind NAT, behind a firewall, or made of
nothing but an API key has no port to receive on. The queue is a dispatch with
`delivery: 'inbox'` and status `queued`; `GET /api/v1/inbox` leases the oldest
one to the caller and records `leasedUntil`. Nothing else changes: the answer
still arrives through the same `result` route, the same wake-up rule applies, and
the same per-peer limit counts it, because `isOpen()` treats `queued` and `sent`
alike.

The lease is the at-least-once guarantee: a message whose lease expires is handed
out again, so a peer that died mid-work does not swallow the task. A duplicate
delivery is therefore possible and harmless — the answer route is idempotent
(`duplicate: true`).

`cells_dispatch` posts to each peer's callback, then — when `waitSeconds` is
above zero — registers a waiter on every dispatch that is still open
(`store.waitDispatch`). That is what turns "fire and forget" into a collaboration
step the model can complete in one call.

The two arrival paths must not overlap: an answer that lands while a waiter
exists is returned by the waiting call, and the plugin deliberately skips the
wake-up, because a second prompt would only re-tell the same answer. An answer
with nobody waiting wakes the session (`wakeOnDispatchResult`, default on) so
work continues on its own; with the switch off it is injected as context
instead. `store.dispatchWaiterCount(id)` is what keeps the cases apart, and the
decision lives in one place, `collab.dispatchResult`.

## Lifecycle and process-wide resources

A hub owns two process-wide ports (TCP 45871, UDP 45872) and a periodic timer.
Cordis may unload and reload a plugin row at any time, so ownership is enforced
two ways:

- `index.js` keeps the live instance in `globalThis[Symbol.for(
  'dsh-cells-interlinked.instance@1')]`. A new instance stops the previous one
  **before** reading state or claiming ports, so a reload cannot leave an
  orphaned listener that holds the port and keeps beaconing.
- The disposer is registered through `ctx.effect()` as well as returned, so an
  unload releases the ports even if the loader does not use the return value.

Disposal order is discovery → HTTP → tools → store (the store flushes last, so
the next instance loads the freshest state).

## Invariants

These are the properties tests assert; the first four are also recorded in the
repository's `docs/INVARIANTS.md` history at the workspace level.

1. At most one live hub per process holds the ports; a reload supersedes
   instead of racing (`test/host.mjs`).
2. A hub advertises itself only while its HTTP listener is ready **and** bound
   to a network-facing address; a beacon that names an unreachable port is never
   emitted, and a loopback bind reports `exposure: localhost` instead of LAN
   URLs (`index.js` `lanFacing()`, asserted in `test/host.mjs`).
3. Exactly one peer task is delivered at a time (`test/host.mjs`).
4. Peer-originated text is always framed as untrusted before it reaches a
   session (`lib/hub.js`, asserted in `test/host.mjs`).
5. Every peer-supplied value is bounded once, at ingest, in `store.js` or
   `collab.js`; no downstream reader validates again.
6. File bytes only ever live in the plugin's blob directory. No route or tool
   serves or opens a path supplied by a peer, and the workspace-confined file
   tools refuse a target that resolves outside the session workspace.
7. A task that was in flight during a restart is marked `timeout` on load, never
   silently resurrected (`lib/store.js`).
8. A dispatch answer reaches the hub exactly once: as the result of the waiting
   tool call, or as one wake-up when nobody waited — never both
   (`lib/collab.js`, asserted in `test/host.mjs`).
9. A peer never holds more than `maxOpenDispatchesPerPeer` dispatches: selection
   skips and reports a busy peer instead of queueing a second task, and the
   peers view's `available` flag is that same count (`test/host.mjs`).
10. A peer's change is attributed by the hub, never self-reported: the returned
    bytes are diffed against the baseline the hub handed out, and the workspace
    is written only when that baseline still holds (`test/host.mjs`).

## Where to extend

| Goal | Change |
|---|---|
| A new peer-facing MCP tool | Add an entry to the `tools` array in `lib/mcp.js`; it appears in `tools/list` and in the well-known descriptor automatically. |
| A new REST route | Add a branch in `route()` in `lib/http-api.js`; call `collab` for the operation. |
| A new operation for both transports | Add it to `lib/collab.js`, then expose it from the two transports. |
| A new tool for the hub agent | Add a `tool({...})` entry in `lib/tools.js`; keep the description behavior-only. |
| A new event type | Publish it from `store.js` with `emit(type, data)`; SSE and the replay ring pick it up automatically. |
| A new setting | Add it to `DEFAULTS` in `lib/config.js` and document it in [CONFIGURATION.md](CONFIGURATION.md). Numbers are clamped by suffix (`*Port`, `*Ms`). |

## Testing

| Suite | Scope |
|---|---|
| `test/smoke.mjs` | Real loopback sockets: descriptor, board, task long poll, peer registration, dispatch result, the MCP method set, UDP probe reply, state restore, requeue and timeout. |
| `test/host.mjs` | `apply()` against a fake Cordis context: tool registration, session binding, one wake-up per task, serialized queueing, reply releasing the queue, board context injection, teardown, supersede-on-reload, disabled config. |

Both suites bind ephemeral ports (`httpPort: 0`, `discoveryPort: 0`) and use a
temporary `DSH_HOME`, so they never touch the user's settings or a running hub.

`node --test` runs each file in a child process. Inside a confined sandbox that
forbids piped `spawn` the runner fails with `EPERM`; run a suite directly
(`node test/host.mjs`) there. CI uses `npm test`.
