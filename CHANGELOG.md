# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
