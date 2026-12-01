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
export function createCollab({ store, hub, config, log, describe, pump }) {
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
    return { found: true, task: task ?? existing }
  }

  /**
   * List tasks with their views.
   * @param {{ status?: string, limit?: number }} [query] - filter.
   * @returns {object} the list.
   */
  function tasks({ status, limit = 50 } = {}) {
    return { tasks: store.listTasks({ status: clampText(status, 20) || undefined, limit: clampInt(limit, 1, 200, 50) }) }
  }

  /**
   * Register a peer and its callback.
   * @param {{ name?: string, callbackUrl?: string, capabilities?: string[], remoteAddress?: string }} input - registration.
   * @returns {object} the stored peer.
   */
  function peerRegister({ name, callbackUrl, capabilities, remoteAddress }) {
    const peer = store.registerPeer({ name, callbackUrl, capabilities, remoteAddress })
    log?.info?.(`peer "${peer.name}" registered from ${peer.remoteAddress ?? 'unknown'}`)
    return { peer }
  }

  /** @returns {object} registered peers. */
  function peers() {
    return { peers: store.listPeers() }
  }

  /**
   * Accept a peer's answer to an outbound dispatch.
   * @param {{ id: string, status?: string, answer?: string, note?: string }} input - result.
   * @returns {object} the settlement.
   */
  function dispatchResult({ id, status = 'answered', answer, note }) {
    const key = clampText(id, 60)
    const existing = store.dispatch(key)
    if (existing === undefined) throw new BadRequest(`unknown dispatch ${key}`)
    if (existing.status !== 'sent') return { dispatch: existing, duplicate: true }
    const allowed = ['answered', 'failed', 'timeout']
    const settled = store.settleDispatch(key, {
      status: allowed.includes(status) ? status : 'answered',
      answer,
      note,
    })
    store.addMessage({ from: { name: settled?.peerName ?? 'peer', remote: true }, kind: 'dispatch', text: settled?.answer ?? settled?.note ?? '' })
    if (settled !== undefined) hub.notifyDispatch(settled)
    return { dispatch: settled }
  }

  return { info, boardRead, boardPost, taskSubmit, taskResult, tasks, peerRegister, peers, dispatchResult }
}
