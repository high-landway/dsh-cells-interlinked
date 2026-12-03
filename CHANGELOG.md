# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.12.0] — 2026-12-01

One page a person can look at, and a board without blank lines.

### Added

- **`GET /view`** — a read-only overview of peers, dispatches, changes and the
  board, refreshed from the public routes every two seconds. It is advertised as
  `endpoints.view` in the descriptor, on `GET /`, and in `cells_status`. It renders
  nothing the API does not already expose, so it adds no permission model of its
  own.

### Fixed

- **Empty board entries.** A settlement with neither answer nor note (a `noted`
  notification) still appended a blank message, so the board filled with rows
  nobody could act on. A message is now written only when it has text.

### Changed

- `GET /` lists the `view` address alongside the API routes.

## [1.11.0] — 2026-12-01

The console says who is speaking, and an acceptance is no longer mistaken for an answer.

### Added

- **Console entries name their sender.** Each row reads
  `hub → this peer (notify) · from main agent (session-abc) · d-… · 22:31:04`,
  so a page can never be mistaken about whose message it shows. Notifications get
  their own colour, separate from dispatches and from local notes.

### Fixed

- **A `202` acceptance was treated as the answer.** The bridge replies
  `202 {"accepted": true}` when it takes a task, and the hub counted any `2xx`
  with a body as a synchronous answer — so every callback dispatch settled
  immediately with `{"accepted":true}` and the real reply was then discarded as a
  duplicate. Now only a `200` with content counts as an inline answer; `202` means
  "accepted, will answer later", and a notification settles as `noted`.
  Found by running the new console against the real bridge; both test suites had
  used an empty `202` body and so missed it.

## [1.10.0] — 2026-12-01

A dead peer stops looking alive.

### Added

- **Liveness in the roster.** `lastSeen` is refreshed by every request that names
  the peer (`X-Cells-Peer` or `?peer=`), not just by registration; a peer silent
  for longer than `peerStaleAfterMs` (default 3 min) reports `stale: true`,
  `seenSecondsAgo`, and `available: false`. Broadcast dispatch (`all` / `idle`)
  skips it and says `stale: last heard <n>s ago` instead of spending a POST.
- **`lastError` per peer.** A failed dispatch records why on the peer, so a dead
  bridge is visible in `cells_peers` rather than only inside one dispatch view.
- **`DELETE /api/v1/peers/{name}`** and **`cells_peers(action: "remove", name)`**
  forget a dead registration. Dispatch history stays.

### Changed

- `cells_peers` renders freshness and the last failure reason.

## [1.9.0] — 2026-12-01

A message that only wants to be seen.

### Added

- **`cells_notify`** (agent) — push a message to peers without asking for work.
  The peer shows it in its own console and acknowledges it; no model call is spent
  unless the bridge was started with `--notify-reply`.
- Dispatch records carry `kind: "dispatch" | "notify"`, and the outbound payload
  tells the receiver which one it received. The result route accepts the new
  terminal status `noted`.
- Peer stats gained `notified`, kept apart from `answered` and `failed`, so a hub
  that sends updates does not make its peers look unreliable.
- The bridge console shows notifications as ordinary `hub → this peer` entries and
  counts them in its own `notified` counter.

### Changed

- A notification counts toward `maxOpenDispatchesPerPeer` until it is
  acknowledged, so it can never be silently stacked.

## [1.8.0] — 2026-12-01

Discovery works on virtual LANs that do not forward broadcast.

### Added

- **`discover.mjs --probe <ip>` and `--scan <cidr>`.** Both send the same probe
  datagram the broadcast mode uses, but straight at each address — which a hub
  answers regardless of broadcast. `--scan` accepts comma-separated blocks up to
  1 024 hosts each, and `--timeout` sets the collection window. This is what makes
  Radmin/Tailscale-style adapters discoverable: they carry unicast but often drop
  broadcast, so listening alone finds nothing.
- `parseCidr` and `probeTargets` are exported and covered by `test/discover.mjs`
  (CIDR expansion, refusal of an oversized block, a real unicast round trip, and
  an empty result instead of a hang).

### Changed

- The empty-result message now points at `--probe` / `--scan` as well as `--url`.

## [1.7.0] — 2026-12-01

Every returned file is attributed to a peer, and nothing is overwritten silently.

### Added

- **Change attribution.** Files record their workspace-relative path, a dispatch
  remembers the baseline it handed out, and `lib/changes.js` diffs the returned
  bytes against that baseline. Each change names the peer, the dispatch, the path,
  the added/removed counts, and the unified diff.
- **`lib/diff.js`** — a bounded unified diff: identical prefix and suffix are
  trimmed, a middle up to 1 500 lines is aligned with an LCS table, and anything
  larger collapses into one replaced block instead of exhausting memory.
- **`cells_changes` tool and `GET /api/v1/changes`** — the hub agent asks who
  changed what, optionally with the full diff; `full: true` includes it.
- **`dispatchAutoApply`** (default `true`): a returned file is written into the
  bound session's workspace only when that file still matches the baseline.
- Change records are bounded (200), persisted, and published as `change` events.

### Fixed

- A returned file is refused as `conflict` when the workspace copy drifted, when
  the path escapes the workspace, or when a "new" file already exists — each with
  a reason, so a multi-model edit can never silently clobber local work.

### Changed

- The peer bridge preserves relative paths in both directions: attachments land at
  `inbox/<dispatchId>/<path>` and everything under `outbox/<dispatchId>/` is
  uploaded with the same relative path.

## [1.6.0] — 2026-12-01

The channel can carry files in both directions, so a peer can hand back code.

### Added

- **`cells_dispatch(files: [...])`.** A dispatch may carry files that are already
  in the hub's store; the payload lists them with download URLs, so a receiver
  only has to fetch them.
- **Produced files ride along with the answer.** A peer uploads with
  `POST /api/v1/files?dispatchId=<id>` and lists the ids in its result
  (`{"files": ["f-…"]}`); they appear on the dispatch in the progress board, and
  the hub agent can materialise them with `cells_files(action: "take")`.
- **`bridge.mjs --workdir`.** Per dispatch the bridge creates
  `<workdir>/inbox/<id>` and `<workdir>/outbox/<id>`, downloads attachments into
  the inbox, exposes `CELLS_INBOX_DIR` / `CELLS_OUTBOX_DIR` to the command, and
  uploads everything the command writes into the outbox (capped by
  `--max-upload-bytes`, default 25 MiB).

### Changed

- File records remember the dispatch that produced them (`dispatchId`), and
  dispatch views carry their attached files.
- Task and dispatch views handed to peers now include a download `url` on every
  file, so no peer needs to know the hub's routing to fetch bytes.

## [1.5.0] — 2026-12-01

Peers that cannot be reached can still take part.

### Added

- **Inbox delivery.** A peer may register without a `callbackUrl`; work is then
  queued for it instead of POSTed. `GET /api/v1/inbox?peer=&wait=&lease=`
  long-polls one message and returns it **leased**, so a NAT-bound, firewall-bound,
  or API-only peer never needs an inbound port.
- **At-least-once with a lease.** A message whose lease (`inboxLeaseMs`, default
  60 s) expires is offered again, so a peer that dies mid-answer loses nothing.
  Answering twice is harmless: the reply route reports `duplicate: true`.
- **`bridge.mjs --inbox`.** Pull mode for the peer bridge: no listener for work,
  long-poll the inbox, answer with the same command contract. `--sse` additionally
  follows the hub's event stream, aborting the pending long-poll the instant
  something is queued for that peer.
- **A local console for the peer.** Both bridge modes serve a self-contained page
  at `http://127.0.0.1:<port>/` showing the exchange — hub → peer, peer → hub —
  plus `/state` as JSON and `/health` counters. This is the "conversation view"
  on the peer side: no plugin or client UI can be injected from the hub, so the
  peer renders its own.

### Changed

- `cells_dispatch` no longer excludes peers without a callback URL; they are
  dispatched to through their inbox.
- Peer views report `delivery: "callback" | "inbox"`, and `available` counts
  queued dispatches as open.
- `isOpen()` treats a dispatch as open while it is `queued` or `sent`, which is
  what lets progress, results, and the per-peer limit work in both modes.

## [1.4.0] — 2026-12-01

Peers that can actually answer: the bridge.

### Added

- **`peer/bridge.mjs`** — a zero-dependency bridge that makes a machine
  dispatchable: it opens a callback endpoint, registers itself with the hub,
  validates the dispatch, runs a command (or an in-process module), reports
  progress, and posts the answer back. The command contract is one environment
  variable and stdout: `CELLS_PROMPT` in, answer out, non-zero exit means
  failure. Stdout and stderr are captured through files, not pipes.
- **`peer/adapters/{openai,anthropic,gemini}.mjs`** — model API adapters for
  OpenAI-compatible endpoints (including DeepSeek and gateways), Anthropic
  Messages, and Google Gemini.
- **`peer/README.md`** — how to run the scanner and the bridge, the full flag
  table, and the security notes for a process that spends API quota.
- The bridge's HTTP endpoint reports `GET /health` with its counters.

### Changed

- Outbound dispatches carry a `progressUrl`, so a receiver can report progress
  without guessing the route.
- New `dispatchSecret` setting: when set, dispatches carry
  `X-Cells-Dispatch-Token`, which a bridge started with `--token` requires. This
  is the one place a shared secret earns its keep — a bridge spends real money.

## [1.3.0] — 2026-12-01

Know who can take the work, and give each peer exactly one task.

### Added

- **A peer roster with both halves of the truth.** `cells_peers` (agent and MCP)
  and `GET /api/v1/peers` now return each peer's *declared* capabilities and
  description together with what the hub *measured*: dispatches taken, answered,
  failed, still running, average answer latency, and last answer time. The
  measured half comes from the hub's own dispatch records, so a peer cannot
  inflate it.
- **`available` and `maxOpenDispatchesPerPeer`.** A peer is available when it has
  a callback URL and fewer than the limit (default 1, configurable 1–10)
  dispatches running.
- **Selection modes on `cells_dispatch`.** `target` accepts a peer, `all`, or
  `idle`; `targets` takes an explicit list; `capabilities` narrows `all`/`idle`
  to peers declaring a matching label. Selected peers are dispatched in parallel,
  one task each.
- **Refusals are reported, not swallowed.** A busy peer appears in the result's
  `skipped` list with the reason; if nobody can be selected the call fails with
  those reasons attached.

### Changed

- `cells_status` now lists peers with their availability instead of a bare
  `[callback]` marker.

## [1.2.0] — 2026-12-01

Collaboration that completes on its own instead of waiting for the next prompt.

### Added

- **`cells_dispatch` waits for late answers.** `waitSeconds` (0–300, default
  `dispatchWaitSeconds`) keeps one tool call waiting after the peer accepts the
  task, so "dispatch and collect the result" is a single call. A peer that answers
  synchronously still returns in the same call, and every dispatch view now
  carries its `progress`.
- **Dispatch answers wake the hub by default.** `wakeOnDispatchResult` (default
  `true`) turns an unattended answer into a follow-up turn; set it `false` to keep
  the old inject-only behavior. A caller that is already waiting for that dispatch
  is never woken twice.
- `lib/store.js` exports `lastActivityOf` and `isTaskStale` so the timeout policy
  is testable on its own.

### Changed

- **Task timeout is measured from the last activity, not from delivery.** Every
  `cells_task_progress` update resets the clock, so a long job that keeps
  reporting itself alive is no longer killed mid-work.
- **`taskTimeoutMs` default is now 30 minutes** (was 10), because multi-model
  collaborations routinely exceed ten minutes.
- The wake-up message for a peer task now tells the hub agent that it may split
  the work with `cells_dispatch`, that progress updates extend the budget, and
  that produced files should be shared and attached to the reply.

## [1.1.0] — 2026-12-01

Files, progress, and results — the parts a text-only channel could not carry.

### Added

- **Binary file transfer in both directions.** Peers upload bytes with
  `POST /api/v1/files` and download with `GET /api/v1/files/{id}`; MCP peers use
  `cells_file_upload` for small files and `cells_file_get` for a download URL.
  Blobs are content-addressed in the plugin's private directory, and identical
  content collapses onto one blob.
- **Workspace-confined file tools.** `cells_files` lists the store, shares a file
  from the calling session's workspace, and takes a peer upload back into it.
  Anything that resolves outside that workspace — symlinks included — is refused,
  because the Host process itself is not sandboxed.
- **Task progress.** Tasks carry `progress` (`stage`, `percent`, `note`, `at`)
  plus a bounded history; `cells_task_progress` reports it, and peers see it in
  `cells_task_result` and on the progress board.
- **Progress board and results.** `GET /api/v1/progress` (also `cells_progress`)
  shows what is running and how far it has got; `GET /api/v1/results` lists
  settled work with its attachments and every upload that belongs to no task.
- **Event stream.** `GET /api/v1/events` serves SSE with resumable sequence
  numbers for `board`, `task`, `progress`, `file`, and `dispatch` events, a
  `reset` when a caller falls behind the ring, and a keepalive comment.
- **Reverse-side progress.** A peer working on a dispatch can report progress with
  `POST /api/v1/dispatches/{id}/progress`; it shows up on the board.
- `lib/version.js` is the single runtime source of the plugin version.

### Changed

- Task responses (REST and MCP) gained `progress`, `progressHistory`, and
  `files`; `cells_task_reply` accepts `files` to hand results back.
- `*Ms` settings may now reach 30 days and `*Bytes` settings 10 GiB, so the file
  retention and quota keys are expressible at all.

### Fixed

- An oversized request no longer kills the connection before its `413` is
  written; the response is sent with `Connection: close`.
- SSE flushes its headers and an opening comment immediately, so a peer that
  waits for the response before triggering work cannot deadlock.

## [1.0.0] — 2026-12-01

Initial release.

### Added

- Host plugin that serves one HTTP carrier on port 45871: a JSON REST surface
  plus an MCP Streamable HTTP endpoint, both on the same listener.
- UDP discovery on port 45872: a JSON beacon every 2 s plus replies to the
  literal probe text, so another program on the network finds the hub without
  knowing its address.
- Shared board with monotonic sequence numbers, bounded ring storage, and
  `notify` for asking the hub agent to look now.
- Peer tasks: queue, one-at-a-time delivery into a bound session, long-poll
  results on both transports, and explicit answers via `cells_task_reply`.
- Reverse dispatch: peers register a callback URL, the hub agent posts work to
  it, and a peer may answer in the response or later through a reply URL.
- Six model-facing tools: `cells_status`, `cells_bind`, `cells_board`,
  `cells_tasks`, `cells_task_reply`, `cells_dispatch`.
- Six MCP tools for peers: `cells_info`, `cells_board_read`,
  `cells_board_post`, `cells_task_submit`, `cells_task_result`,
  `cells_peer_register`.
- `peer/discover.mjs`: a zero-dependency scanner that prints ready-to-paste
  MCP client configuration for Claude Code, Cursor, and DeepSeek Harness.
- Settings in `<DSH_HOME>/dsh-cells-interlinked/config.json` (created with
  defaults on first start) and durable state in `state.json`.
- Two test suites: `test/smoke.mjs` for the wire contracts and
  `test/host.mjs` for plugin assembly and the task round trip.

### Safety

- No authentication by design, documented as a deployment choice: rate limit
  per source address, request-body cap, bounded text fields, bounded queues,
  per-task timeout, and serialized delivery.
- Every peer-originated string enters a session wrapped in an explicit
  untrusted-content boundary.

### Fixed

- A reload cannot leave a second live hub behind: the plugin owns one
  process-wide instance slot, stops the previous instance before claiming the
  ports, and registers its cleanup through `ctx.effect`.
- The discovery beacon stays silent while the HTTP listener is not bound, so
  peers are never sent to a dead endpoint.
- Discovery results are collapsed per instance with the best-ranked address,
  instead of one entry per network interface of the same host.
- A missing query parameter no longer coerces to `0` and turns a long poll
  into an immediate reply.
