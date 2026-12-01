/**
 * In-memory collaboration state with throttled JSON persistence: the shared
 * board, peer-submitted tasks and their waiters, registered peers, and dispatch
 * records. All peer input is bounded here, at the single ingest point, so every
 * reader downstream sees normalized values.
 */

import { BadRequest, clampText, now, readJsonSafe, shortId, writeJsonAtomic } from './util.js'

/** Statuses after which a task accepts no further transition. */
const TERMINAL = new Set(['done', 'failed', 'timeout', 'cancelled'])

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
   * @param {{ warn?: (message: string) => void }} [options.log] - diagnostic sink.
   */
  constructor({ persistPath, limits, log }) {
    this.persistPath = persistPath
    this.log = log
    this.limits = {
      board: limits.board,
      pendingTasks: limits.pendingTasks,
      messageChars: limits.messageChars,
      promptChars: limits.promptChars,
      answerChars: limits.answerChars,
      tasksKept: 400,
      peersKept: 64,
      dispatchesKept: 100,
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
    this.waiters = new Map()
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
      })
    } catch (error) {
      this.log?.warn?.(`cannot persist hub state: ${error instanceof Error ? error.message : String(error)}`)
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
  }

  /**
   * Settle a task and wake every waiter.
   * @param {string} id - task identifier.
   * @param {{ status: 'done' | 'failed' | 'timeout' | 'cancelled', answer?: string, note?: string }} outcome - final state.
   * @returns {object | undefined} the settled task.
   */
  settleTask(id, { status, answer, note }) {
    const task = this.tasks.get(id)
    if (task === undefined) return undefined
    if (TERMINAL.has(task.status)) return task
    task.status = status
    task.answer = answer === undefined ? null : clampText(answer, this.limits.answerChars)
    task.note = note === undefined ? null : clampText(note, 400)
    task.settledAt = now()
    this.scheduleFlush()
    this.resolveWaiters(id)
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
  registerPeer({ name, callbackUrl, capabilities, remoteAddress }) {
    const label = clampText(name, 80) || 'anonymous peer'
    const url = normalizeCallbackUrl(callbackUrl)
    if (clampText(callbackUrl, 1).length > 0 && url === null) {
      throw new BadRequest('callbackUrl must be an absolute http(s) URL')
    }
    const existing = this.peerByName(label)
    const peer = existing ?? { id: shortId('peer-'), name: label, firstSeen: now(), callbackUrl: null, capabilities: [], remoteAddress: null, lastSeen: now() }
    peer.lastSeen = now()
    if (url !== null) peer.callbackUrl = url
    if (Array.isArray(capabilities)) peer.capabilities = capabilities.map(item => clampText(item, 60)).filter(Boolean).slice(0, 24)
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
  addDispatch({ peer, prompt }) {
    const dispatch = {
      id: shortId('d-'),
      at: now(),
      peerId: peer.id,
      peerName: peer.name,
      callbackUrl: peer.callbackUrl ?? null,
      prompt: clampText(prompt, this.limits.promptChars),
      status: 'sent',
      answer: null,
      note: null,
      settledAt: null,
    }
    this.dispatches.set(dispatch.id, dispatch)
    while (this.dispatches.size > this.limits.dispatchesKept) {
      const oldest = this.dispatches.keys().next()
      if (oldest.done) break
      this.dispatches.delete(oldest.value)
    }
    this.scheduleFlush()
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
  settleDispatch(id, { status, answer, note }) {
    const dispatch = this.dispatches.get(id)
    if (dispatch === undefined) return undefined
    dispatch.status = status
    dispatch.answer = answer === undefined ? null : clampText(answer, this.limits.answerChars)
    dispatch.note = note === undefined ? null : clampText(note, 400)
    dispatch.settledAt = now()
    this.scheduleFlush()
    return dispatch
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
    this.flush()
  }
}
