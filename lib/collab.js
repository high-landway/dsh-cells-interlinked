/**
 * The transport-independent collaboration operations shared by the HTTP API,
 * the MCP endpoint, and the model-facing tools. Keeping them here means a peer
 * gets identical behavior whether it speaks MCP or plain JSON over HTTP.
 */

import { BadRequest, clampInt, clampText } from './util.js'

/** Long-poll ceilings, in milliseconds. */
const MAX_WAIT_MS = 30000
const MAX_WAIT_SECONDS = 30

/**
 * Create the shared operations.
 * @param {{ store: import('./store.js').Store, hub: object, config: object, log?: object, describe: () => object, pump?: () => object }} options - wiring.
 * @returns {object} the operations.
 */
export function createCollab({ store, hub, config, log, describe, pump, blobs, changes }) {
  /** @returns {object} the discoverable descriptor plus live counters. */
  function info() {
    return describe()
  }

  /**
   * Read board messages.
   * @param {{ since?: number, limit?: number }} [query] - page selection.
   * @returns {object} the page.
   */
  function boardRead({ since = 0, limit = 50 } = {}) {
    return store.listMessages({ since: clampInt(since, 0, Number.MAX_SAFE_INTEGER, 0), limit: clampInt(limit, 1, 200, 50) })
  }

  /**
   * Post one board message.
   * @param {{ from?: object, text: string, kind?: string, replyTo?: number, notify?: boolean }} input - message input.
   * @returns {object} the stored message plus the announcement outcome.
   */
  function boardPost({ from, text, kind = 'note', replyTo = null, notify = false }) {
    const body = clampText(text, config.maxMessageChars)
    if (body.length === 0) throw new BadRequest('text is required')
    const message = store.addMessage({ from, kind, text: body, replyTo: Number.isFinite(replyTo) ? replyTo : null })
    const announced = notify === true ? hub.notifyBoard(message) : { delivered: false, reason: 'notify was not requested' }
    return { message, announced }
  }

  /**
   * Submit a peer task and try to hand it to the hub session.
   * @param {{ from?: object, prompt: string }} input - task input.
   * @returns {object} the task and delivery outcome.
   */
  function taskSubmit({ from, prompt }) {
    const body = clampText(prompt, config.maxPromptChars)
    if (body.length === 0) throw new BadRequest('prompt is required')
    const created = store.submitTask({ from, prompt: body })
    store.addMessage({ from, kind: 'task', text: body })
    const delivery = typeof pump === 'function' ? pump() : { delivered: false, reason: 'hub pump is unavailable' }
    return { task: store.task(created.id) ?? created, delivery }
  }

  /**
   * Read a task, optionally waiting for it to settle.
   * @param {{ id: string, waitSeconds?: number, signal?: AbortSignal }} input - selection.
   * @returns {Promise<object>} a task view, or `{ found: false }`.
   */
  async function taskResult({ id, waitSeconds = 0 }) {
    const key = clampText(id, 60)
    const existing = store.task(key)
    if (existing === undefined) return { found: false, id: key }
    const seconds = clampInt(waitSeconds, 0, MAX_WAIT_SECONDS, 0)
    const task = seconds > 0 ? await store.waitTask(key, { timeoutMs: Math.min(seconds * 1000, MAX_WAIT_MS) }) : existing
    return { found: true, task: withFileUrls(store.taskView(task ?? existing)) }
  }

  /**
   * List tasks with their views.
   * @param {{ status?: string, limit?: number }} [query] - filter.
   * @returns {object} the list.
   */
  function tasks({ status, limit = 50 } = {}) {
    const list = store.listTasks({ status: clampText(status, 20) || undefined, limit: clampInt(limit, 1, 200, 50) })
    return { tasks: list.map(task => withFileUrls(store.taskView(task))) }
  }

  /**
   * Register a peer and its callback.
   * @param {{ name?: string, callbackUrl?: string, capabilities?: string[], remoteAddress?: string }} input - registration.
   * @returns {object} the stored peer.
   */
  /** @returns {number} the per-peer dispatch limit, defaulting to 1. */
  function maxOpenPerPeer() {
    const value = Number(config.maxOpenDispatchesPerPeer)
    return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : 1
  }

  function peerRegister({ name, callbackUrl, capabilities, description, remoteAddress }) {
    const peer = store.registerPeer({ name, callbackUrl, capabilities, description, remoteAddress })
    log?.info?.(`peer "${peer.name}" registered from ${peer.remoteAddress ?? 'unknown'}`)
    return { peer: store.peerView(peer, maxOpenPerPeer()) }
  }

  /** @returns {object} registered peers with their declared capabilities and measured record. */
  function peers() {
    return {
      peers: store.listPeerViews({ maxOpen: maxOpenPerPeer(), staleAfterMs: config.peerStaleAfterMs }),
      maxOpenDispatchesPerPeer: maxOpenPerPeer(),
      staleAfterMs: config.peerStaleAfterMs,
    }
  }

  /**
   * Mark a peer as heard from, used by the HTTP carrier on every identified request.
   * @param {string} nameOrId - peer name or identifier.
   * @returns {object | undefined} the stored peer.
   */
  function touchPeer(nameOrId) {
    return store.touchPeer(nameOrId)
  }

  /**
   * Forget a peer entry. Its dispatch history stays in the log.
   * @param {{ name: string }} input - peer to remove.
   * @returns {{ removed: boolean, peer?: object }} the outcome.
   */
  function removePeer({ name }) {
    const key = clampText(name, 80)
    if (key.length === 0) throw new BadRequest('name is required')
    const removed = store.removePeer(key)
    if (removed === undefined) return { removed: false, name: key }
    log?.info?.(`peer "${removed.name}" removed from the roster`)
    return { removed: true, peer: store.peerView({ ...removed, lastSeen: removed.lastSeen }, maxOpenPerPeer(), config.peerStaleAfterMs) }
  }

  /**
   * Accept a peer's answer to an outbound dispatch.
   * @param {{ id: string, status?: string, answer?: string, note?: string }} input - result.
   * @returns {object} the settlement.
   */
  async function dispatchResult({ id, status = 'answered', answer, note, files }) {
    const key = clampText(id, 60)
    const existing = store.dispatch(key)
    if (existing === undefined) throw new BadRequest(`unknown dispatch ${key}`)
    if (!store.isOpen(existing)) return { dispatch: store.dispatchView(existing), duplicate: true }
    // Someone holding a tool call already receives this answer there; only an
    // unattended answer needs to wake the session.
    const waiting = store.dispatchWaiterCount(key) > 0
    const allowed = ['answered', 'failed', 'timeout', 'noted']
    const attached = Array.isArray(files) ? files : []
    const settled = store.settleDispatch(key, {
      status: allowed.includes(status) ? status : 'answered',
      answer,
      note,
      files: attached.length > 0 ? attached : undefined,
    })
    // Only record something the peer actually said: an acknowledgement carries no
    // text, and an empty board entry is noise nobody can act on.
    const said = clampText(settled?.answer, 4000) || clampText(settled?.note, 4000) || ''
    if (said.length > 0) {
      store.addMessage({ from: { name: settled?.peerName ?? 'peer', remote: true }, kind: 'dispatch', text: said })
    }
    // Attribute (and maybe apply) the files this peer returned.
    let change = null
    if (settled !== undefined && attached.length > 0 && typeof changes?.record === 'function') {
      change = await changes.record({ dispatch: settled, fileIds: attached }).catch(error => {
        log?.warn?.(`cannot record the change from ${settled.peerName}: ${error instanceof Error ? error.message : String(error)}`)
        return null
      })
    }
    if (settled !== undefined && !waiting) hub.notifyDispatch(settled)
    return {
      dispatch: settled === undefined ? undefined : store.dispatchView(settled),
      ...(change === null ? {} : { change: store.changeView(change) }),
    }
  }

  /**
   * List what each peer changed, newest last.
   * @param {{ limit?: number, dispatchId?: string }} [query] - filter.
   * @returns {object} the change list.
   */
  function listChanges({ limit = 50, dispatchId } = {}) {
    return { changes: store.listChanges({ limit: clampInt(limit, 1, 200, 50), dispatchId: clampText(dispatchId, 60) || undefined }) }
  }

  /**
   * Store one uploaded file and record its metadata.
   * @param {{ buffer: Buffer, name?: string, mediaType?: string, note?: string, from?: object, taskId?: string }} input - upload.
   * @returns {Promise<object>} the file view.
   */
  async function filePut({ buffer, name, mediaType, note, from, taskId, dispatchId, path }) {
    if (!config.filesEnabled) throw new BadRequest('file transfer is disabled in config.json')
    if (from?.remote === true && !config.allowPeerUploads) {
      throw new BadRequest('peer uploads are disabled in config.json; the hub may still share its own files')
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new BadRequest('file body is empty')
    if (buffer.length > config.maxFileBytes) {
      throw new BadRequest(`file exceeds maxFileBytes (${config.maxFileBytes} bytes)`)
    }
    const blob = await blobs.put(buffer)
    const record = store.addFile({
      sha256: blob.sha256,
      size: blob.size,
      name,
      mediaType,
      from,
      note,
      taskId: clampText(taskId, 60) || undefined,
      dispatchId: clampText(dispatchId, 60) || undefined,
      path: clampText(path, 300) || undefined,
    })
    await prune()
    return { file: withFileUrl(store.fileView(record)) }
  }

  /** Drop expired or over-quota file records and the blobs nothing references. */
  async function prune() {
    const removed = store.pruneFiles({
      maxFiles: config.maxFiles,
      maxBytes: config.maxStoreBytes,
      retentionMs: config.fileRetentionMs,
    })
    if (removed.length === 0) return
    const inUse = store.filesInUse()
    for (const file of removed) {
      if (!inUse.has(file.sha256)) await blobs.remove(file.sha256)
    }
  }

  /**
   * List stored files.
   * @param {{ limit?: number }} [query] - page size.
   * @returns {object} the list.
   */
  function fileList({ limit = 50 } = {}) {
    return { files: store.listFiles({ limit: clampInt(limit, 1, 200, 50) }), summary: store.fileSummary() }
  }

  /**
   * Read one file record.
   * @param {{ id: string }} input - selection.
   * @returns {object} `{ found, file }`.
   */
  function fileGet({ id }) {
    const record = store.file(clampText(id, 40))
    return record === undefined
      ? { found: false, id: clampText(id, 40) }
      : { found: true, file: withFileUrl(store.fileView(record)) }
  }

  /**
   * Report progress on a peer task.
   * @param {{ id: string, stage?: string, percent?: number | null, note?: string | null }} input - progress.
   * @returns {object} the task view.
   */
  function taskProgress({ id, stage, percent, note }) {
    const key = clampText(id, 60)
    const task = store.updateProgress(key, { stage, percent, note })
    if (task === undefined) throw new BadRequest(`unknown task "${key}"`)
    return { task: store.taskView(task) }
  }

  /**
   * Accept progress from a peer working on an outbound dispatch.
   * @param {{ id: string, stage?: string, percent?: number | null, note?: string | null }} input - progress.
   * @returns {object} the dispatch.
   */
  function dispatchProgress({ id, stage, percent, note }) {
    const key = clampText(id, 60)
    const dispatch = store.updateDispatchProgress(key, { stage, percent, note })
    if (dispatch === undefined) throw new BadRequest(`unknown dispatch "${key}"`)
    return { dispatch }
  }

  /**
   * The live progress board.
   * @param {{ limit?: number }} [query] - page size.
   * @returns {object} the board.
   */
  function progress({ limit } = {}) {
    return { ...store.progressView({ limit: clampInt(limit, 1, 200, 50) }), hub: hub.state() }
  }

  /**
   * Settled results and unattached uploads.
   * @param {{ limit?: number }} [query] - page size.
   * @returns {object} the results.
   */
  function results({ limit } = {}) {
    return { ...store.resultsView({ limit: clampInt(limit, 1, 200, 50) }), hub: hub.state() }
  }

  /** @returns {string} the hub API base, used to build file download URLs. */
  function apiBase() {
    try {
      return describe?.().endpoints?.api ?? ''
    } catch {
      return ''
    }
  }

  /**
   * Add a download URL to one file view.
   * @param {object} file - file view.
   * @returns {object} the decorated view.
   */
  function withFileUrl(file) {
    return { ...file, url: `${apiBase()}/files/${file.id}` }
  }

  /**
   * Add a download URL to every file on a dispatch or task view, so a peer can
   * fetch the bytes without knowing the hub's routing.
   * @param {object | null} view - a dispatch or task view.
   * @returns {object | null} the decorated view.
   */
  function withFileUrls(view) {
    if (view === null || view === undefined) return view
    return { ...view, files: (view.files ?? []).map(file => withFileUrl(file)) }
  }

  /**
   * Long-poll one peer's inbox and lease the next message. The lease is what
   * makes delivery at-least-once: a message whose lease expires is offered again.
   * @param {{ peer: string, waitSeconds?: number, leaseMs?: number }} input - request.
   * @returns {Promise<{ message: object | null }>} the leased dispatch, or null.
   */
  async function inboxTake({ peer, waitSeconds = 0, leaseMs }) {
    const key = clampText(peer, 80)
    const record = store.getPeer(key)
    if (record === undefined) throw new BadRequest(`unknown peer "${key}"; register with POST /api/v1/peers first`)
    const budget = clampInt(waitSeconds, 0, 25, 0) * 1000
    const deadline = Date.now() + budget
    const lease = clampInt(leaseMs, 1000, 600000, config.inboxLeaseMs)
    for (;;) {
      const next = store.pendingInbox(record.id, Date.now())[0]
      if (next !== undefined) {
        const leased = store.leaseDispatch(next.id, lease)
        return { message: withFileUrls(store.dispatchView(leased ?? next)) }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { message: null }
      await store.waitInbox(record.id, { timeoutMs: remaining })
    }
  }

  return {
    info,
    boardRead,
    boardPost,
    taskSubmit,
    taskResult,
    tasks,
    peerRegister,
    peers,
    touchPeer,
    removePeer,
    dispatchResult,
    inboxTake,
    filePut,
    fileList,
    fileGet,
    taskProgress,
    dispatchProgress,
    progress,
    results,
    listChanges,
    prune,
    noteDownload: id => store.noteDownload(id),
    readBlob: sha256 => blobs.read(sha256),
    streamBlob: sha256 => blobs.stream(sha256),
    blobExists: sha256 => blobs.exists(sha256),
  }
}
