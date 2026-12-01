/**
 * The six model-facing tools that let the hub agent operate the collaboration:
 * status, session binding, the shared board, the peer task queue, answering a
 * task, and dispatching work back to a registered peer. The plugin registers
 * plain `ToolDefinition` objects, so it needs no import from a Harness package.
 */

import { clampInt, clampText } from './util.js'
import { dispatchToPeers } from './dispatch.js'

/** Output schema shared by these tools: a JSON object the renderer summarizes. */
const OUTPUT = { type: 'object', properties: {}, additionalProperties: true }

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
  lines.push(`Peers (${value.peers.length}): ${value.peers.length === 0 ? 'none registered' : value.peers.slice(0, 8).map(peer => `${peer.name}${peer.callbackUrl ? ' [callback]' : ''}`).join(', ')}`)
  lines.push(`Tasks: ${value.counts.tasks.queued} queued, ${value.counts.tasks.delivered} in progress, ${value.counts.tasks.settled} settled (${value.counts.tasks.total} total)`)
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
    const answer = task.answer === null ? '' : `\n    answer: ${brief(task.answer, 300)}`
    const note = task.note === null ? '' : `\n    note: ${task.note}`
    return head + answer + note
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
 * Render dispatch results.
 * @param {object} value - dispatch value.
 * @returns {string} model-facing text.
 */
function renderDispatch(value) {
  const dispatches = value.dispatches ?? []
  if (dispatches.length === 0) return 'No dispatch was created.'
  return dispatches.map(item => `${item.id} → ${item.peerName}: ${item.status}${item.answer ? ` — ${brief(item.answer, 240)}` : ''}${item.note ? ` (${item.note})` : ''}`).join('\n')
}

/**
 * Register the hub tools on the plugin context.
 * @param {{ ctx: object, store: object, hub: object, collab: object, config: object, describe: () => object, pump: () => object, configPath: string, log?: object }} options - wiring.
 * @returns {() => void} the combined disposer.
 */
export function registerTools({ ctx, store, hub, collab, config, describe, pump, configPath, log }) {
  const disposers = []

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
        peers: store.listPeers(),
        counts: { tasks: snapshot.tasks, board: snapshot.board, dispatches: snapshot.dispatches },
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
    name: 'cells_task_reply',
    description: 'Answer a peer task. The answer is returned to whichever peer is waiting and recorded on the board; answering releases the queue so the next peer task can be delivered to this session.',
    properties: {
      taskId: { type: 'string', description: 'Task identifier from cells_tasks or the wake-up message.' },
      answer: { type: 'string', description: 'What the peer should receive.' },
      status: { type: 'string', enum: ['done', 'failed'], description: 'Whether the task was completed or cannot be done. Defaults to done.' },
      note: { type: 'string', description: 'Short internal reason, kept on the task for this agent.' },
    },
    required: ['taskId'],
    render: renderReply,
    execute(args) {
      const id = clampText(args.taskId, 60)
      const task = store.task(id)
      if (task === undefined) throw new Error(`unknown task "${id}"`)
      if (task.status === 'done' || task.status === 'failed' || task.status === 'timeout' || task.status === 'cancelled') {
        return { task, alreadySettled: true }
      }
      const answer = clampText(args.answer, config.maxAnswerChars)
      if (answer.length === 0 && args.status !== 'failed') throw new Error('answer is required when status is done')
      const settled = store.settleTask(id, {
        status: args.status === 'failed' ? 'failed' : 'done',
        answer,
        note: args.note,
      })
      store.addMessage({ from: { name: 'main agent', remote: false }, kind: 'reply', text: answer || clampText(args.note, 400) })
      return { task: settled, nextDelivery: pump() }
    },
  })))

  disposers.push(ctx.tools.register(tool({
    name: 'cells_dispatch',
    description: 'Send work to a registered peer. The peer receives a POST at its callback URL and may answer in that response or later; `all` fans out to every peer that registered a callback. Use it only for peers you registered and trust with the request text.',
    properties: {
      target: { type: 'string', description: 'A peer id or name from cells_status, or `all`.' },
      prompt: { type: 'string', description: 'What the peer should do.' },
      waitMs: { type: 'integer', description: 'How long to wait for a synchronous answer, 1000-60000. Defaults to the configured dispatch budget.', minimum: 1000, maximum: 60000 },
    },
    required: ['target', 'prompt'],
    render: renderDispatch,
    async execute(args, exec) {
      const descriptor = describe()
      return dispatchToPeers({
        store,
        hub,
        config,
        log,
        replyBase: descriptor.endpoints.api,
        target: args.target,
        prompt: args.prompt,
        waitMs: args.waitMs,
        from: { name: 'main agent', session: exec.sessionId ?? null, remote: false },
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
