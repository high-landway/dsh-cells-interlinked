/**
 * In-memory collaboration state with throttled JSON persistence: the shared
 * board, peer-submitted tasks and their waiters, registered peers, and dispatch
 * records. All peer input is bounded here, at the single ingest point, so every
 * reader downstream sees normalized values.
 */

import { BadRequest, clampInt, clampText, now, readJsonSafe, safeMediaType, safeName, shortId, writeJsonAtomic } from './util.js'

/** Statuses after which a task accepts no further transition. */
const TERMINAL = new Set(['done', 'failed', 'timeout', 'cancelled'])

/**
 * The last moment a task showed activity: its latest progress update, else when
 * it was handed over, else when it was submitted.
 * @param {object} task - stored task.
 * @returns {number} epoch milliseconds.
 */
export function lastActivityOf(task) {
  return task?.progress?.at ?? task?.deliveredAt ?? task?.at ?? 0
}

/**
 * Whether a delivered task has gone quiet past its budget. Progress updates
 * therefore extend the budget instead of being ignored.
 * @param {object} task - stored task.
 * @param {number} stamp - current epoch milliseconds.
 * @param {number} timeoutMs - budget since the last activity.
 * @returns {boolean} whether it should be settled as timed out.
 */
export function isTaskStale(task, stamp, timeoutMs) {
  return stamp - lastActivityOf(task) > timeoutMs
}

/**
 * Normalize the `from` attribution of a peer-originated record.
 * @param {Record<string, unknown> | undefined} from - candidate attribution.
 * @returns {{ name: string, peerId: string | null, address: string | null, remote: boolean }} bounded attribution.
 */
function normalizeFrom(from) {
  const source = from !== null && typeof from === 'object' ? from : {}
  return {
    name: clampText(source.name, 80) || 'unknown peer',
    peerId: clampText(source.peerId, 40) || null,
    address: clampText(source.address, 64) || null,
    remote: source.remote === true,
  }
}

/**
 * Accept only an absolute http(s) callback URL.
 * @param {unknown} value - candidate URL.
 * @returns {string | null} normalized URL or null.
 */
function normalizeCallbackUrl(value) {
  const text = clampText(value, 512)
  if (text.length === 0) return null
  try {
    const url = new URL(text)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

export class Store {
  /**
   * @param {object} options - construction options.
   * @param {string} options.persistPath - absolute path of the state document.
   * @param {object} options.limits - bounded sizes.
   * @param {{ publish: (type: string, data: unknown) => object }} [options.events] - event bus.
   * @param {{ warn?: (message: string) => void }} [options.log] - diagnostic sink.
   */
  constructor({ persistPath, limits, events, log }) {
    this.persistPath = persistPath
    this.log = log
    this.events = events
    this.limits = {
      board: limits.board,
      pendingTasks: limits.pendingTasks,
      messageChars: limits.messageChars,
      promptChars: limits.promptChars,
      answerChars: limits.answerChars,
      tasksKept: 400,
      peersKept: 64,
      dispatchesKept: 100,
      filesKept: 400,
      changesKept: 200,
      progressKept: 20,
      flushDelayMs: 600,
    }
    this.instanceId = shortId('hub-')
    this.startedAt = now()
    this.hubSessionId = null
    this.seq = 0
    this.board = []
    this.tasks = new Map()
    this.peers = new Map()
    this.dispatches = new Map()
    this.files = new Map()
    this.changes = new Map()
    this.waiters = new Map()
    this.dispatchWaiters = new Map()
    this.inboxWaiters = new Map()
    this.flushTimer = null
    this.load()
  }

  /** Restore a previous document, tolerating a truncated or foreign one. */
  load() {
    const stored = readJsonSafe(this.persistPath, null)
    if (stored === null || typeof stored !== 'object' || stored.v !== 1) return
    this.instanceId = clampText(stored.instanceId, 40) || this.instanceId
    this.startedAt = Number.isFinite(stored.startedAt) ? stored.startedAt : this.startedAt
    this.hubSessionId = clampText(stored.hubSessionId, 60) || null
    this.seq = Number.isFinite(stored.seq) ? stored.seq : 0
    if (Array.isArray(stored.board)) this.board = stored.board.slice(-this.limits.board)
    if (Array.isArray(stored.tasks)) {
      for (const task of stored.tasks.slice(-this.limits.tasksKept)) {
        if (task !== null && typeof task === 'object' && typeof task.id === 'string') {
          // A task that was in flight when the process stopped can never reach
          // its waiters again; record that plainly instead of stalling forever.
          if (!TERMINAL.has(task.status) && task.status !== 'queued') {
            task.status = 'timeout'
            task.note = 'hub restarted before this task was answered'
            task.settledAt = task.settledAt ?? now()
          }
          if (Array.isArray(task.files) === false) task.files = []
          if (Array.isArray(task.progressHistory) === false) task.progressHistory = []
          if (task.progress === undefined) task.progress = null
          this.tasks.set(task.id, task)
        }
      }
    }
    if (Array.isArray(stored.peers)) {
      for (const peer of stored.peers.slice(-this.limits.peersKept)) {
        if (peer !== null && typeof peer === 'object' && typeof peer.id === 'string') this.peers.set(peer.id, peer)
      }
    }
    if (Array.isArray(stored.dispatches)) {
      for (const item of stored.dispatches.slice(-this.limits.dispatchesKept)) {
        if (item !== null && typeof item === 'object' && typeof item.id === 'string') this.dispatches.set(item.id, item)
      }
    }
    if (Array.isArray(stored.files)) {
      for (const file of stored.files.slice(-this.limits.filesKept)) {
        if (file !== null && typeof file === 'object' && typeof file.id === 'string' && typeof file.sha256 === 'string') {
          this.files.set(file.id, file)
        }
      }
    }
    if (Array.isArray(stored.changes)) {
      for (const change of stored.changes.slice(-this.limits.changesKept)) {
        if (change !== null && typeof change === 'object' && typeof change.id === 'string') this.changes.set(change.id, change)
      }
    }
    const lastSeq = this.board.length > 0 ? this.board[this.board.length - 1].seq : 0
    this.seq = Math.max(this.seq, lastSeq)
  }

  /** Schedule one throttled persistence pass. */
  scheduleFlush() {
    if (this.flushTimer !== null) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, this.limits.flushDelayMs)
    this.flushTimer.unref?.()
  }

  /** Persist the current state immediately. */
  flush() {
    try {
      writeJsonAtomic(this.persistPath, {
        v: 1,
        instanceId: this.instanceId,
        startedAt: this.startedAt,
        hubSessionId: this.hubSessionId,
        seq: this.seq,
        board: this.board,
        tasks: [...this.tasks.values()].slice(-this.limits.tasksKept),
        peers: [...this.peers.values()].slice(-this.limits.peersKept),
        dispatches: [...this.dispatches.values()].slice(-this.limits.dispatchesKept),
        files: [...this.files.values()].slice(-this.limits.filesKept),
        changes: [...this.changes.values()].slice(-this.limits.changesKept),
      })
    } catch (error) {
      this.log?.warn?.(`cannot persist hub state: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Publish one state change to the shared event stream, when a bus is wired.
   * @param {string} type - board, task, progress, file, or dispatch.
   * @param {unknown} data - event payload.
   */
  emit(type, data) {
    try {
      this.events?.publish?.(type, data)
    } catch (error) {
      this.log?.warn?.(`cannot publish ${type} event: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Append a board message.
   * @param {object} input - message input.
   * @param {Record<string, unknown>} [input.from] - attribution.
   * @param {string} [input.kind] - note, task, reply, dispatch, or system.
   * @param {string} input.text - body.
   * @param {number | null} [input.replyTo] - sequence number answered.
   * @returns {object} the stored message.
   */
  addMessage({ from, kind = 'note', text, replyTo = null }) {
    const message = {
      seq: ++this.seq,
      id: shortId('m-'),
      at: now(),
      kind: ['note', 'task', 'reply', 'dispatch', 'system'].includes(kind) ? kind : 'note',
      from: normalizeFrom(from),
      text: clampText(text, this.limits.messageChars),
      replyTo: Number.isFinite(replyTo) ? replyTo : null,
    }
    this.board.push(message)
    if (this.board.length > this.limits.board) this.board.splice(0, this.board.length - this.limits.board)
    this.scheduleFlush()
    this.emit('board', message)
    return message
  }

  /**
   * Read board messages after a sequence number.
   * @param {{ since?: number, limit?: number }} [query] - page selection.
   * @returns {{ messages: object[], lastSeq: number, total: number }} the page.
   */
  listMessages({ since = 0, limit = 50 } = {}) {
    const after = Number.isFinite(since) ? since : 0
    const size = Math.min(Math.max(limit, 1), 200)
    const messages = this.board.filter(message => message.seq > after).slice(0, size)
    return { messages, lastSeq: this.seq, total: this.board.length }
  }

  /** @returns {number} tasks not yet in a terminal status. */
  pendingCount() {
    let count = 0
    for (const task of this.tasks.values()) if (!TERMINAL.has(task.status)) count++
    return count
  }

  /**
   * Queue a peer task.
   * @param {{ from?: Record<string, unknown>, prompt: string }} input - task input.
   * @returns {object} the stored task.
   */
  submitTask({ from, prompt }) {
    if (this.pendingCount() >= this.limits.pendingTasks) {
      throw new BadRequest(`task queue is full (${this.limits.pendingTasks} pending); retry later`)
    }
    const task = {
      id: shortId('t-'),
      at: now(),
      from: normalizeFrom(from),
      prompt: clampText(prompt, this.limits.promptChars),
      status: 'queued',
      progress: null,
      progressHistory: [],
      files: [],
      answer: null,
      note: null,
      deliveredAt: null,
      settledAt: null,
      sessionId: null,
    }
    this.tasks.set(task.id, task)
    while (this.tasks.size > this.limits.tasksKept) {
      const oldest = this.tasks.keys().next()
      if (oldest.done) break
      this.tasks.delete(oldest.value)
    }
    this.scheduleFlush()
    this.emit('task', this.taskView(task))
    return task
  }

  /**
   * Read one task.
   * @param {string} id - task identifier.
   * @returns {object | undefined} the task.
   */
  task(id) {
    return this.tasks.get(id)
  }

  /**
   * List tasks, newest last.
   * @param {{ status?: string, limit?: number }} [query] - filter and page size.
   * @returns {object[]} matching tasks.
   */
  listTasks({ status, limit = 50 } = {}) {
    const size = Math.min(Math.max(limit, 1), 200)
    const all = [...this.tasks.values()]
    const filtered = typeof status === 'string' && status.length > 0 ? all.filter(task => task.status === status) : all
    return filtered.slice(-size)
  }

  /**
   * Record that the hub session accepted a task.
   * @param {string} id - task identifier.
   * @param {string | null} sessionId - session it was delivered to.
   */
  markDelivered(id, sessionId) {
    const task = this.tasks.get(id)
    if (task === undefined || TERMINAL.has(task.status)) return
    task.status = 'delivered'
    task.deliveredAt = now()
    task.sessionId = sessionId ?? null
    this.scheduleFlush()
    this.emit('task', this.taskView(task))
  }

  /**
   * Return a task to the queue after the hub session disappeared.
   * @param {string} id - task identifier.
   */
  requeueTask(id) {
    const task = this.tasks.get(id)
    if (task === undefined || TERMINAL.has(task.status)) return
    task.status = 'queued'
    task.deliveredAt = null
    task.sessionId = null
    this.scheduleFlush()
    this.emit('task', this.taskView(task))
  }

  /**
   * Settle a task and wake every waiter.
   * @param {string} id - task identifier.
   * @param {{ status: 'done' | 'failed' | 'timeout' | 'cancelled', answer?: string, note?: string }} outcome - final state.
   * @returns {object | undefined} the settled task.
   */
  settleTask(id, { status, answer, note, files }) {
    const task = this.tasks.get(id)
    if (task === undefined) return undefined
    if (TERMINAL.has(task.status)) return task
    task.status = status
    task.answer = answer === undefined ? null : clampText(answer, this.limits.answerChars)
    task.note = note === undefined ? null : clampText(note, 400)
    if (Array.isArray(files)) {
      const attached = files.map(fileId => clampText(fileId, 40)).filter(fileId => this.files.has(fileId))
      task.files = [...new Set([...(task.files ?? []), ...attached])]
      for (const fileId of attached) {
        const record = this.files.get(fileId)
        if (record !== undefined) record.taskId = task.id
      }
    }
    task.settledAt = now()
    this.scheduleFlush()
    this.resolveWaiters(id)
    this.emit('task', this.taskView(task))
    return task
  }

  /**
   * Wait for a task to reach a terminal status or the timeout to elapse.
   * @param {string} id - task identifier.
   * @param {{ timeoutMs: number }} options - bounded wait.
   * @returns {Promise<object | null>} the task at resolution, or null when unknown.
   */
  waitTask(id, { timeoutMs }) {
    const task = this.tasks.get(id)
    if (task === undefined) return Promise.resolve(null)
    if (TERMINAL.has(task.status)) return Promise.resolve({ ...task })
    return new Promise(resolve => {
      const bucket = this.waiters.get(id) ?? new Set()
      this.waiters.set(id, bucket)
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        bucket.delete(finish)
        if (bucket.size === 0) this.waiters.delete(id)
        resolve(this.tasks.get(id) ?? null)
      }
      const timer = setTimeout(finish, Math.max(0, timeoutMs))
      timer.unref?.()
      bucket.add(finish)
    })
  }

  /**
   * Wake every waiter of one task.
   * @param {string} id - task identifier.
   */
  resolveWaiters(id) {
    const bucket = this.waiters.get(id)
    if (bucket === undefined) return
    for (const finish of [...bucket]) finish()
  }

  /**
   * Find a registered peer by its exact name.
   * @param {string} name - peer name.
   * @returns {object | undefined} the peer.
   */
  peerByName(name) {
    const wanted = name.toLowerCase()
    for (const peer of this.peers.values()) if (peer.name.toLowerCase() === wanted) return peer
    return undefined
  }

  /**
   * Register or refresh a peer.
   * @param {{ name?: string, callbackUrl?: string, capabilities?: string[], remoteAddress?: string }} input - registration.
   * @returns {object} the stored peer.
   */
  registerPeer({ name, callbackUrl, capabilities, description, remoteAddress }) {
    const label = clampText(name, 80) || 'anonymous peer'
    const url = normalizeCallbackUrl(callbackUrl)
    if (clampText(callbackUrl, 1).length > 0 && url === null) {
      throw new BadRequest('callbackUrl must be an absolute http(s) URL')
    }
    const existing = this.peerByName(label)
    const peer = existing ?? { id: shortId('peer-'), name: label, firstSeen: now(), callbackUrl: null, capabilities: [], description: null, remoteAddress: null, lastSeen: now() }
    peer.lastSeen = now()
    if (url !== null) peer.callbackUrl = url
    if (Array.isArray(capabilities)) peer.capabilities = capabilities.map(item => clampText(item, 60)).filter(Boolean).slice(0, 24)
    if (description !== undefined && description !== null) peer.description = clampText(description, 500) || null
    if (typeof remoteAddress === 'string' && remoteAddress.length > 0) peer.remoteAddress = remoteAddress
    if (existing === undefined) {
      this.peers.set(peer.id, peer)
      while (this.peers.size > this.limits.peersKept) {
        const oldest = [...this.peers.values()].sort((a, b) => (a.lastSeen ?? 0) - (b.lastSeen ?? 0))[0]
        this.peers.delete(oldest.id)
      }
    }
    this.scheduleFlush()
    return peer
  }

  /** @returns {object[]} registered peers, most recently seen first. */
  listPeers() {
    return [...this.peers.values()].sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
  }

  /**
   * What the hub has observed about one peer's dispatch history. Derived, never
   * self-reported, so a peer cannot claim a record it does not have.
   * @param {string} peerId - peer identifier.
   * @returns {object} the statistics.
   */
  peerStats(peerId) {
    let dispatches = 0
    let answered = 0
    let failed = 0
    let notified = 0
    let open = 0
    let latencySum = 0
    let latencyCount = 0
    let lastAnswerAt = null
    for (const dispatch of this.dispatches.values()) {
      if (dispatch.peerId !== peerId) continue
      dispatches += 1
      if (this.isOpen(dispatch)) {
        open += 1
        continue
      }
      if (dispatch.status === 'noted') {
        // An acknowledged notification is neither a success nor a failure.
        notified += 1
        continue
      }
      if (dispatch.status === 'answered') {
        answered += 1
        if (Number.isFinite(dispatch.at) && Number.isFinite(dispatch.settledAt)) {
          latencySum += dispatch.settledAt - dispatch.at
          latencyCount += 1
        }
        if (lastAnswerAt === null || dispatch.settledAt > lastAnswerAt) lastAnswerAt = dispatch.settledAt
        continue
      }
      failed += 1
    }
    return {
      dispatches,
      answered,
      failed,
      notified,
      open,
      avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
      lastAnswerAt,
    }
  }

  /**
   * How many outbound dispatches to one peer are still running.
   * @param {string} peerId - peer identifier.
   * @returns {number} the count.
   */
  openDispatchCount(peerId) {
    let count = 0
    for (const dispatch of this.dispatches.values()) {
      if (dispatch.peerId === peerId && this.isOpen(dispatch)) count += 1
    }
    return count
  }

  /**
   * The public shape of one peer: what it declares plus what the hub measured.
   * @param {object} peer - stored peer.
   * @param {number} [maxOpen] - concurrency limit used for the `available` flag.
   * @param {number} [staleAfterMs] - silence after which a peer counts as stale.
   * @returns {object} the view.
   */
  peerView(peer, maxOpen = 1, staleAfterMs = 180000) {
    const stats = this.peerStats(peer.id)
    const lastSeen = peer.lastSeen ?? null
    const silentMs = lastSeen === null ? null : Math.max(0, Date.now() - lastSeen)
    // A dead bridge never speaks again, so silence is the honest liveness signal:
    // the open-dispatch count alone would keep a corpse looking available forever.
    const stale = silentMs !== null && silentMs > staleAfterMs
    return {
      id: peer.id,
      name: peer.name,
      callbackUrl: peer.callbackUrl ?? null,
      description: peer.description ?? null,
      capabilities: peer.capabilities ?? [],
      firstSeen: peer.firstSeen ?? null,
      lastSeen,
      seenSecondsAgo: silentMs === null ? null : Math.round(silentMs / 1000),
      /** True when the peer has not been heard from for longer than staleAfterMs. */
      stale,
      /** Why the last dispatch to this peer failed, if one did. */
      lastError: peer.lastError ?? null,
      remoteAddress: peer.remoteAddress ?? null,
      /** How work reaches this peer: a callback POST, or its inbox for pickup. */
      delivery: peer.callbackUrl === null ? 'inbox' : 'callback',
      /** Whether this peer can take another dispatch right now. */
      available: !stale && stats.open < maxOpen,
      stats,
    }
  }

  /**
   * Every registered peer, most recently seen first.
   * @param {{ maxOpen?: number, staleAfterMs?: number }} [options] - limits.
   * @returns {object[]} peer views.
   */
  listPeerViews({ maxOpen = 1, staleAfterMs = 180000 } = {}) {
    return this.listPeers().map(peer => this.peerView(peer, maxOpen, staleAfterMs))
  }

  /**
   * Mark a peer as heard from. Any request carrying its name is evidence that it
   * is still running, which registration alone cannot provide.
   * @param {string} idOrName - identifier or name.
   * @returns {object | undefined} the stored peer.
   */
  touchPeer(idOrName) {
    const peer = this.getPeer(idOrName)
    if (peer === undefined) return undefined
    peer.lastSeen = now()
    this.scheduleFlush()
    return peer
  }

  /**
   * Forget a peer. Dispatch history is kept; only the roster entry goes away.
   * @param {string} idOrName - identifier or name.
   * @returns {object | undefined} the removed peer, or undefined when unknown.
   */
  removePeer(idOrName) {
    const peer = this.getPeer(idOrName)
    if (peer === undefined) return undefined
    this.peers.delete(peer.id)
    this.scheduleFlush()
    this.emit('peer', { removed: peer.id, name: peer.name })
    return peer
  }

  /**
   * Remember why the last dispatch to a peer failed, so a dead bridge shows up in
   * the roster instead of only inside one dispatch view.
   * @param {string} peerId - peer identifier.
   * @param {string} message - failure reason.
   * @returns {object | undefined} the stored peer.
   */
  notePeerError(peerId, message) {
    const peer = this.peers.get(clampText(peerId, 80))
    if (peer === undefined) return undefined
    peer.lastError = { at: now(), message: clampText(message, 300) }
    this.scheduleFlush()
    return peer
  }

  /**
   * Resolve a peer by identifier or name.
   * @param {string} idOrName - identifier or name.
   * @returns {object | undefined} the peer.
   */
  getPeer(idOrName) {
    const key = clampText(idOrName, 80)
    if (key.length === 0) return undefined
    return this.peers.get(key) ?? this.peerByName(key)
  }

  /**
   * Record an outbound dispatch.
   * @param {{ peer: object, prompt: string }} input - dispatch input.
   * @returns {object} the stored dispatch.
   */
  addDispatch({ peer, prompt, delivery = 'callback', status, note, files, kind = 'dispatch' }) {
    const attached = Array.isArray(files)
      ? files.map(id => clampText(id, 40)).filter(id => this.files.has(id))
      : []
    const dispatch = {
      id: shortId('d-'),
      at: now(),
      peerId: peer.id,
      peerName: peer.name,
      callbackUrl: peer.callbackUrl ?? null,
      /** A notify asks for an acknowledgement, a dispatch asks for work. */
      kind: kind === 'notify' ? 'notify' : 'dispatch',
      delivery: delivery === 'inbox' ? 'inbox' : 'callback',
      status: status ?? (delivery === 'inbox' ? 'queued' : 'sent'),
      leasedUntil: null,
      files: [...new Set(attached)],
      // What the hub handed out: the baseline a returned file is compared with.
      baseFiles: [...new Set(attached)],
      prompt: clampText(prompt, this.limits.promptChars),
      progress: null,
      answer: null,
      note: note === undefined || note === null ? null : clampText(note, 400),
      settledAt: null,
    }
    this.dispatches.set(dispatch.id, dispatch)
    while (this.dispatches.size > this.limits.dispatchesKept) {
      const oldest = this.dispatches.keys().next()
      if (oldest.done) break
      this.dispatches.delete(oldest.value)
    }
    this.scheduleFlush()
    this.emit('dispatch', this.dispatchView(dispatch))
    if (dispatch.delivery === 'inbox') this.resolveInboxWaiters(peer.id)
    return dispatch
  }

  /**
   * Read one dispatch.
   * @param {string} id - dispatch identifier.
   * @returns {object | undefined} the dispatch.
   */
  dispatch(id) {
    return this.dispatches.get(id)
  }

  /**
   * Settle a dispatch with its peer's answer.
   * @param {string} id - dispatch identifier.
   * @param {{ status: 'answered' | 'failed' | 'timeout', answer?: string, note?: string }} outcome - final state.
   * @returns {object | undefined} the settled dispatch.
   */
  settleDispatch(id, { status, answer, note, files }) {
    const dispatch = this.dispatches.get(id)
    if (dispatch === undefined) return undefined
    dispatch.status = status
    dispatch.answer = answer === undefined ? null : clampText(answer, this.limits.answerChars)
    dispatch.note = note === undefined ? null : clampText(note, 400)
    if (Array.isArray(files)) {
      const attached = files.map(fileId => clampText(fileId, 40)).filter(fileId => this.files.has(fileId))
      dispatch.files = [...new Set([...(dispatch.files ?? []), ...attached])]
      for (const fileId of attached) {
        const record = this.files.get(fileId)
        if (record !== undefined) record.dispatchId = dispatch.id
      }
    }
    dispatch.settledAt = now()
    this.scheduleFlush()
    this.resolveDispatchWaiters(id)
    this.emit('dispatch', dispatch)
    return dispatch
  }

  /**
   * The public shape of one dispatch.
   * @param {object} dispatch - stored dispatch.
   * @returns {object} the view.
   */
  dispatchView(dispatch) {
    return {
      id: dispatch.id,
      at: dispatch.at,
      peerId: dispatch.peerId ?? null,
      peerName: dispatch.peerName,
      kind: dispatch.kind ?? 'dispatch',
      delivery: dispatch.delivery ?? 'callback',
      status: dispatch.status,
      leasedUntil: dispatch.leasedUntil ?? null,
      progress: dispatch.progress ?? null,
      prompt: dispatch.prompt,
      answer: dispatch.answer ?? null,
      note: dispatch.note ?? null,
      settledAt: dispatch.settledAt ?? null,
      files: (dispatch.files ?? [])
        .map(id => this.files.get(id))
        .filter(file => file !== undefined)
        .map(file => this.fileView(file)),
    }
  }

  /**
   * Whether a dispatch is still awaiting action (queued for pickup or running).
   * @param {object} dispatch - stored dispatch.
   * @returns {boolean} whether it is open.
   */
  isOpen(dispatch) {
    return dispatch?.status === 'queued' || dispatch?.status === 'sent'
  }

  /**
   * How many callers are waiting for one dispatch to settle.
   * @param {string} id - dispatch identifier.
   * @returns {number} waiter count.
   */
  dispatchWaiterCount(id) {
    return this.dispatchWaiters.get(id)?.size ?? 0
  }

  /**
   * Wait for a dispatch to settle or the budget to elapse.
   * @param {string} id - dispatch identifier.
   * @param {{ timeoutMs: number }} options - bounded wait.
   * @returns {Promise<object | null>} the dispatch at resolution, or null when unknown.
   */
  waitDispatch(id, { timeoutMs }) {
    const dispatch = this.dispatches.get(id)
    if (dispatch === undefined) return Promise.resolve(null)
    if (!this.isOpen(dispatch)) return Promise.resolve({ ...dispatch })
    return new Promise(resolve => {
      const bucket = this.dispatchWaiters.get(id) ?? new Set()
      this.dispatchWaiters.set(id, bucket)
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        bucket.delete(finish)
        if (bucket.size === 0) this.dispatchWaiters.delete(id)
        resolve(this.dispatches.get(id) ?? null)
      }
      const timer = setTimeout(finish, Math.max(0, timeoutMs))
      timer.unref?.()
      bucket.add(finish)
    })
  }

  /**
   * Wake every waiter of one dispatch.
   * @param {string} id - dispatch identifier.
   */
  resolveDispatchWaiters(id) {
    const bucket = this.dispatchWaiters.get(id)
    if (bucket === undefined) return
    for (const finish of [...bucket]) finish()
  }

  /**
   * Dispatches waiting in one peer's inbox: queued for pickup, or with an
   * expired lease, so they are offered again (at-least-once delivery).
   * @param {string} peerId - peer identifier.
   * @param {number} [stamp] - current epoch milliseconds.
   * @returns {object[]} dispatch records, oldest first.
   */
  pendingInbox(peerId, stamp = now()) {
    const found = []
    for (const dispatch of this.dispatches.values()) {
      if (dispatch.peerId !== peerId) continue
      if (dispatch.delivery !== 'inbox' || dispatch.status !== 'queued') continue
      if (dispatch.leasedUntil !== null && dispatch.leasedUntil !== undefined && dispatch.leasedUntil > stamp) continue
      found.push(dispatch)
    }
    return found.sort((left, right) => left.at - right.at)
  }

  /**
   * Lease one inbox dispatch so a second poller cannot take it before the lease
   * ends. An expired lease simply makes the dispatch available again.
   * @param {string} id - dispatch identifier.
   * @param {number} leaseMs - lease duration.
   * @returns {object | undefined} the dispatch.
   */
  leaseDispatch(id, leaseMs) {
    const dispatch = this.dispatches.get(id)
    if (dispatch === undefined) return undefined
    if (dispatch.status !== 'queued') return dispatch
    dispatch.leasedUntil = now() + Math.max(1000, Math.trunc(leaseMs))
    this.scheduleFlush()
    this.emit('dispatch', this.dispatchView(dispatch))
    return dispatch
  }

  /**
   * Wait until a dispatch is queued for one peer, or the budget elapses.
   * @param {string} peerId - peer identifier.
   * @param {{ timeoutMs: number }} options - bounded wait.
   * @returns {Promise<void>} resolved on a new dispatch or on timeout.
   */
  waitInbox(peerId, { timeoutMs }) {
    return new Promise(resolve => {
      const bucket = this.inboxWaiters.get(peerId) ?? new Set()
      this.inboxWaiters.set(peerId, bucket)
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        bucket.delete(finish)
        if (bucket.size === 0) this.inboxWaiters.delete(peerId)
        resolve()
      }
      const timer = setTimeout(finish, Math.max(0, timeoutMs))
      timer.unref?.()
      bucket.add(finish)
    })
  }

  /**
   * Wake every inbox waiter of one peer.
   * @param {string} peerId - peer identifier.
   */
  resolveInboxWaiters(peerId) {
    const bucket = this.inboxWaiters.get(peerId)
    if (bucket === undefined) return
    for (const finish of [...bucket]) finish()
  }

  /**
   * The public shape of one task: what every transport may return.
   * @param {object} task - stored task.
   * @returns {object} the view.
   */
  taskView(task) {
    return {
      id: task.id,
      at: task.at,
      from: task.from,
      prompt: task.prompt,
      status: task.status,
      progress: task.progress ?? null,
      progressHistory: task.progressHistory ?? [],
      answer: task.answer ?? null,
      note: task.note ?? null,
      deliveredAt: task.deliveredAt ?? null,
      settledAt: task.settledAt ?? null,
      sessionId: task.sessionId ?? null,
      files: this.taskFiles(task),
    }
  }

  /**
   * The public shape of one file record.
   * @param {object} file - stored record.
   * @returns {object} the view.
   */
  fileView(file) {
    return {
      id: file.id,
      name: file.name,
      path: file.path ?? null,
      mediaType: file.mediaType,
      size: file.size,
      at: file.at,
      from: file.from,
      note: file.note ?? null,
      taskId: file.taskId ?? null,
      dispatchId: file.dispatchId ?? null,
      sha256: file.sha256,
      downloads: file.downloads ?? 0,
    }
  }

  /**
   * File records attached to one task.
   * @param {object} task - stored task.
   * @returns {object[]} file views.
   */
  taskFiles(task) {
    return (task?.files ?? [])
      .map(id => this.files.get(id))
      .filter(file => file !== undefined)
      .map(file => this.fileView(file))
  }

  /**
   * Record a progress update on a task; a terminal task ignores it.
   * @param {string} id - task identifier.
   * @param {{ stage?: string, percent?: number | null, note?: string | null }} update - progress.
   * @returns {object | undefined} the task.
   */
  updateProgress(id, { stage, percent, note }) {
    const task = this.tasks.get(id)
    if (task === undefined) return undefined
    if (TERMINAL.has(task.status)) return task
    const bounded = percent === null || percent === undefined || !Number.isFinite(percent)
      ? null
      : Math.min(100, Math.max(0, Math.trunc(percent)))
    const progress = {
      stage: clampText(stage, 120) || 'working',
      percent: bounded,
      note: note === null || note === undefined ? null : clampText(note, 400),
      at: now(),
    }
    task.progress = progress
    task.progressHistory = [...(task.progressHistory ?? []), progress].slice(-this.limits.progressKept)
    this.scheduleFlush()
    this.emit('progress', { taskId: task.id, status: task.status, progress })
    return task
  }

  /**
   * Record one uploaded file. The blob itself is stored by lib/files.js; this
   * keeps the metadata that makes it addressable.
   * @param {{ sha256: string, size: number, name?: string, mediaType?: string, from?: object, note?: string, taskId?: string }} input - file facts.
   * @returns {object} the stored record.
   */
  addFile({ sha256, size, name, mediaType, from, note, taskId, dispatchId, path }) {
    const file = {
      id: shortId('f-'),
      sha256,
      size: Math.max(0, Math.trunc(size)),
      name: safeName(name),
      path: clampText(path, 300) || null,
      mediaType: safeMediaType(mediaType),
      at: now(),
      from: normalizeFrom(from),
      note: note === null || note === undefined ? null : clampText(note, 400),
      taskId: clampText(taskId, 60) || null,
      dispatchId: clampText(dispatchId, 60) || null,
      downloads: 0,
    }
    this.files.set(file.id, file)
    while (this.files.size > this.limits.filesKept) {
      const oldest = this.files.keys().next()
      if (oldest.done) break
      this.files.delete(oldest.value)
    }
    if (file.taskId !== null) {
      const task = this.tasks.get(file.taskId)
      if (task !== undefined) task.files = [...new Set([...(task.files ?? []), file.id])]
    }
    this.scheduleFlush()
    this.emit('file', this.fileView(file))
    return file
  }

  /**
   * Read one file record.
   * @param {string} id - file identifier.
   * @returns {object | undefined} the record.
   */
  file(id) {
    return this.files.get(id)
  }

  /**
   * List file records, newest last.
   * @param {{ limit?: number }} [query] - page size.
   * @returns {object[]} file views.
   */
  listFiles({ limit = 50 } = {}) {
    const size = Math.min(Math.max(limit, 1), 200)
    return [...this.files.values()].slice(-size).map(file => this.fileView(file))
  }

  /**
   * Count one download of a file.
   * @param {string} id - file identifier.
   * @returns {object | undefined} the record.
   */
  noteDownload(id) {
    const file = this.files.get(id)
    if (file === undefined) return undefined
    file.downloads = (file.downloads ?? 0) + 1
    this.scheduleFlush()
    return file
  }

  /** @returns {Set<string>} content hashes still referenced by a record. */
  filesInUse() {
    return new Set([...this.files.values()].map(file => file.sha256))
  }

  /** @returns {{ count: number, bytes: number }} store counters. */
  fileSummary() {
    let bytes = 0
    for (const file of this.files.values()) bytes += file.size
    return { count: this.files.size, bytes }
  }

  /**
   * Drop records past the retention window, over the count cap, or over the byte
   * cap, oldest first. The caller removes the blobs that no record references.
   * @param {{ maxFiles: number, maxBytes: number, retentionMs: number }} policy - limits.
   * @returns {object[]} removed records.
   */
  pruneFiles({ maxFiles, maxBytes, retentionMs }) {
    const stamp = now()
    const removed = []
    const drop = file => {
      this.files.delete(file.id)
      removed.push(file)
    }
    for (const file of [...this.files.values()]) {
      if (retentionMs > 0 && stamp - file.at > retentionMs) drop(file)
    }
    const remaining = [...this.files.values()].sort((left, right) => left.at - right.at)
    while (remaining.length > maxFiles) drop(remaining.shift())
    let total = remaining.reduce((sum, file) => sum + file.size, 0)
    while (total > maxBytes && remaining.length > 0) {
      const oldest = remaining.shift()
      total -= oldest.size
      drop(oldest)
    }
    if (removed.length > 0) {
      for (const file of removed) {
        for (const task of this.tasks.values()) {
          if (Array.isArray(task.files) && task.files.includes(file.id)) task.files = task.files.filter(item => item !== file.id)
        }
        this.emit('file', { deleted: file.id })
      }
      this.scheduleFlush()
    }
    return removed
  }

  /**
   * Record a progress update on an outbound dispatch, so the hub agent can see
   * how far a peer has got before it answers.
   * @param {string} id - dispatch identifier.
   * @param {{ stage?: string, percent?: number | null, note?: string | null }} update - progress.
   * @returns {object | undefined} the dispatch.
   */
  updateDispatchProgress(id, { stage, percent, note }) {
    const dispatch = this.dispatches.get(id)
    if (dispatch === undefined) return undefined
    // An inbox dispatch is 'queued' until its peer pulls it; progress is just as
    // valid there as on a callback dispatch that is 'sent'.
    if (!this.isOpen(dispatch)) return dispatch
    const bounded = percent === null || percent === undefined || !Number.isFinite(percent)
      ? null
      : Math.min(100, Math.max(0, Math.trunc(percent)))
    dispatch.progress = {
      stage: clampText(stage, 120) || 'working',
      percent: bounded,
      note: note === null || note === undefined ? null : clampText(note, 400),
      at: now(),
    }
    this.scheduleFlush()
    this.emit('progress', { dispatchId: dispatch.id, progress: dispatch.progress })
    return dispatch
  }

  /**
   * The live progress board: every task with its progress and attachments, plus
   * outbound dispatches that are still running.
   * @param {{ limit?: number }} [query] - page size.
   * @returns {object} the board.
   */
  progressView({ limit = 50 } = {}) {
    const size = clampInt(limit, 1, 200, 50)
    const dispatches = [...this.dispatches.values()].slice(-size).map(dispatch => this.dispatchView(dispatch))
    return {
      tasks: [...this.tasks.values()].slice(-size).map(task => this.taskView(task)),
      dispatches,
      counts: this.snapshot(),
      files: this.fileSummary(),
    }
  }

  /**
   * Settled results, plus uploads that belong to no task.
   * @param {{ limit?: number }} [query] - page size.
   * @returns {object} the result set.
   */
  resultsView({ limit = 50 } = {}) {
    const size = clampInt(limit, 1, 200, 50)
    const results = [...this.tasks.values()]
      .filter(task => TERMINAL.has(task.status))
      .slice(-size)
      .map(task => this.taskView(task))
    const attached = new Set(results.flatMap(result => (result.files ?? []).map(file => file.id)))
    const uploads = [...this.files.values()]
      .filter(file => file.taskId === null || !attached.has(file.id))
      .slice(-size)
      .map(file => this.fileView(file))
    return { results, uploads, files: this.fileSummary() }
  }

  /**
   * Record one attribution record: which peer changed which files, and how.
   * @param {{ dispatchId?: string, peerId?: string, peerName: string, files: object[] }} input - the change.
   * @returns {object} the stored record.
   */
  addChange({ dispatchId, peerId, peerName, files }) {
    const bounded = Array.isArray(files)
      ? files.map(file => ({
        path: clampText(file?.path, 300) || 'unknown',
        action: clampText(file?.action, 20) || 'modify',
        status: clampText(file?.status, 20) || 'recorded',
        reason: file?.reason === null || file?.reason === undefined ? null : clampText(file.reason, 300),
        added: Number(file?.added) || 0,
        removed: Number(file?.removed) || 0,
        fileId: clampText(file?.fileId, 40) || null,
        truncated: String(file?.diff ?? '').length > 20000,
        diff: String(file?.diff ?? '').slice(0, 20000),
      }))
      : []
    const change = {
      id: shortId('c-'),
      at: now(),
      dispatchId: clampText(dispatchId, 60) || null,
      peerId: peerId ?? null,
      peerName: clampText(peerName, 80) || 'unknown peer',
      files: bounded,
      summary: {
        files: bounded.length,
        added: bounded.reduce((sum, file) => sum + file.added, 0),
        removed: bounded.reduce((sum, file) => sum + file.removed, 0),
        applied: bounded.filter(file => file.status === 'applied').length,
        conflicts: bounded.filter(file => file.status === 'conflict').length,
      },
    }
    this.changes.set(change.id, change)
    while (this.changes.size > this.limits.changesKept) {
      const oldest = this.changes.keys().next()
      if (oldest.done) break
      this.changes.delete(oldest.value)
    }
    this.scheduleFlush()
    this.emit('change', change)
    return change
  }

  /**
   * The public shape of one change record.
   * @param {object} change - stored record.
   * @returns {object} the view.
   */
  changeView(change) {
    return {
      id: change.id,
      at: change.at,
      dispatchId: change.dispatchId ?? null,
      peerId: change.peerId ?? null,
      peerName: change.peerName,
      summary: change.summary,
      files: change.files,
    }
  }

  /**
   * List change records, oldest first.
   * @param {{ limit?: number, dispatchId?: string }} [query] - filter.
   * @returns {object[]} change views.
   */
  listChanges({ limit = 50, dispatchId } = {}) {
    const size = Math.min(Math.max(limit, 1), 200)
    const all = [...this.changes.values()]
    const filtered = typeof dispatchId === 'string' && dispatchId.length > 0
      ? all.filter(change => change.dispatchId === dispatchId)
      : all
    return filtered.slice(-size).map(change => this.changeView(change))
  }

  /**
   * Read one change record.
   * @param {string} id - change identifier.
   * @returns {object | undefined} the change view.
   */
  change(id) {
    const record = this.changes.get(id)
    return record === undefined ? undefined : this.changeView(record)
  }

  /**
   * Bind or clear the hub session.
   * @param {string | null} sessionId - owning session identifier.
   * @returns {string | null} the bound identifier.
   */
  bindHub(sessionId) {
    this.hubSessionId = clampText(sessionId, 60) || null
    this.scheduleFlush()
    return this.hubSessionId
  }

  /**
   * Compact counters for status surfaces.
   * @returns {object} counters.
   */
  snapshot() {
    const tasks = [...this.tasks.values()]
    return {
      instanceId: this.instanceId,
      startedAt: this.startedAt,
      uptimeMs: now() - this.startedAt,
      hubSessionId: this.hubSessionId,
      board: { count: this.board.length, lastSeq: this.seq },
      tasks: {
        queued: tasks.filter(task => task.status === 'queued').length,
        delivered: tasks.filter(task => task.status === 'delivered').length,
        settled: tasks.filter(task => TERMINAL.has(task.status)).length,
        total: tasks.length,
      },
      peers: this.peers.size,
      files: this.fileSummary(),
      changes: { count: this.changes.size },
      dispatches: {
        open: [...this.dispatches.values()].filter(item => item.status === 'sent').length,
        total: this.dispatches.size,
      },
    }
  }

  /** Stop timers and persist once more. */
  dispose() {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    for (const bucket of this.waiters.values()) for (const finish of [...bucket]) finish()
    this.waiters.clear()
    for (const bucket of this.dispatchWaiters.values()) for (const finish of [...bucket]) finish()
    this.dispatchWaiters.clear()
    for (const bucket of this.inboxWaiters.values()) for (const finish of [...bucket]) finish()
    this.inboxWaiters.clear()
    this.flush()
  }
}
