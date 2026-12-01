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
 * Select the peers one dispatch request may go to, splitting off the ones that
 * cannot take another task right now. `all` and `idle` are filtered by the
 * requested capabilities; an explicit list is taken literally, because naming a
 * peer is already a decision.
 * @param {import('./store.js').Store} store - state.
 * @param {object} config - settings, for the per-peer concurrency limit.
 * @param {{ target?: string, targets?: string[], capabilities?: string[] }} request - selection.
 * @returns {{ selected: object[], skipped: { peer: string, reason: string }[] }} chosen peers and refusals.
 */
function selectTargets(store, config, { target, targets, capabilities }) {
  const configured = Number(config.maxOpenDispatchesPerPeer)
  const maxOpen = Number.isFinite(configured) && configured >= 1 ? Math.trunc(configured) : 1
  const skipped = []
  const wanted = []
  const requested = Array.isArray(capabilities)
    ? capabilities.map(item => clampText(item, 60).toLowerCase()).filter(Boolean)
    : []
  const declares = peer => {
    if (requested.length === 0) return true
    const declared = (peer.capabilities ?? []).map(item => String(item).toLowerCase())
    return requested.some(entry => declared.includes(entry))
  }

  const explicit = Array.isArray(targets) ? targets.map(item => clampText(item, 80)).filter(Boolean) : null
  const staleAfter = Number(config.peerStaleAfterMs) > 0 ? Number(config.peerStaleAfterMs) : 180000
  let pool = []

  if (explicit !== null) {
    for (const key of explicit) {
      const peer = store.getPeer(key)
      if (peer === undefined) throw new BadRequest(`no registered peer matches "${key}"`)
      if (!pool.includes(peer)) pool.push(peer)
    }
  } else {
    const key = clampText(target, 80)
    if (key === 'all' || key === 'idle') {
      // Every registered peer is a candidate: one with a callback URL receives a
      // POST, one without receives the message through its inbox.
      pool = store.listPeers().filter(declares)
    } else {
      const peer = store.getPeer(key)
      if (peer === undefined) throw new BadRequest(`no registered peer matches "${key}"; peers must register first`)
      pool = [peer]
    }
  }

  for (const peer of pool) {
    // Broadcast selection skips peers that have gone silent, because a dead bridge
    // would only waste a POST per call. A peer named explicitly is still tried.
    if (explicit === null && typeof peer.lastSeen === 'number') {
      const silent = Date.now() - peer.lastSeen
      if (silent > staleAfter) {
        skipped.push({ peer: peer.name, reason: `stale: last heard ${Math.round(silent / 1000)}s ago` })
        continue
      }
    }
    const open = store.openDispatchCount(peer.id)
    if (open >= maxOpen) {
      skipped.push({ peer: peer.name, reason: `already has ${open} dispatch(es) running (limit ${maxOpen})` })
      continue
    }
    wanted.push(peer)
  }

  return { selected: wanted, skipped }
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
async function dispatchOne({ store, config, peer, prompt, waitMs, replyBase, from, files, kind = 'dispatch' }) {
  // A peer without a callback URL is an inbox peer: the message waits there until
  // that peer polls for it. This is what lets a NAT-bound or API-only peer take part.
  if (typeof peer.callbackUrl !== 'string') {
    const queued = store.addDispatch({
      peer,
      prompt,
      delivery: 'inbox',
      note: kind === 'notify'
        ? 'waiting in the peer inbox as a notification'
        : 'waiting in the peer inbox; it arrives when the peer polls',
      files,
      kind,
    })
    store.addMessage({
      from: { name: 'main agent', remote: false },
      kind: 'dispatch',
      text: `${kind === 'notify' ? 'Notified' : 'Queued'} ${queued.id} for "${peer.name}" (delivered through its inbox): ${prompt}`,
    })
    return queued
  }
  const dispatch = store.addDispatch({ peer, prompt, files, kind })
  const outgoing = (dispatch.files ?? [])
    .map(id => store.file(id))
    .filter(file => file !== undefined)
    .map(file => ({
      id: file.id,
      name: file.name,
      path: file.path ?? null,
      size: file.size,
      mediaType: file.mediaType,
      url: `${replyBase}/files/${file.id}`,
    }))
  store.addMessage({ from: { name: 'main agent', remote: false }, kind: 'dispatch', text: `Dispatched ${dispatch.id} to "${peer.name}": ${prompt}` })
  const body = {
    type: 'dsh-cells-interlinked-dispatch',
    v: 1,
    dispatchId: dispatch.id,
    kind: dispatch.kind ?? 'dispatch',
    from: from ?? { name: 'main agent', remote: false },
    prompt,
    replyUrl: `${replyBase}/dispatches/${dispatch.id}/result`,
    progressUrl: `${replyBase}/dispatches/${dispatch.id}/progress`,
    mcpUrl: `${replyBase.replace(/\/api\/v1$/, '')}/mcp`,
    files: outgoing,
  }
  const headers = { 'content-type': 'application/json', 'x-cells-dispatch': dispatch.id }
  // A bridge that spends real API quota can protect itself with a shared token.
  const secret = clampText(config.dispatchSecret, 200)
  if (secret.length > 0) headers['x-cells-dispatch-token'] = secret
  try {
    const response = await fetch(peer.callbackUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1000, waitMs)),
    })
    const text = clampText(await response.text(), MAX_RESPONSE_CHARS)
    // 202 means "accepted, I will answer through replyUrl". Treating its body as
    // the answer would settle every callback dispatch with the peer's own
    // acknowledgement (`{"accepted":true}`) and discard the real reply as a
    // duplicate, so only a 200 with content counts as a synchronous answer.
    if (response.status === 202) {
      return store.settleDispatch(dispatch.id, {
        status: 'sent',
        note: 'peer accepted the task and will answer later',
      }) ?? dispatch
    }
    if (response.ok && text.length > 0) {
      // No wake here: the caller of the tool is still holding this answer, and a
      // follow-up prompt would only duplicate it.
      const answeredAs = dispatch.kind === 'notify' ? 'noted' : 'answered'
      return store.settleDispatch(dispatch.id, { status: answeredAs, answer: answerOf(text) }) ?? dispatch
    }
    if (!response.ok) store.notePeerError(peer.id, `peer responded ${response.status}`)
    return store.settleDispatch(dispatch.id, {
      status: response.ok ? 'sent' : 'failed',
      note: response.ok ? 'peer accepted the task and will answer later' : `peer responded ${response.status}`,
    }) ?? dispatch
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const timeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    if (!timeout) store.notePeerError(peer.id, message)
    return store.settleDispatch(dispatch.id, {
      status: timeout ? 'sent' : 'failed',
      note: timeout ? 'no synchronous answer within the wait budget; the peer may answer later' : `dispatch failed: ${message}`,
    }) ?? dispatch
  }
}

/**
 * Dispatch one prompt to one or more peers, then optionally wait for late
 * answers so one tool call can cover the whole exchange. A peer that already has
 * `maxOpenDispatchesPerPeer` dispatches running is skipped and reported, so one
 * peer can never accumulate a queue of tasks from this side.
 * @param {{ store: object, config: object, log?: object, replyBase: string, target?: string, targets?: string[], capabilities?: string[], prompt: string, waitMs?: number, waitSeconds?: number, from?: object }} options - wiring and request.
 * @returns {Promise<{ dispatches: object[], skipped: object[], waitedMs: number }>} the dispatch views and refusals.
 */
export async function dispatchToPeers({ store, config, log, replyBase, target, targets, capabilities, prompt, files, kind, waitMs, waitSeconds, from }) {
  const text = clampText(prompt, config.maxPromptChars)
  if (text.length === 0) throw new BadRequest('prompt is required')
  if (target !== undefined && targets !== undefined) throw new BadRequest('pass either target or targets, not both')
  if (target === undefined && (targets === undefined || targets.length === 0)) throw new BadRequest('target or targets is required')

  const { selected, skipped } = selectTargets(store, config, { target, targets, capabilities })
  if (selected.length === 0) {
    const detail = skipped.length > 0
      ? ` (${skipped.map(item => `${item.peer}: ${item.reason}`).join('; ')})`
      : ''
    throw new BadRequest(`no peer can take a dispatch right now${detail}`)
  }

  const budget = clampInt(waitMs, 1000, 60000, config.dispatchTimeoutMs)
  const created = await Promise.all(selected.map(peer => dispatchOne({ store, config, peer, prompt: text, waitMs: budget, replyBase, from, files, kind }).catch(error => {
    log?.warn?.(`dispatch to ${peer.name} failed: ${error instanceof Error ? error.message : String(error)}`)
    return store.addDispatch({ peer, prompt: text })
  })))

  // Late answers: a peer may accept the task and answer afterwards through its
  // reply URL. Wait for those here so the caller need not poll.
  const waitBudget = clampInt(waitSeconds, 0, 300, config.dispatchWaitSeconds) * 1000
  if (waitBudget > 0) {
    await Promise.all(created.map(async record => {
      if (record.status !== 'sent') return
      await store.waitDispatch(record.id, { timeoutMs: waitBudget })
    }))
  }

  return {
    dispatches: created.map(record => store.dispatchView(store.dispatch(record.id) ?? record)),
    skipped,
    waitedMs: waitBudget,
  }
}
