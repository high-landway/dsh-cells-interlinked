/**
 * The six model-facing tools that let the hub agent operate the collaboration:
 * status, session binding, the shared board, the peer task queue, answering a
 * task, and dispatching work back to a registered peer. The plugin registers
 * plain `ToolDefinition` objects, so it needs no import from a Harness package.
 */

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

import { BadRequest, clampInt, clampText, resolveExistingInside, resolveForWriteInside } from './util.js'
import { dispatchToPeers } from './dispatch.js'

/** Output schema shared by these tools: a JSON object the renderer summarizes. */
const OUTPUT = { type: 'object', properties: {}, additionalProperties: true }

/** Media types for the extensions peers exchange most often. */
const MEDIA_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  json: 'application/json',
  md: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  zip: 'application/zip',
}

/**
 * Guess a media type from a file name.
 * @param {string} name - display name.
 * @returns {string} the media type.
 */
function mediaTypeOf(name) {
  const extension = String(name).split('.').pop()?.toLowerCase() ?? ''
  return MEDIA_TYPES[extension] ?? 'application/octet-stream'
}

/**
 * Build one registry-ready tool definition.
 * @param {object} options - definition.
 * @returns {object} the definition.
 */
function tool({ name, description, properties = {}, required = [], render, execute }) {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{ type: 'text', text: render(value) }],
    },
    async execute(args, exec) {
      return execute(args ?? {}, exec)
    },
  }
}

/**
 * Shorten text for one-line status rendering.
 * @param {unknown} value - candidate.
 * @param {number} max - maximum length.
 * @returns {string} display text.
 */
function brief(value, max) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Render the hub status value.
 * @param {object} value - status value.
 * @returns {string} model-facing text.
 */
function renderStatus(value) {
  const lines = []
  const localOnly = value.endpoints.exposure === 'localhost'
  const endpoint = value.endpoints.http[0] ?? '(no LAN address detected)'
  lines.push(`${localOnly ? 'Local-only hub' : 'LAN hub'}: ${value.name} on ${value.host}`)
  lines.push(`  HTTP + MCP: ${endpoint} (listener ${value.server.started ? 'running' : `not running${value.server.error ? `: ${value.server.error}` : ''}`})`)
  if (value.endpoints.http.length > 1) lines.push(`  also reachable at: ${value.endpoints.http.slice(1).join(', ')}`)
  lines.push(`  MCP endpoint: ${value.endpoints.mcp}`)
  if (typeof value.endpoints.view === 'string' && value.endpoints.view.length > 0) {
    lines.push(`  overview page: ${value.endpoints.view} (read-only: peers, dispatches, changes, board)`)
  }
  if (localOnly) {
    lines.push('  exposure: localhost only — peers on other machines cannot connect; set bindAddress to 0.0.0.0 to serve the network')
  }
  const discovery = value.discovery
  const discoveryState = discovery.beaconing === true
    ? 'beaconing'
    : discovery.started === true
      ? `not advertising (${localOnly ? 'local-only bind' : 'the HTTP listener is not ready'})`
      : `inactive${discovery.error ? ` (${discovery.error})` : ''}`
  lines.push(`  discovery: udp/${discovery.port} ${discoveryState}`)
  lines.push(`Hub session: ${value.hub.bound === null ? 'unbound — call cells_bind in the session that should answer peers' : `${value.hub.bound} (${value.hub.live ? 'live' : 'not running'})`}`)
  lines.push(`Peers (${value.peers.length}): ${value.peers.length === 0 ? 'none registered' : value.peers.slice(0, 8).map(peer => `${peer.name}${peer.callbackUrl === null ? ' [no callback]' : peer.available === true ? ' [idle]' : ` [${peer.stats?.open ?? 0} running]`}`).join(', ')}`)
  lines.push(`Tasks: ${value.counts.tasks.queued} queued, ${value.counts.tasks.delivered} in progress, ${value.counts.tasks.settled} settled (${value.counts.tasks.total} total)`)
  lines.push(`Files: ${value.counts.files?.count ?? 0} stored (${value.counts.files?.bytes ?? 0} bytes)`)
  lines.push(`Board: ${value.counts.board.count} messages buffered, last #${value.counts.board.lastSeq}`)
  lines.push(`Authentication: none. Any host that can reach the port can submit tasks.`)
  lines.push(`Settings: ${value.configPath}`)
  return lines.join('\n')
}

/**
 * Render a board page or a posted message.
 * @param {object} value - board value.
 * @returns {string} model-facing text.
 */
function renderBoard(value) {
  if (value.message !== undefined) {
    return `Posted board message #${value.message.seq} as "${value.message.from.name}".`
  }
  const { messages, lastSeq } = value
  if (messages.length === 0) return `No board messages after #${value.since ?? 0}; last sequence is #${lastSeq}.`
  const lines = messages.map(message => `#${message.seq} [${message.kind}] ${message.from.name}: ${brief(message.text, 400)}`)
  lines.push(`(${messages.length} message(s); last sequence #${lastSeq})`)
  return lines.join('\n')
}

/**
 * Render a task list.
 * @param {object} value - tasks value.
 * @returns {string} model-facing text.
 */
function renderTasks(value) {
  const tasks = value.tasks ?? []
  if (tasks.length === 0) return 'No peer tasks match.'
  return tasks.map(task => {
    const head = `${task.id} [${task.status}] from ${task.from.name}: ${brief(task.prompt, 160)}`
    const progress = task.progress === null || task.progress === undefined
      ? ''
      : `\n    progress: ${task.progress.stage}${task.progress.percent === null ? '' : ` ${task.progress.percent}%`}${task.progress.note ? ` — ${brief(task.progress.note, 160)}` : ''}`
    const files = Array.isArray(task.files) && task.files.length > 0
      ? `\n    files: ${task.files.map(file => `${file.id} ${file.name} (${file.size}B)`).join(', ')}`
      : ''
    const answer = task.answer === null ? '' : `\n    answer: ${brief(task.answer, 300)}`
    const note = task.note === null ? '' : `\n    note: ${task.note}`
    return head + progress + files + answer + note
  }).join('\n')
}

/**
 * Render one answered task.
 * @param {object} value - reply value.
 * @returns {string} model-facing text.
 */
function renderReply(value) {
  const task = value.task
  if (task === undefined) return 'That task no longer exists.'
  const line = `Task ${task.id} is ${task.status}; the peer waiter was released.`
  return value.nextDelivery?.delivered === true ? `${line} Next queued task ${value.nextDelivery.taskId} was handed to the session.` : line
}

/**
 * Render the peer roster.
 * @param {object} value - peers value.
 * @returns {string} model-facing text.
 */
function renderPeers(value) {
  const peers = value.peers ?? []
  if (peers.length === 0) {
    return 'No peer has registered yet, so there is nobody to dispatch to. A peer registers itself with POST /api/v1/peers or cells_peer_register.'
  }
  const maxOpen = value.maxOpenDispatchesPerPeer ?? 1
  return peers.map(peer => {
    const stats = peer.stats ?? {}
    const state = peer.stale === true
      ? `stale, last heard ${peer.seenSecondsAgo === null || peer.seenSecondsAgo === undefined ? 'never' : `${peer.seenSecondsAgo}s`} ago`
      : peer.callbackUrl === null
        ? 'no callback, takes work from its inbox'
        : peer.available === true
          ? 'available'
          : `${stats.open ?? 0}/${maxOpen} running`
    const declared = (peer.capabilities ?? []).length > 0 ? peer.capabilities.join(', ') : 'declares no capabilities'
    const record = (stats.dispatches ?? 0) === 0
      ? 'no dispatches yet'
      : `${stats.answered ?? 0} answered, ${stats.failed ?? 0} failed, ${stats.notified ?? 0} notified, avg ${stats.avgLatencyMs === null || stats.avgLatencyMs === undefined ? '—' : `${Math.round(stats.avgLatencyMs / 1000)}s`}`
    const lines = [`${peer.name} [${state}] ${declared}`]
    if (peer.description !== null && peer.description !== undefined) lines.push(`    about: ${brief(peer.description, 300)}`)
    lines.push(`    record: ${record}${stats.lastAnswerAt ? `; last answer ${new Date(stats.lastAnswerAt).toISOString()}` : ''}`)
    if (peer.lastError !== null && peer.lastError !== undefined) lines.push(`    last failure: ${brief(peer.lastError.message, 200)} (${new Date(peer.lastError.at).toISOString()})`)
    return lines.join('\n')
  }).join('\n')
}

/**
 * Render dispatch results.
 * @param {object} value - dispatch value.
 * @returns {string} model-facing text.
 */
function renderDispatch(value) {
  const dispatches = value.dispatches ?? []
  const skipped = value.skipped ?? []
  if (dispatches.length === 0 && skipped.length === 0) return 'No dispatch was created.'
  const lines = dispatches.map(item => `${item.id} → ${item.peerName}: ${item.status}${item.answer ? ` — ${brief(item.answer, 240)}` : ''}${item.note ? ` (${item.note})` : ''}${Array.isArray(item.files) && item.files.length > 0 ? `\n    files: ${item.files.map(file => `${file.id} ${file.name} (${file.size}B)`).join(', ')}` : ''}`)
  for (const item of skipped) lines.push(`skipped ${item.peer}: ${item.reason}`)
  const waitedMs = Number(value.waitedMs ?? 0)
  const pending = dispatches.filter(item => item.status === 'sent').length
  if (waitedMs > 0 && pending > 0) {
    lines.push(`${pending} dispatch(es) were still running after ${Math.round(waitedMs / 1000)}s; an answer that arrives later wakes this session by itself.`)
  }
  return lines.join('\n')
}

/**
 * Render the file tool outcome.
 * @param {object} value - tool value.
 * @returns {string} model-facing text.
 */
function renderFiles(value) {
  if (value.saved !== undefined) {
    return `Took ${value.saved.name} (${value.saved.size} bytes) into ${value.saved.path}.`
  }
  if (value.file !== undefined) {
    return `Shared ${value.file.name} (${value.file.size} bytes) as ${value.file.id}; peers can fetch it with cells_file_get.`
  }
  const files = value.files ?? []
  const summary = value.summary ?? { count: files.length, bytes: 0 }
  if (files.length === 0) return `No files stored (${summary.count} records, ${summary.bytes} bytes).`
  return files
    .map(file => `${file.id}  ${file.name}  ${file.size}B  ${file.mediaType}${file.taskId === null ? '' : `  [task ${file.taskId}]`}`)
    .join('\n')
}

/**
 * Render the change log.
 * @param {object} value - changes value.
 * @returns {string} model-facing text.
 */
function renderChanges(value) {
  const changes = value.changes ?? []
  if (changes.length === 0) return 'No peer change has been recorded yet.'
  return changes.map(change => {
    const lines = [
      `${change.id} ← ${change.peerName}${change.dispatchId === null ? '' : ` (${change.dispatchId})`}: `
      + `${change.summary.files} file(s), +${change.summary.added}/-${change.summary.removed}, `
      + `${change.summary.applied} applied, ${change.summary.conflicts} conflict(s)`,
    ]
    for (const file of change.files) {
      lines.push(`    ${file.status.padEnd(9)} ${file.path} (+${file.added}/-${file.removed})${file.reason === null ? '' : ` — ${file.reason}`}`)
      if (value.full === true && typeof file.diff === 'string' && file.diff.length > 0) {
        for (const line of file.diff.split('\n')) {
          if (line.length > 0) lines.push(`        ${line}`)
        }
      }
    }
    return lines.join('\n')
  }).join('\n')
}

/**
 * Render notification outcomes.
 * @param {object} value - dispatch value.
 * @returns {string} model-facing text.
 */
function renderNotify(value) {
  const dispatches = value.dispatches ?? []
  const skipped = value.skipped ?? []
  if (dispatches.length === 0 && skipped.length === 0) return 'No peer was notified.'
  const lines = dispatches.map(item => `${item.peerName}: ${item.status === 'noted' ? 'notified' : item.status}${item.note === null || item.note === undefined ? '' : ` (${item.note})`}`)
  for (const item of skipped) lines.push(`skipped ${item.peer}: ${item.reason}`)
  return lines.join('\n')
}

/**
 * Register the hub tools on the plugin context.
 * @param {{ ctx: object, store: object, hub: object, collab: object, config: object, describe: () => object, pump: () => object, configPath: string, log?: object }} options - wiring.
 * @returns {() => void} the combined disposer.
 */
export function registerTools({ ctx, store, hub, collab, config, describe, pump, configPath, workspaceOf, log }) {  const disposers = []

  disposers.push(ctx.tools.register(tool({
    name: 'cells_status',
    description: 'Report the LAN collaboration hub: the endpoint URLs to hand to other agents, whether the listener and discovery beacon are running, which session is bound to answer peer tasks, registered peers, task counts, and the board position. Call this first, and before telling anyone how to connect.',
    render: renderStatus,
    execute() {
      const snapshot = store.snapshot()
      const descriptor = describe()
      return {
        name: descriptor.name,
        host: descriptor.host,
        instanceId: descriptor.instanceId,
        endpoints: descriptor.endpoints,
        discovery: descriptor.discovery,
        server: descriptor.server,
        hub: descriptor.hub,
        peers: collab.peers().peers,
        counts: {
          tasks: snapshot.tasks,
          board: snapshot.board,
          dispatches: snapshot.dispatches,
          files: snapshot.files,
          changes: snapshot.changes,
        },
        configPath,
      }
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_bind',
    description: 'Choose which session answers peer tasks. `bind` makes the calling session the hub, so peer tasks arrive here as work to do; `clear` unbinds it, leaving tasks queued until a session is bound again.',
    properties: {
      action: { type: 'string', enum: ['bind', 'clear'], description: 'bind this session as the hub, or clear the binding.' },
    },
    required: ['action'],
    render: value => (value.bound === null
      ? 'The hub session binding is cleared; peer tasks now wait in the queue.'
      : `This session (${value.bound}) now answers peer tasks; it is ${value.live ? 'live' : 'not running'}.`),
    execute(args, exec) {
      if (args.action === 'clear') {
        hub.bind(null)
      } else {
        const sessionId = exec?.agent?.session?.id
        if (typeof sessionId !== 'string') throw new Error('cells_bind must be called by an agent session')
        hub.bind(sessionId)
        pump()
      }
      const state = hub.state()
      return { bound: state.bound, live: state.live }
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_board',
    description: 'Read or post on the shared board that peer agents use to leave notes. Use `read` to catch up on peer messages (pass the previous `lastSeq` as `since`), and `post` to reply or announce something; `notify` wakes the hub session for a peer message, which peers control, not this tool.',
    properties: {
      action: { type: 'string', enum: ['read', 'post'], description: 'read the board, or post one message.' },
      since: { type: 'integer', description: 'read: return messages with a sequence number greater than this.', minimum: 0 },
      limit: { type: 'integer', description: 'read: maximum messages to return, 1-200. Defaults to 50.', minimum: 1, maximum: 200 },
      text: { type: 'string', description: 'post: message body.' },
      replyTo: { type: 'integer', description: 'post: sequence number of the message being answered.', minimum: 0 },
    },
    required: ['action'],
    render: renderBoard,
    execute(args) {
      if (args.action === 'post') {
        const outcome = collab.boardPost({
          from: { name: 'main agent', remote: false },
          text: args.text,
          replyTo: clampInt(args.replyTo, 0, Number.MAX_SAFE_INTEGER, NaN) || null,
        })
        return { message: outcome.message }
      }
      const page = collab.boardRead({ since: args.since, limit: args.limit })
      return { ...page, since: clampInt(args.since, 0, Number.MAX_SAFE_INTEGER, 0) }
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_tasks',
    description: 'List peer-submitted tasks with their status, request text, and any answer. Filter by `queued`, `delivered`, `done`, `failed`, or `timeout` to find work that still needs an answer.',
    properties: {
      status: { type: 'string', description: 'Only return tasks in this status: queued, delivered, done, failed, timeout, or cancelled.' },
      limit: { type: 'integer', description: 'Maximum tasks to return, 1-200. Defaults to 50.', minimum: 1, maximum: 200 },
    },
    render: renderTasks,
    execute(args) {
      return collab.tasks({ status: args.status, limit: args.limit })
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_task_progress',
    description: 'Report how far a peer task has got, so the waiting peer and the shared progress board can follow it. Call it between steps: each update also extends the task timeout budget, and it records without waking anyone.',
    properties: {
      taskId: { type: 'string', description: 'Task identifier from cells_tasks or the wake-up message.' },
      stage: { type: 'string', description: 'Short label for the current step, such as "reading files".' },
      percent: { type: 'integer', description: 'Rough completion, 0-100. Omit when progress is not measurable.', minimum: 0, maximum: 100 },
      note: { type: 'string', description: 'One line of detail peers may see.' },
    },
    required: ['taskId', 'stage'],
    render: value => (value.task === undefined
      ? 'That task no longer exists.'
      : `Task ${value.task.id} progress: ${value.task.progress?.stage ?? 'unknown'}${value.task.progress?.percent === null || value.task.progress?.percent === undefined ? '' : ` ${value.task.progress.percent}%`}.`),
    execute(args) {
      return collab.taskProgress({
        id: clampText(args.taskId, 60),
        stage: clampText(args.stage, 120),
        percent: clampInt(args.percent, 0, 100, null),
        note: args.note,
      })
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_task_reply',
    description: 'Answer a peer task. The answer is returned to whichever peer is waiting and recorded on the board; answering releases the queue so the next peer task can be delivered to this session.',
    properties: {
      taskId: { type: 'string', description: 'Task identifier from cells_tasks or the wake-up message.' },
      answer: { type: 'string', description: 'What the peer should receive.' },
      status: { type: 'string', enum: ['done', 'failed'], description: 'Whether the task was completed or cannot be done. Defaults to done.' },
      note: { type: 'string', description: 'Short internal reason, kept on the task for this agent.' },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'File identifiers already stored on the hub to hand the peer as results.',
      },
    },
    required: ['taskId'],
    render: renderReply,
    execute(args) {
      const id = clampText(args.taskId, 60)
      const task = store.task(id)
      if (task === undefined) throw new Error(`unknown task "${id}"`)
      if (task.status === 'done' || task.status === 'failed' || task.status === 'timeout' || task.status === 'cancelled') {
        return { task: store.taskView(task), alreadySettled: true }
      }
      const answer = clampText(args.answer, config.maxAnswerChars)
      if (answer.length === 0 && args.status !== 'failed') throw new Error('answer is required when status is done')
      const settled = store.settleTask(id, {
        status: args.status === 'failed' ? 'failed' : 'done',
        answer,
        note: args.note,
        files: Array.isArray(args.files) ? args.files : undefined,
      })
      store.addMessage({ from: { name: 'main agent', remote: false }, kind: 'reply', text: answer || clampText(args.note, 400) })
      return { task: store.taskView(settled), nextDelivery: pump() }
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_files',
    description: 'Work with the hub file store: `list` what is stored, `share` a file from this session workspace so peers can download it, or `take` a peer upload into this session workspace. Sharing and taking always copy into or out of a private store; a path outside the workspace is refused, and nothing is served straight from a workspace path.',
    properties: {
      action: { type: 'string', enum: ['list', 'share', 'take'], description: 'list stored files, share a workspace file with peers, or take an upload into the workspace.' },
      path: { type: 'string', description: 'share: file path relative to the session workspace.' },
      fileId: { type: 'string', description: 'take: file identifier from list, a task, or a board note.' },
      dest: { type: 'string', description: 'take: destination relative to the session workspace. Defaults to .cells-inbox/<name>.' },
      note: { type: 'string', description: 'share: one line describing the file for peers.' },
      taskId: { type: 'string', description: 'share: attach the file to this task as a result.' },
      limit: { type: 'integer', description: 'list: maximum files to return, 1-200. Defaults to 50.', minimum: 1, maximum: 200 },
    },
    required: ['action'],
    render: renderFiles,
    async execute(args, exec) {
      const action = clampText(args.action, 20) || 'list'
      if (action === 'list') return collab.fileList({ limit: clampInt(args.limit, 1, 200, 50) })

      const root = workspaceOf?.(exec)
      if (typeof root !== 'string' || root.length === 0) {
        throw new BadRequest('this session has no known workspace directory, so files cannot be shared or taken')
      }

      if (action === 'share') {
        const requested = clampText(args.path, 400)
        const source = resolveExistingInside(root, requested)
        if (source === null) throw new BadRequest(`refusing to share "${requested}": it must be a file inside ${root}`)
        const info = await stat(source)
        if (!info.isFile()) throw new BadRequest(`"${requested}" is not a regular file`)
        if (info.size > config.maxFileBytes) throw new BadRequest(`file is larger than maxFileBytes (${config.maxFileBytes} bytes)`)
        const buffer = await readFile(source)
        const name = basename(source)
        return collab.filePut({
          buffer,
          name,
          path: requested,
          mediaType: mediaTypeOf(name),
          note: args.note,
          taskId: args.taskId,
          from: { name: 'main agent', remote: false },
        })
      }

      if (action === 'take') {
        const found = collab.fileGet({ id: args.fileId })
        if (found.found !== true) throw new BadRequest(`unknown file "${clampText(args.fileId, 40)}"`)
        const relative = clampText(args.dest, 400) || `.cells-inbox/${found.file.name}`
        const destination = resolveForWriteInside(root, relative)
        if (destination === null) throw new BadRequest(`refusing to write "${relative}": it must stay inside ${root}`)
        const buffer = await collab.readBlob(found.file.sha256)
        await mkdir(dirname(destination), { recursive: true })
        await writeFile(destination, buffer)
        collab.noteDownload(found.file.id)
        return { saved: { name: found.file.name, size: buffer.length, path: destination } }
      }

      throw new BadRequest(`unknown action "${action}"`)
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_peers',
    description: 'List the agents that registered with this hub: what each one declares it can do, and what the hub has observed — how many dispatches it has taken, how many it answered, failed or notified, the average answer latency, when it last answered, how long since it was last heard from (a silent peer is marked stale and is not offered as available), the reason its last dispatch failed, and whether it can take another task right now. Call it before choosing who should get work. With action "remove" and a name, forget a dead registration; its dispatch history is kept.',
    properties: {
      limit: { type: 'integer', description: 'Maximum peers to return, 1-200. Defaults to 50.', minimum: 1, maximum: 200 },
      action: { type: 'string', description: '`list` (default) or `remove` to drop a roster entry.', enum: ['list', 'remove'] },
      name: { type: 'string', description: 'With action "remove": the peer name or id to forget.' },
    },
    render: value => value.removed === true
      ? `Removed ${value.peer?.name ?? value.name ?? 'the peer'} from the roster. Its dispatch history is kept.`
      : renderPeers(value),
    execute(args) {
      if (args.action === 'remove') return collab.removePeer({ name: args.name })
      const roster = collab.peers()
      const limit = clampInt(args.limit, 1, 200, 50)
      return { ...roster, peers: roster.peers.slice(0, limit) }
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_notify',
    description: 'Push a message to peers without asking them for work: the peer shows it in its own console and acknowledges it as "noted". Use it for status updates, context, or a heads-up; use cells_dispatch when you need an answer or files back.',
    properties: {
      target: { type: 'string', description: 'A peer id or name, or `all`, or `idle`. Use this or `targets`, not both.' },
      targets: { type: 'array', items: { type: 'string' }, description: 'An explicit list of peer ids and names.' },
      capabilities: { type: 'array', items: { type: 'string' }, description: 'With `all` or `idle`: only peers declaring at least one of these labels.' },
      text: { type: 'string', description: 'The message the peer should display.' },
      waitSeconds: { type: 'integer', description: 'How long to wait for the acknowledgement, 0-300. Defaults to the configured dispatch wait.', minimum: 0, maximum: 300 },
    },
    required: ['text'],
    render: renderNotify,
    async execute(args, exec) {
      const descriptor = describe()
      return dispatchToPeers({
        store,
        config,
        log,
        replyBase: descriptor.endpoints.api,
        target: args.target === undefined || args.target === null ? undefined : clampText(args.target, 80),
        targets: Array.isArray(args.targets) ? args.targets.map(item => clampText(item, 80)).filter(Boolean) : undefined,
        capabilities: Array.isArray(args.capabilities) ? args.capabilities : undefined,
        prompt: args.text,
        kind: 'notify',
        waitSeconds: args.waitSeconds,
        from: { name: 'main agent', session: exec?.agent?.session?.id ?? null, remote: false },
      })
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_changes',
    description: 'Show what each peer changed and whether it landed. For every recorded change: which peer, which dispatch, and per file the path, added/removed line counts, whether it was applied to the workspace or refused as a conflict (with the reason), and the unified diff. Use it to attribute work and to see why a peer\'s file was not written.',
    properties: {
      limit: { type: 'integer', description: 'Maximum change records, newest last. Defaults to 20.', minimum: 1, maximum: 200 },
      dispatchId: { type: 'string', description: 'Only changes produced by this dispatch.' },
      full: { type: 'boolean', description: 'Include the stored diff text for each file. Defaults to a summary.' },
    },
    render: renderChanges,
    execute(args) {
      return {
        changes: store.listChanges({
          limit: clampInt(args.limit, 1, 200, 20),
          dispatchId: clampText(args.dispatchId, 60) || undefined,
        }),
        full: args.full === true,
      }
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_dispatch',
    description: 'Send work to registered peers. Choose them with `target` (a peer id or name, or `all`, or `idle` for peers with nothing running) or with `targets` (an explicit list); add `capabilities` to narrow `all`/`idle` to peers that declare a matching label. A peer with a callback URL receives the message; one without receives it through its inbox and pulls it when it polls. Each peer takes at most maxOpenDispatchesPerPeer tasks at once — a busy peer is skipped and reported instead of queued. The call waits up to `waitSeconds` for late answers, and an answer that arrives later wakes this session by itself. Use it only for peers you registered and trust with the request text.',
    properties: {
      target: { type: 'string', description: 'A peer id or name, or `all`, or `idle`. Use this or `targets`, not both.' },
      targets: { type: 'array', items: { type: 'string' }, description: 'An explicit list of peer ids and names. Names are taken literally; `capabilities` does not filter this list.' },
      capabilities: { type: 'array', items: { type: 'string' }, description: 'With `all` or `idle`: only peers declaring at least one of these labels.' },
      files: { type: 'array', items: { type: 'string' }, description: 'File identifiers already stored on the hub (from cells_files share or a peer upload) to hand to the peer with the task.' },
      prompt: { type: 'string', description: 'What the peers should do.' },
      waitMs: { type: 'integer', description: 'How long each outbound POST waits for a synchronous answer, 1000-60000. Defaults to the configured dispatch budget.', minimum: 1000, maximum: 60000 },
      waitSeconds: { type: 'integer', description: 'How long this call then waits for late answers, 0-300. Defaults to the configured dispatch wait; 0 returns as soon as the peers accept.', minimum: 0, maximum: 300 },
    },
    required: ['prompt'],
    render: renderDispatch,
    async execute(args, exec) {
      const descriptor = describe()
      return dispatchToPeers({
        store,
        config,
        log,
        replyBase: descriptor.endpoints.api,
        target: args.target === undefined || args.target === null ? undefined : clampText(args.target, 80),
        targets: Array.isArray(args.targets) ? args.targets.map(item => clampText(item, 80)).filter(Boolean) : undefined,
        capabilities: Array.isArray(args.capabilities) ? args.capabilities : undefined,
        files: Array.isArray(args.files) ? args.files : undefined,
        prompt: args.prompt,
        waitMs: args.waitMs,
        waitSeconds: args.waitSeconds,
        from: { name: 'main agent', session: exec?.agent?.session?.id ?? null, remote: false },
      })
    },
  })))

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (error) {
        log?.warn?.(`tool disposer failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
}
