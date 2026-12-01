/**
 * End-to-end smoke test for the collaboration hub, run against real sockets on
 * loopback: the REST surface, the MCP endpoint, long-poll task delivery, peer
 * registration and dispatch results, UDP discovery, and state restore.
 *
 *   node --test test/smoke.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store } from '../lib/store.js'
import { createCollab } from '../lib/collab.js'
import { createMcp } from '../lib/mcp.js'
import { createHttpApi } from '../lib/http-api.js'
import { createEvents } from '../lib/events.js'
import { createBlobStore } from '../lib/files.js'
import { BEACON_TYPE, PROBE_TEXT, createDiscovery } from '../lib/discovery.js'

/** @param {number} ms - delay in milliseconds. */
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Read a server-sent event stream until a marker appears.
 * @param {string} url - stream URL.
 * @param {{ trigger?: () => Promise<void>, until: string, timeoutMs?: number }} options - read options.
 * @returns {Promise<{ ok: boolean, text: string }>} collected text.
 */
async function collectSse(url, { trigger, until, timeoutMs = 5000 }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let text = ''
  try {
    const response = await fetch(url, { signal: controller.signal })
    const type = response.headers.get('content-type') ?? ''
    if (!type.startsWith('text/event-stream')) return { ok: false, text: `unexpected content-type: ${type}` }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    if (typeof trigger === 'function') await trigger()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (text.includes(until)) break
    }
    await reader.cancel().catch(() => {})
    return { ok: text.includes(until), text }
  } catch {
    return { ok: text.includes(until), text }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/** @returns {object} test settings; ports stay 0 so the OS assigns free ones. */
function makeConfig() {
  return {
    enabled: true,
    displayName: 'smoke hub',
    // The discovery probe below is only answered by a network-facing hub, so this
    // suite binds the wildcard address and talks to it over loopback.
    bindAddress: '0.0.0.0',
    httpPort: 0,
    discoveryPort: 0,
    discoveryEnabled: true,
    beaconIntervalMs: 2000,
    wakeOnTask: true,
    wakeOnBoardPost: false,
    taskTimeoutMs: 600000,
    dispatchTimeoutMs: 5000,
    maxBoardMessages: 50,
    maxPendingTasks: 10,
    maxMessageChars: 1000,
    maxPromptChars: 1000,
    maxAnswerChars: 2000,
    requestLimitPerMinute: 10000,
    maxBodyBytes: 65536,
    filesEnabled: true,
    allowPeerUploads: true,
    // Deliberately small so the over-limit upload is cheap to test.
    maxFileBytes: 4096,
    maxStoreBytes: 1000000,
    maxFiles: 10,
    fileRetentionMs: 604800000,
    maxInlineBytes: 4096,
    maxEventStreams: 4,
    maxEventsBuffered: 200,
    maxOpenDispatchesPerPeer: 1,
  }
}

/**
 * Ask the discovery port for a beacon from an ephemeral socket.
 * @param {number} port - bound discovery port.
 * @returns {Promise<object | null>} the parsed beacon.
 */
function probeDiscovery(port) {
  return new Promise(resolve => {
    const socket = createSocket({ type: 'udp4' })
    const timer = setTimeout(() => {
      socket.close()
      resolve(null)
    }, 3000)
    socket.on('message', buffer => {
      clearTimeout(timer)
      socket.close()
      try {
        resolve(JSON.parse(buffer.toString('utf8')))
      } catch {
        resolve(null)
      }
    })
    socket.bind(0, '127.0.0.1', () => {
      socket.send(Buffer.from(PROBE_TEXT, 'utf8'), port, '127.0.0.1', () => {})
    })
  })
}

test('hub serves REST, MCP, long-poll tasks, peers, dispatch results, and discovery', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cells-interlinked-smoke-'))
  const statePath = join(directory, 'state.json')
  const config = makeConfig()
  let pumpOutcome = { delivered: false, reason: 'test did not bind a session' }
  const hub = {
    state: () => ({ bound: null, live: false }),
    bind: () => null,
    notifyTask: () => ({ delivered: true, sessionId: 'session-1' }),
    notifyBoard: message => ({ delivered: true, sessionId: 'session-1', message: message.id }),
    notifyDispatch: () => true,
    wake: () => ({ delivered: true, sessionId: 'session-1' }),
    inject: () => true,
    resolve: () => undefined,
  }
  const events = createEvents({ capacity: config.maxEventsBuffered })
  const blobs = createBlobStore({ directory: join(directory, 'files') })
  const store = new Store({
    persistPath: statePath,
    limits: { board: 50, pendingTasks: 10, messageChars: 1000, promptChars: 1000, answerChars: 2000 },
    events,
  })
  const describe = () => ({
    name: config.displayName,
    kind: 'dsh-cells-interlinked',
    version: '1.0.0',
    host: 'smoke',
    instanceId: store.instanceId,
    startedAt: store.startedAt,
    endpoints: { http: [base], primary: base, wellKnown: `${base}/.well-known/dsh-cells-interlinked`, mcp: `${base}/mcp`, api: `${base}/api/v1`, discoveryPort: config.discoveryPort },
    server: { started: true },
    discovery: { started: true, port: config.discoveryPort },
    hub: { bound: null, live: false },
    authentication: 'none',
    counts: { board: { count: 0, lastSeq: 0 }, tasks: { queued: 0, delivered: 0, settled: 0, total: 0 }, peers: 0, dispatches: { open: 0, total: 0 } },
    tools: [],
  })
  const collab = createCollab({ store, hub, config, describe, pump: () => pumpOutcome, blobs })
  const mcp = createMcp({ collab, config, describe })
  const httpApi = createHttpApi({ config, collab, mcp, events, describe })
  const discovery = createDiscovery({
    config,
    facts: () => ({ instanceId: store.instanceId, name: config.displayName, host: 'smoke', httpPort: httpApi.snapshot().port, discoveryPort: config.discoveryPort, startedAt: store.startedAt, tools: mcp.descriptor().map(tool => tool.name) }),
  })

  httpApi.start()
  discovery.start()
  await delay(120)
  const httpSnapshot = httpApi.snapshot()
  assert.equal(httpSnapshot.started, true, 'HTTP listener started')
  const base = `http://127.0.0.1:${httpSnapshot.port}`

  try {
    // --- descriptor ---
    const wellKnownResponse = await fetch(`${base}/.well-known/dsh-cells-interlinked`)
    assert.equal(wellKnownResponse.headers.get('x-cells-interlinked'), '1', 'responses carry the protocol marker header')
    const wellKnown = await wellKnownResponse.json()
    assert.equal(wellKnown.kind, 'dsh-cells-interlinked')
    assert.equal(wellKnown.authentication, 'none')
    assert.equal((await fetch(`${base}/api/v1/info`)).status, 200, '/api/v1/info mirrors the descriptor')

    // --- board ---
    const posted = await fetch(`${base}/api/v1/board`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello from a peer', name: 'Peer A', notify: true }),
    })
    assert.equal(posted.status, 201)
    const postedBody = await posted.json()
    assert.equal(postedBody.message.seq, 1)
    assert.equal(postedBody.message.from.name, 'Peer A')
    assert.equal(postedBody.announced.delivered, true)

    const missingText = await fetch(`${base}/api/v1/board`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Peer A' }),
    })
    assert.equal(missingText.status, 400, 'a board post without text is rejected as a caller error')

    const board = await (await fetch(`${base}/api/v1/board?since=0&limit=10`)).json()
    assert.equal(board.messages.length, 1)
    assert.equal(board.lastSeq, 1)

    // --- queued task + long poll ---
    const submitted = await fetch(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'summarize today', name: 'Peer A' }),
    })
    assert.equal(submitted.status, 202)
    const submittedBody = await submitted.json()
    const taskId = submittedBody.task.id
    assert.equal(submittedBody.task.status, 'queued')

    const queued = await (await fetch(`${base}/api/v1/tasks/${taskId}`)).json()
    assert.equal(queued.task.status, 'queued')

    // --- progress ---
    collab.taskProgress({ id: taskId, stage: 'reading files', percent: 40, note: 'two of five' })
    const progressBoard = await (await fetch(`${base}/api/v1/progress`)).json()
    const tracked = progressBoard.tasks.find(task => task.id === taskId)
    assert.equal(tracked.progress.stage, 'reading files')
    assert.equal(tracked.progress.percent, 40)
    assert.equal(tracked.progressHistory.length, 1)
    assert.equal(progressBoard.counts.tasks.queued, 1)
    assert.ok(progressBoard.files !== undefined, 'the board reports the file store')

    const waiting = fetch(`${base}/api/v1/tasks/${taskId}?wait=5`).then(response => response.json())
    await delay(200)
    store.settleTask(taskId, { status: 'done', answer: '42' })
    const settled = await waiting
    assert.equal(settled.task.status, 'done')
    assert.equal(settled.task.answer, '42')

    const results = await (await fetch(`${base}/api/v1/results`)).json()
    assert.ok(results.results.some(item => item.id === taskId && item.status === 'done'), 'settled work appears in the results view')

    const unknown = await (await fetch(`${base}/api/v1/tasks/t-nope`)).json()
    assert.equal(unknown.found, false)

    // --- peers ---
    const registered = await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Peer A', callbackUrl: 'http://127.0.0.1:9/dispatch', capabilities: ['summarize'], description: 'a smoke-test peer' }),
    })
    assert.equal(registered.status, 201)
    const peerBody = await registered.json()
    assert.equal(peerBody.peer.name, 'Peer A')
    assert.equal(peerBody.peer.callbackUrl, 'http://127.0.0.1:9/dispatch')
    assert.equal(peerBody.peer.description, 'a smoke-test peer')
    assert.equal(peerBody.peer.available, true)
    assert.equal(peerBody.peer.stats.dispatches, 0)

    const badCallback = await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Peer B', callbackUrl: 'file:///etc/passwd' }),
    })
    assert.equal(badCallback.status, 400)

    const peerList = await (await fetch(`${base}/api/v1/peers`)).json()
    assert.equal(peerList.peers.length, 1)
    assert.equal(peerList.peers[0].available, true)
    assert.deepEqual(peerList.peers[0].capabilities, ['summarize'])
    assert.equal(peerList.maxOpenDispatchesPerPeer, 1)

    // --- files ---
    const uploadResponse = await fetch(`${base}/api/v1/files?name=note.txt`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-cells-peer': 'Peer A' },
      body: 'hello file',
    })
    assert.equal(uploadResponse.status, 201)
    const uploaded = await uploadResponse.json()
    assert.equal(uploaded.file.name, 'note.txt')
    assert.equal(uploaded.file.mediaType, 'text/plain')
    assert.equal(uploaded.file.size, 10)

    const download = await fetch(`${base}/api/v1/files/${uploaded.file.id}`)
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('content-type'), 'text/plain')
    assert.equal(await download.text(), 'hello file')

    assert.equal((await fetch(`${base}/api/v1/files/f-nope`)).status, 404, 'an unknown file id is a 404')

    const oversized = await fetch(`${base}/api/v1/files?name=big.bin`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(config.maxFileBytes + 1024, 7),
    })
    assert.equal(oversized.status, 413, 'an upload over maxFileBytes is refused')

    const fileList = await (await fetch(`${base}/api/v1/files`)).json()
    assert.equal(fileList.files.length, 1)
    assert.equal(fileList.summary.count, 1)
    assert.equal(fileList.summary.bytes, 10)

    // --- dispatch result route ---
    const dispatch = store.addDispatch({ peer: peerBody.peer, prompt: 'check the queue' })
    const dispatchProgress = await fetch(`${base}/api/v1/dispatches/${dispatch.id}/progress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'asking the peer', percent: 50 }),
    })
    assert.equal(dispatchProgress.status, 200)
    assert.equal((await dispatchProgress.json()).dispatch.progress.stage, 'asking the peer')
    const result = await fetch(`${base}/api/v1/dispatches/${dispatch.id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'queue is clear' }),
    })
    assert.equal(result.status, 200)
    const resultBody = await result.json()
    assert.equal(resultBody.dispatch.status, 'answered')
    assert.equal(resultBody.dispatch.answer, 'queue is clear')

    // --- MCP ---
    const initialize = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } }),
    })).json()
    assert.equal(initialize.result.protocolVersion, '2025-06-18')
    assert.equal(initialize.result.serverInfo.name, 'dsh-cells-interlinked')

    const notified = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(notified.status, 202)
    assert.equal((await notified.text()).length, 0)

    const listed = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })).json()
    assert.equal(listed.result.tools.length, 11)
    for (const name of ['cells_task_submit', 'cells_progress', 'cells_file_list', 'cells_file_get', 'cells_file_upload', 'cells_peers']) {
      assert.ok(listed.result.tools.some(tool => tool.name === name), `${name} is served`)
    }

    const beforeMcpPost = await (await fetch(`${base}/api/v1/board?limit=1`)).json()
    const called = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cells-peer': 'Peer B' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cells_board_post', arguments: { text: 'mcp note' } } }),
    })).json()
    assert.equal(called.result.isError, false)
    const calledValue = JSON.parse(called.result.content[0].text)
    assert.equal(calledValue.message.from.name, 'Peer B')
    assert.equal(calledValue.message.seq, beforeMcpPost.lastSeq + 1, 'one MCP post appends exactly one board message')

    // --- MCP file transfer ---
    const inline = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cells-peer': 'Peer B' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'cells_file_upload', arguments: { name: 'mcp.txt', mediaType: 'text/plain', base64: Buffer.from('mcp bytes').toString('base64') } },
      }),
    })).json()
    assert.equal(inline.result.isError, false, inline.result.content?.[0]?.text)
    const inlineValue = JSON.parse(inline.result.content[0].text)
    assert.match(inlineValue.url, /\/api\/v1\/files\/f-/)

    const fetchedBytes = await (await fetch(inlineValue.url)).text()
    assert.equal(fetchedBytes, 'mcp bytes', 'the URL from MCP downloads the same bytes')

    const tooLargeInline = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'cells_file_upload', arguments: { name: 'huge.bin', base64: Buffer.alloc(config.maxInlineBytes + 10, 3).toString('base64') } },
      }),
    })).json()
    assert.equal(tooLargeInline.result.isError, true, 'an inline upload over maxInlineBytes is rejected with guidance')

    const unknownTool = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } }),
    })).json()
    assert.equal(unknownTool.result.isError, true)

    const unknownMethod = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'nope/nope' }),
    })).json()
    assert.equal(unknownMethod.error.code, -32601)

    // --- event stream ---
    const replay = await collectSse(`${base}/api/v1/events?since=0`, { until: 'event: board' })
    assert.equal(replay.ok, true, replay.text.slice(0, 200))
    assert.match(replay.text, /^id: \d+$/m, 'every event carries a resumable sequence id')
    const highest = Math.max(...[...replay.text.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])))
    assert.ok(highest > 0)

    const live = await collectSse(`${base}/api/v1/events?since=${highest}`, {
      until: 'event: file',
      trigger: async () => {
        await fetch(`${base}/api/v1/files?name=live.txt`, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'live',
        })
      },
    })
    assert.equal(live.ok, true, live.text.slice(0, 200))

    // --- discovery ---
    const discoverySnapshot = discovery.snapshot()
    assert.equal(discoverySnapshot.started, true)
    assert.ok(typeof discoverySnapshot.boundPort === 'number' && discoverySnapshot.boundPort > 0)
    const beacon = await probeDiscovery(discoverySnapshot.boundPort)
    assert.ok(beacon !== null, 'discovery answered the probe')
    assert.equal(beacon.type, BEACON_TYPE)
    assert.equal(beacon.httpPort, httpSnapshot.port)
    assert.ok(beacon.mcpUrl.endsWith('/mcp'))

    // --- state restore ---
    store.flush()
    const restored = new Store({
      persistPath: statePath,
      limits: { board: 50, pendingTasks: 10, messageChars: 1000, promptChars: 1000, answerChars: 2000 },
    })
    assert.equal(restored.listMessages({ since: 0, limit: 50 }).messages.length, store.listMessages({ since: 0, limit: 50 }).messages.length)
    assert.equal(restored.task(taskId).status, 'done')
    restored.dispose()
  } finally {
    discovery.stop()
    httpApi.stop()
    store.dispose()
  }
})

test('a delivered task is requeued when its hub session is gone, and settled on timeout', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cells-interlinked-timeout-'))
  const store = new Store({
    persistPath: join(directory, 'state.json'),
    limits: { board: 10, pendingTasks: 5, messageChars: 100, promptChars: 100, answerChars: 100 },
  })
  try {
    const task = store.submitTask({ from: { name: 'peer' }, prompt: 'do it' })
    store.markDelivered(task.id, 'session-1')
    assert.equal(store.task(task.id).status, 'delivered')

    const waiting = store.waitTask(task.id, { timeoutMs: 5000 })
    await delay(50)
    store.requeueTask(task.id)
    assert.equal(store.task(task.id).status, 'queued')

    const second = store.waitTask(task.id, { timeoutMs: 5000 })
    store.settleTask(task.id, { status: 'timeout', note: 'no answer' })
    const settled = await second
    assert.equal(settled.status, 'timeout')
    assert.equal((await waiting).status, 'timeout', 'an earlier waiter also observes the terminal state')
  } finally {
    store.dispose()
  }
})
