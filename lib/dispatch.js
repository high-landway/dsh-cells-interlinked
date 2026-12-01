/**
 * Reverse dispatch: the hub posts a task to a registered peer's callback URL and
 * records the answer. A peer may answer synchronously in the POST response, or
 * later by POSTing to the hub's dispatch-result route; both settle the same
 * record and reach the hub agent as context.
 */

import { BadRequest, clampInt, clampText } from './util.js'

/** Answer body ceiling read from a peer's response. */
const MAX_RESPONSE_CHARS = 20000

/**
 * Pick the peer targets for one dispatch request.
 * @param {import('./store.js').Store} store - state.
 * @param {string} target - peer id, peer name, or `all`.
 * @returns {object[]} peers with a callback URL.
 */
function resolveTargets(store, target) {
  if (target === 'all') {
    return store.listPeers().filter(peer => typeof peer.callbackUrl === 'string')
  }
  const peer = store.getPeer(target)
  if (peer === undefined) throw new BadRequest(`no registered peer matches "${target}"; peers must register a callback URL first`)
  if (typeof peer.callbackUrl !== 'string') throw new BadRequest(`peer "${peer.name}" has no callback URL, so it cannot accept dispatches`)
  return [peer]
}

/**
 * Extract the answer text from a peer's response body.
 * @param {string} text - raw body.
 * @returns {string} the answer.
 */
function answerOf(text) {
  const trimmed = text.slice(0, MAX_RESPONSE_CHARS)
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') {
      const candidate = parsed.answer ?? parsed.result ?? parsed.text
      if (typeof candidate === 'string') return candidate
    }
  } catch {
    // A plain-text answer is acceptable.
  }
  return trimmed
}

/**
 * Dispatch one task to one peer.
 * @param {object} options - wiring.
 * @param {import('./store.js').Store} options.store - state.
 * @param {{ notifyDispatch: (dispatch: object) => boolean }} options.hub - hub driver.
 * @param {object} options.peer - target peer.
 * @param {string} options.prompt - task text.
 * @param {number} options.waitMs - synchronous wait budget.
 * @param {string} options.replyBase - hub API base URL for late answers.
 * @param {object} [options.from] - attribution.
 * @returns {Promise<object>} the dispatch record.
 */
async function dispatchOne({ store, hub, peer, prompt, waitMs, replyBase, from }) {
  const dispatch = store.addDispatch({ peer, prompt })
  store.addMessage({ from: { name: 'main agent', remote: false }, kind: 'dispatch', text: `Dispatched ${dispatch.id} to "${peer.name}": ${prompt}` })
  const body = {
    type: 'dsh-cells-interlinked-dispatch',
    v: 1,
    dispatchId: dispatch.id,
    from: from ?? { name: 'main agent', remote: false },
    prompt,
    replyUrl: `${replyBase}/dispatches/${dispatch.id}/result`,
    mcpUrl: `${replyBase.replace(/\/api\/v1$/, '')}/mcp`,
  }
  try {
    const response = await fetch(peer.callbackUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cells-dispatch': dispatch.id },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1000, waitMs)),
    })
    const text = clampText(await response.text(), MAX_RESPONSE_CHARS)
    if (response.ok && text.length > 0) {
      const settled = store.settleDispatch(dispatch.id, { status: 'answered', answer: answerOf(text) })
      if (settled !== undefined) hub.notifyDispatch(settled)
      return settled ?? dispatch
    }
    return store.settleDispatch(dispatch.id, {
      status: response.ok ? 'sent' : 'failed',
      note: response.ok ? 'peer accepted the task and will answer later' : `peer responded ${response.status}`,
    }) ?? dispatch
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const timeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    return store.settleDispatch(dispatch.id, {
      status: timeout ? 'sent' : 'failed',
      note: timeout ? 'no synchronous answer within the wait budget; the peer may answer later' : `dispatch failed: ${message}`,
    }) ?? dispatch
  }
}

/**
 * Dispatch one prompt to one or more peers.
 * @param {{ store: object, hub: object, config: object, log?: object, replyBase: string, target: string, prompt: string, waitMs?: number, from?: object }} options - wiring and request.
 * @returns {Promise<{ dispatches: object[] }>} the created dispatch records.
 */
export async function dispatchToPeers({ store, hub, config, log, replyBase, target, prompt, waitMs, from }) {
  const text = clampText(prompt, config.maxPromptChars)
  if (text.length === 0) throw new BadRequest('prompt is required')
  const key = clampText(target, 80)
  if (key.length === 0) throw new BadRequest('target is required')
  const peers = resolveTargets(store, key)
  if (peers.length === 0) throw new BadRequest('no peer has registered a callback URL yet')
  const budget = clampInt(waitMs, 1000, 60000, config.dispatchTimeoutMs)
  const settled = await Promise.all(peers.map(peer => dispatchOne({ store, hub, peer, prompt: text, waitMs: budget, replyBase, from }).catch(error => {
    log?.warn?.(`dispatch to ${peer.name} failed: ${error instanceof Error ? error.message : String(error)}`)
    return store.addDispatch({ peer, prompt: text })
  })))
  return { dispatches: settled }
}
