/**
 * Host-side integration test: activate the real plugin entry against a fake
 * Cordis context (no DSH, no network peer) and drive the whole loop — tool
 * registration, session binding, a peer task delivered as one wake-up prompt,
 * serialized queueing, the answer reaching a waiting peer, and teardown.
 *
 *   node test/host.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isTaskStale, lastActivityOf } from '../lib/store.js'

/** @param {number} ms - delay in milliseconds. */
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Poll a predicate until it holds; the listeners bind asynchronously, so a test
 * must wait for the `listening` callbacks rather than assume them.
 * @param {() => Promise<boolean> | boolean} predicate - condition.
 * @param {number} [timeoutMs] - total budget.
 * @returns {Promise<boolean>} whether it held within the budget.
 */
async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await delay(25)
  }
  return false
}

/**
 * Build a minimal context with the services the plugin injects.
 * @returns {{ ctx: object, tools: Map<string, object>, register: (agent: object) => void }} the fixture.
 */
function createFakeContext() {
  const tools = new Map()
  const agents = new Map()
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    agents: {
      get: id => agents.get(id),
      list: () => [...agents.values()],
    },
    logger: () => ({ info() {}, warn() {} }),
  }
  return {
    ctx,
    tools,
    register(agent) {
      agents.set(agent.session.id, agent)
      return () => agents.delete(agent.session.id)
    },
  }
}

/**
 * Create a fake hub agent that records what the plugin delivers.
 * @param {string} id - session id.
 * @param {string} [cwd] - workspace directory reported by the session header.
 * @returns {{ agent: object, followups: string[], injections: string[] }} the fixture.
 */
function createFakeAgent(id, cwd) {
  const followups = []
  const injections = []
  return {
    followups,
    injections,
    agent: {
      session: { id, ...(cwd === undefined ? {} : { header: { cwd } }) },
      status: 'idle',
      followup(message) {
        followups.push(message.content.map(block => block.text).join('\n'))
      },
      inject(message) {
        injections.push(message.content.map(block => block.text).join('\n'))
      },
    },
  }
}

/**
 * Start a tiny peer endpoint that records the dispatches it receives.
 * @param {(body: object, index: number) => { status: number, body: string }} respond - reply policy.
 * @returns {Promise<{ port: number, received: object[], close: () => void }>} the fixture.
 */
async function startPeer(respond) {
  const received = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', chunk => {
      raw += chunk
    })
    request.on('end', () => {
      const body = JSON.parse(raw)
      received.push(body)
      const reply = respond(body, received.length - 1)
      response.writeHead(reply.status, { 'content-type': 'application/json' })
      response.end(reply.body)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, received, close: () => server.close() }
}

/**
 * Point the plugin at a throwaway DSH home with test settings.
 * @returns {{ home: string, configPath: string }} the prepared home.
 */
function prepareHome() {
  const home = mkdtempSync(join(tmpdir(), 'cells-interlinked-home-'))
  const directory = join(home, 'dsh-cells-interlinked')
  mkdirSync(directory, { recursive: true })
  const configPath = join(directory, 'config.json')
  writeFileSync(configPath, JSON.stringify({
    enabled: true,
    bindAddress: '127.0.0.1',
    httpPort: 0,
    discoveryPort: 0,
    wakeOnTask: true,
    wakeOnBoardPost: false,
    taskTimeoutMs: 600000,
    requestLimitPerMinute: 10000,
  }, null, 2), 'utf8')
  process.env.DSH_HOME = home
  return { home, configPath }
}

test('apply() registers tools, binds a session, and round-trips a peer task', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const { ctx, tools, register } = createFakeContext()
  const { agent, followups, injections } = createFakeAgent('session-test-1')
  register(agent)

  const dispose = apply(ctx, {})
  assert.ok(typeof dispose === 'function', 'apply returns its disposer')
  let baseUrl = null

  try {
    assert.deepEqual([...tools.keys()].sort(), [
      'cells_bind',
      'cells_board',
      'cells_changes',
      'cells_dispatch',
      'cells_files',
      'cells_notify',
      'cells_peers',
      'cells_status',
      'cells_task_progress',
      'cells_task_reply',
      'cells_tasks',
    ])

    const ready = await waitUntil(async () => {
      const probe = await tools.get('cells_status').execute({}, {})
      return probe.server.started === true && probe.discovery.started === true
    })
    assert.ok(ready, 'both listeners are up')

    const status = await tools.get('cells_status').execute({}, {})
    assert.equal(status.server.started, true, 'the HTTP listener is running')
    assert.equal(status.discovery.started, true, 'the discovery socket is running')
    assert.equal(status.hub.bound, null, 'nothing is bound before cells_bind')
    const base = `http://127.0.0.1:${status.server.port}`
    baseUrl = base

    // Binding this session is what makes peer work arrive here.
    const bound = await tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    assert.equal(bound.bound, 'session-test-1')
    assert.equal(bound.live, true)

    // A peer submits the first task: it must reach the bound session as one prompt.
    const first = await (await fetch(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'summarize the workspace', name: 'Peer X' }),
    })).json()
    assert.equal(first.task.status, 'delivered')
    assert.equal(followups.length, 1, 'the hub session was woken once')
    assert.match(followups[0], /task t-/)
    assert.match(followups[0], /Peer X/)
    assert.match(followups[0], /<<<PEER CONTENT/)
    assert.match(followups[0], /cells_task_reply/)
    assert.match(followups[0], /summarize the workspace/)

    // Progress is reported by the hub agent and lands on the task.
    const progress = await tools.get('cells_task_progress').execute({ taskId: first.task.id, stage: 'reading the workspace', percent: 30 }, {})
    assert.equal(progress.task.progress.stage, 'reading the workspace')
    assert.equal(progress.task.progress.percent, 30)

    // A second task waits: only one task is handed over at a time.
    const second = await (await fetch(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'second task', name: 'Peer Y' }),
    })).json()
    assert.equal(second.task.status, 'queued')
    assert.equal(followups.length, 1, 'no second wake-up while one task is in flight')

    // Answering the first task releases the queue and settles the waiting peer.
    const waiting = fetch(`${base}/api/v1/tasks/${first.task.id}?wait=5`).then(response => response.json())
    await delay(100)
    const replied = await tools.get('cells_task_reply').execute({ taskId: first.task.id, answer: 'the workspace is small' }, {})
    assert.equal(replied.task.status, 'done')
    const settled = await waiting
    assert.equal(settled.task.answer, 'the workspace is small')

    assert.equal(followups.length, 2, 'the next queued task was handed over')
    assert.match(followups[1], /second task/)
    const listed = await tools.get('cells_tasks').execute({}, {})
    assert.equal(listed.tasks.find(task => task.id === second.task.id).status, 'delivered')

    // A plain note waits on the board; only `notify` asks the hub agent to look.
    await fetch(`${base}/api/v1/board`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'a quiet note', name: 'Peer Z' }),
    })
    assert.equal(injections.length, 0, 'a plain board note disturbs neither a turn nor the inbox')

    const notified = await (await fetch(`${base}/api/v1/board`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'look at this', name: 'Peer Z', notify: true }),
    })).json()
    assert.equal(notified.message.seq > 0, true)
    assert.equal(injections.length, 1, 'a notified note arrives as context while wakeOnBoardPost is false')
    assert.match(injections[0], /look at this/)

    const board = await tools.get('cells_board').execute({ action: 'read' }, {})
    assert.equal(board.messages.at(-1).text, 'look at this')

    // Posting from the hub agent works and is attributed to it.
    const posted = await tools.get('cells_board').execute({ action: 'post', text: 'acknowledged' }, {})
    assert.equal(posted.message.from.name, 'main agent')

    // Clearing the binding parks further tasks in the queue.
    await tools.get('cells_bind').execute({ action: 'clear' }, { agent })
    const third = await (await fetch(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'third task', name: 'Peer W' }),
    })).json()
    assert.equal(third.task.status, 'queued')
  } finally {
    dispose()
  }

  assert.ok(baseUrl !== null)
  await assert.rejects(
    fetch(`${baseUrl}/api/v1/health`, { signal: AbortSignal.timeout(2000) }),
    'the listener is closed after dispose',
  )
})

test('files are shared from the workspace and taken back, never from an arbitrary path', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const workspace = mkdtempSync(join(tmpdir(), 'cells-workspace-'))
  const { agent } = createFakeAgent('session-files-1', workspace)
  fixture.register(agent)

  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready, 'the listener is up')
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    const files = fixture.tools.get('cells_files')

    writeFileSync(join(workspace, 'notes.md'), '# notes\nhello peers\n', 'utf8')
    const shared = await files.execute({ action: 'share', path: 'notes.md', note: 'demo' }, { agent })
    assert.equal(shared.file.name, 'notes.md')
    assert.equal(shared.file.mediaType, 'text/markdown')
    assert.ok(shared.file.size > 0)

    const listed = await files.execute({ action: 'list' }, { agent })
    assert.equal(listed.files.length, 1)

    // An absolute path outside the workspace is refused, even though the Host
    // process itself could read it.
    const outsideDirectory = mkdtempSync(join(tmpdir(), 'cells-outside-'))
    const outsideFile = join(outsideDirectory, 'secret.txt')
    writeFileSync(outsideFile, 'nope', 'utf8')
    await assert.rejects(files.execute({ action: 'share', path: outsideFile }, { agent }), /must be a file inside/)

    const taken = await files.execute({ action: 'take', fileId: shared.file.id }, { agent })
    assert.ok(taken.saved.path.startsWith(workspace), 'the copy landed inside the workspace')
    assert.match(taken.saved.path, /\.cells-inbox/)
    assert.equal(readFileSync(taken.saved.path, 'utf8'), '# notes\nhello peers\n')

    await assert.rejects(
      files.execute({ action: 'take', fileId: shared.file.id, dest: '../escape.txt' }, { agent }),
      /must stay inside/,
    )
  } finally {
    dispose()
  }
})

test('a new instance supersedes the previous one instead of losing the port', async () => {
  const { home } = prepareHome()
  const { apply } = await import('../index.js')

  const firstContext = createFakeContext()
  const firstDispose = apply(firstContext.ctx, {})
  const firstStatus = await waitUntil(async () => {
    const probe = await firstContext.tools.get('cells_status').execute({}, {})
    return probe.server.started === true
  })
  assert.ok(firstStatus)
  const firstReport = await firstContext.tools.get('cells_status').execute({}, {})
  const port = firstReport.server.port
  assert.ok(port > 0)

  // Pin the next instance to the same port: it must stop the first one first.
  writeFileSync(join(home, 'dsh-cells-interlinked', 'config.json'), JSON.stringify({
    enabled: true,
    bindAddress: '127.0.0.1',
    httpPort: port,
    discoveryPort: 0,
  }), 'utf8')

  const secondContext = createFakeContext()
  const secondDispose = apply(secondContext.ctx, {})
  const secondReady = await waitUntil(async () => {
    const probe = await secondContext.tools.get('cells_status').execute({}, {})
    return probe.server.started === true
  })
  assert.ok(secondReady, 'the second instance bound the same port')

  try {
    const secondReport = await secondContext.tools.get('cells_status').execute({}, {})
    assert.equal(secondReport.server.port, port)
    assert.equal(secondReport.server.error, null, 'no EADDRINUSE: the first instance released the port')
    const health = await (await fetch(`http://127.0.0.1:${port}/api/v1/health`)).json()
    assert.equal(health.ok, true)
  } finally {
    secondDispose()
    firstDispose()
  }
})

test('progress extends the task timeout budget', () => {
  const task = { at: 1000, deliveredAt: 2000, progress: { at: 5000 } }
  assert.equal(lastActivityOf(task), 5000, 'the latest progress update is the activity mark')
  assert.equal(isTaskStale(task, 5900, 1000), false)
  assert.equal(isTaskStale(task, 6100, 1000), true)
  assert.equal(lastActivityOf({ at: 1000, deliveredAt: 2000, progress: null }), 2000, 'without progress the handover counts')
  assert.equal(lastActivityOf({ at: 1000 }), 1000)
})

test('a dispatch waits for a late answer, and only an unattended answer wakes the hub', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent, followups } = createFakeAgent('session-dispatch-1')
  fixture.register(agent)

  // A peer that always accepts and answers later through the reply URL.
  const received = []
  const peerServer = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => {
      body += chunk
    })
    request.on('end', () => {
      received.push(JSON.parse(body))
      response.writeHead(202)
      response.end()
    })
  })
  await new Promise(resolve => peerServer.listen(0, '127.0.0.1', resolve))
  const peerPort = peerServer.address().port

  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready)
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'slow peer', callbackUrl: `http://127.0.0.1:${peerPort}/dispatch` }),
    })

    const reply = async (dispatchId, answer) => {
      const response = await fetch(`${base}/api/v1/dispatches/${dispatchId}/result`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer }),
      })
      assert.equal(response.status, 200)
    }

    // Case 1: the tool call itself holds the wait, so the answer must not wake.
    const first = fixture.tools.get('cells_dispatch').execute({ target: 'slow peer', prompt: 'check the log', waitSeconds: 5 }, { agent })
    assert.ok(await waitUntil(() => received.length > 0), 'the peer received the dispatch')
    await delay(100)
    await reply(received[0].dispatchId, 'the log is clean')
    const waited = await first
    assert.equal(waited.dispatches[0].status, 'answered')
    assert.equal(waited.dispatches[0].answer, 'the log is clean')
    assert.equal(followups.length, 0, 'a waiting caller is not woken twice')

    // Case 2: nobody waits, so the answer wakes the session by itself.
    const second = await fixture.tools.get('cells_dispatch').execute({ target: 'slow peer', prompt: 'second job', waitSeconds: 0 }, { agent })
    assert.equal(second.dispatches[0].status, 'sent')
    await reply(received[1].dispatchId, 'second answer')
    assert.ok(await waitUntil(() => followups.length > 0), 'an unattended answer wakes the hub')
    assert.match(followups[0], /second answer/)
    assert.match(followups[0], /untrusted peer data/)
  } finally {
    peerServer.close()
    dispose()
  }
})

test('the peer roster reports declared capabilities and the hub measured record', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent } = createFakeAgent('session-peers-1')
  fixture.register(agent)
  const peer = await startPeer(() => ({ status: 200, body: JSON.stringify({ answer: 'done' }) }))
  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready)
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'summarizer',
        callbackUrl: `http://127.0.0.1:${peer.port}/dispatch`,
        capabilities: ['summarize'],
        description: 'summarizes long logs',
      }),
    })

    const before = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(before.peers.length, 1)
    assert.deepEqual(before.peers[0].capabilities, ['summarize'])
    assert.equal(before.peers[0].description, 'summarizes long logs')
    assert.equal(before.peers[0].available, true)
    assert.equal(before.peers[0].stats.dispatches, 0)

    const outcome = await fixture.tools.get('cells_dispatch').execute({ target: 'summarizer', prompt: 'summarize this', waitSeconds: 0 }, { agent })
    assert.equal(outcome.dispatches[0].status, 'answered')

    const after = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(after.peers[0].stats.dispatches, 1)
    assert.equal(after.peers[0].stats.answered, 1)
    assert.equal(after.peers[0].stats.open, 0)
    assert.equal(typeof after.peers[0].stats.avgLatencyMs, 'number')
    assert.equal(typeof after.peers[0].stats.lastAnswerAt, 'number')
  } finally {
    peer.close()
    dispose()
  }
})

test('dispatch skips busy peers, keeps one task each, and filters by capability', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent } = createFakeAgent('session-busy-1')
  fixture.register(agent)
  const accept = () => ({ status: 202, body: '' })
  const alpha = await startPeer(accept)
  const beta = await startPeer(accept)
  const gamma = await startPeer(accept)
  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready)
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    const roster = [['alpha', alpha, ['text']], ['beta', beta, ['text']], ['gamma', gamma, ['translate']]]
    for (const [name, peer, capabilities] of roster) {
      await fetch(`${base}/api/v1/peers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, callbackUrl: `http://127.0.0.1:${peer.port}/dispatch`, capabilities }),
      })
    }

    const first = await fixture.tools.get('cells_dispatch').execute({ target: 'all', prompt: 'job one', waitSeconds: 0 }, { agent })
    assert.equal(first.dispatches.length, 3, 'every idle peer receives one task')

    const busy = await fixture.tools.get('cells_peers').execute({}, {})
    assert.ok(busy.peers.every(peer => peer.available === false), 'all three are now busy')
    assert.ok(busy.peers.every(peer => peer.stats.open === 1))

    await assert.rejects(
      fixture.tools.get('cells_dispatch').execute({ target: 'all', prompt: 'job two', waitSeconds: 0 }, { agent }),
      /no peer can take a dispatch right now/,
      'a second fan-out with everyone busy is refused instead of queued',
    )

    const answer = async peerName => {
      const dispatch = first.dispatches.find(item => item.peerName === peerName)
      const response = await fetch(`${base}/api/v1/dispatches/${dispatch.id}/result`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: `${peerName} done` }),
      })
      assert.equal(response.status, 200)
    }
    await answer('alpha')
    const second = await fixture.tools.get('cells_dispatch').execute({ target: 'all', prompt: 'job three', waitSeconds: 0 }, { agent })
    assert.equal(second.dispatches.length, 1, 'only the freed peer takes the next task')
    assert.equal(second.dispatches[0].peerName, 'alpha')
    assert.equal(second.skipped.length, 2)

    await answer('gamma')
    const filtered = await fixture.tools.get('cells_dispatch').execute({ target: 'all', capabilities: ['translate'], prompt: 'translate this', waitSeconds: 0 }, { agent })
    assert.equal(filtered.dispatches.length, 1)
    assert.equal(filtered.dispatches[0].peerName, 'gamma', 'the capability filter reaches the translator')

    await assert.rejects(
      fixture.tools.get('cells_dispatch').execute({ targets: ['beta'], prompt: 'job four', waitSeconds: 0 }, { agent }),
      /no peer can take a dispatch right now/,
      'an explicitly named busy peer is reported, not queued',
    )
  } finally {
    alpha.close()
    beta.close()
    gamma.close()
    dispose()
  }
})

test('a peer without a callback receives through its inbox, leased and re-delivered only when it must be', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent, followups } = createFakeAgent('session-inbox-1')
  fixture.register(agent)
  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready)
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })

    // No callbackUrl: this peer can only pull.
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'pull-peer', capabilities: ['echo'] }),
    })
    const roster = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(roster.peers[0].delivery, 'inbox')
    assert.equal(roster.peers[0].available, true)

    const sent = await fixture.tools.get('cells_dispatch').execute({ target: 'pull-peer', prompt: 'hello inbox', waitSeconds: 0 }, { agent })
    assert.equal(sent.dispatches[0].status, 'queued')
    assert.equal(sent.dispatches[0].delivery, 'inbox')

    const taken = await (await fetch(`${base}/api/v1/inbox?peer=pull-peer&wait=0&lease=60000`)).json()
    assert.equal(taken.message.id, sent.dispatches[0].id)
    assert.equal(taken.message.prompt, 'hello inbox')
    assert.ok(taken.message.leasedUntil > Date.now())

    const again = await (await fetch(`${base}/api/v1/inbox?peer=pull-peer&wait=0`)).json()
    assert.equal(again.message, null, 'a leased message is not handed out twice')

    await fetch(`${base}/api/v1/dispatches/${taken.message.id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'inbox answer' }),
    })
    const after = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(after.peers[0].stats.answered, 1)
    assert.equal(after.peers[0].available, true)
    assert.ok(await waitUntil(() => followups.length > 0), 'an unattended inbox answer wakes the hub')
  } finally {
    dispose()
  }
})

test('a dispatch carries files out and brings produced files back', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent } = createFakeAgent('session-files-dispatch-1')
  fixture.register(agent)
  const received = []
  const peer = await startPeer(body => {
    received.push(body)
    return { status: 202, body: '' }
  })
  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready)
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'coder', callbackUrl: `http://127.0.0.1:${peer.port}/dispatch`, capabilities: ['code'] }),
    })

    const uploaded = await (await fetch(`${base}/api/v1/files?name=source.ts`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'export const x = 1',
    })).json()
    const withFile = await fixture.tools.get('cells_status').execute({}, {})
    assert.equal(withFile.counts.files.count, 1, 'status reports the stored files instead of always zero')

    const sent = await fixture.tools.get('cells_dispatch').execute({
      target: 'coder',
      prompt: 'add tests',
      files: [uploaded.file.id],
      waitSeconds: 0,
    }, { agent })
    assert.equal(sent.dispatches[0].files.length, 1, 'the dispatch view carries the attached file')
    assert.equal(received.length, 1)
    assert.equal(received[0].files.length, 1, 'the payload carries the file')
    assert.equal(received[0].files[0].name, 'source.ts')
    assert.match(received[0].files[0].url, /\/api\/v1\/files\/f-/)

    const produced = await (await fetch(`${base}/api/v1/files?name=source.test.ts&dispatchId=${sent.dispatches[0].id}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'test("x", () => {})',
    })).json()

    await fetch(`${base}/api/v1/dispatches/${sent.dispatches[0].id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'tests added', files: [produced.file.id] }),
    })

    const board = await (await fetch(`${base}/api/v1/progress`)).json()
    const dispatch = board.dispatches.find(item => item.id === sent.dispatches[0].id)
    assert.equal(dispatch.status, 'answered')
    assert.equal(dispatch.files.length, 2, 'the sent file and the produced file are both attached')
    assert.ok(dispatch.files.some(file => file.name === 'source.test.ts'))
    assert.equal(produced.file.dispatchId, sent.dispatches[0].id, 'a produced file remembers its dispatch')

    const bytes = await (await fetch(`${base}/api/v1/files/${produced.file.id}`)).text()
    assert.equal(bytes, 'test("x", () => {})')
  } finally {
    peer.close()
    dispose()
  }
})

test('a returned file is attributed to its peer and applied optimistically', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const workspace = mkdtempSync(join(tmpdir(), 'cells-changes-'))
  const { agent } = createFakeAgent('session-changes-1', workspace)
  fixture.register(agent)
  const received = []
  const peer = await startPeer(body => {
    received.push(body)
    return { status: 202, body: '' }
  })
  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready)
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'coder', callbackUrl: `http://127.0.0.1:${peer.port}/dispatch`, capabilities: ['code'] }),
    })

    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(join(workspace, 'src', 'app.ts'), 'export const a = 1\nexport const b = 2\n')
    const shared = await fixture.tools.get('cells_files').execute({ action: 'share', path: 'src/app.ts' }, { agent })
    assert.equal(shared.file.path, 'src/app.ts', 'a shared file remembers where it came from')

    const sent = await fixture.tools.get('cells_dispatch').execute({ target: 'coder', prompt: 'add c', files: [shared.file.id], waitSeconds: 0 }, { agent })
    assert.equal(received.length, 1)
    assert.equal(received[0].files[0].path, 'src/app.ts', 'the payload tells the peer which workspace path it is editing')

    const returned = await (await fetch(`${base}/api/v1/files?name=src/app.ts&path=src/app.ts&dispatchId=${sent.dispatches[0].id}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'export const a = 1\nexport const b = 2\nexport const c = 3\n',
    })).json()
    const settled = await (await fetch(`${base}/api/v1/dispatches/${sent.dispatches[0].id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'added c', files: [returned.file.id] }),
    })).json()

    assert.equal(settled.change.peerName, 'coder')
    assert.equal(settled.change.files[0].status, 'applied', JSON.stringify(settled.change.files[0]))
    assert.equal(settled.change.files[0].action, 'modify')
    assert.equal(settled.change.files[0].added, 1)
    assert.equal(settled.change.files[0].removed, 0)
    assert.match(settled.change.files[0].diff, /^\+export const c = 3$/m)
    assert.equal(
      readFileSync(join(workspace, 'src', 'app.ts'), 'utf8'),
      'export const a = 1\nexport const b = 2\nexport const c = 3\n',
      'the peer change landed in the workspace',
    )

    const log = await fixture.tools.get('cells_changes').execute({}, {})
    assert.equal(log.changes.length, 1)
    assert.equal(log.changes[0].peerName, 'coder')
    assert.equal(log.changes[0].dispatchId, sent.dispatches[0].id)

    // The workspace drifts after the next dispatch, so the returned file must be refused.
    writeFileSync(join(workspace, 'src', 'app.ts'), 'export const a = 99\n')
    const shared2 = await fixture.tools.get('cells_files').execute({ action: 'share', path: 'src/app.ts' }, { agent })
    const sent2 = await fixture.tools.get('cells_dispatch').execute({ target: 'coder', prompt: 'again', files: [shared2.file.id], waitSeconds: 0 }, { agent })
    writeFileSync(join(workspace, 'src', 'app.ts'), 'export const a = 100\n')
    const returned2 = await (await fetch(`${base}/api/v1/files?name=src/app.ts&path=src/app.ts&dispatchId=${sent2.dispatches[0].id}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'export const a = 1\n',
    })).json()
    const settled2 = await (await fetch(`${base}/api/v1/dispatches/${sent2.dispatches[0].id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'reverted a', files: [returned2.file.id] }),
    })).json()

    assert.equal(settled2.change.files[0].status, 'conflict')
    assert.match(settled2.change.files[0].reason, /changed in the workspace since this dispatch/)
    assert.equal(readFileSync(join(workspace, 'src', 'app.ts'), 'utf8'), 'export const a = 100\n', 'a conflict never overwrites local work')

    const after = await fixture.tools.get('cells_changes').execute({ full: true }, {})
    assert.equal(after.changes.length, 2)
    assert.equal(after.changes[1].summary.conflicts, 1)
  } finally {
    peer.close()
    dispose()
  }
})

test('a notification reaches a peer without asking it for work', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent } = createFakeAgent('session-notify-1')
  fixture.register(agent)
  const received = []
  const peer = await startPeer(body => {
    received.push(body)
    return { status: 202, body: '' }
  })
  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready)
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'watcher', callbackUrl: `http://127.0.0.1:${peer.port}/dispatch`, capabilities: ['watch'] }),
    })

    const sent = await fixture.tools.get('cells_notify').execute({ target: 'watcher', text: 'build is green', waitSeconds: 0 }, { agent })
    assert.equal(sent.dispatches[0].kind, 'notify')
    assert.equal(sent.dispatches[0].status, 'sent')
    assert.equal(received.length, 1)
    assert.equal(received[0].kind, 'notify', 'the payload tells the peer it is a notification')
    assert.equal(received[0].prompt, 'build is green')

    await fetch(`${base}/api/v1/dispatches/${sent.dispatches[0].id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'noted' }),
    })
    const roster = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(roster.peers[0].stats.notified, 1)
    assert.equal(roster.peers[0].stats.answered, 0, 'a notification is not a worker answer')
    assert.equal(roster.peers[0].stats.failed, 0)
    assert.equal(roster.peers[0].available, true)
  } finally {
    peer.close()
    dispose()
  }
})

test('a silent peer is marked stale, a failure is remembered, and the entry can be removed', async () => {
  const { configPath } = prepareHome()
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  writeFileSync(configPath, JSON.stringify({ ...config, peerStaleAfterMs: 300 }, null, 2), 'utf8')
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent } = createFakeAgent('session-stale-1')
  fixture.register(agent)
  const dispose = apply(fixture.ctx, {})
  try {
    const ready = await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready)
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })

    // A callback URL on a closed port stands in for a bridge that died.
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ghost', callbackUrl: 'http://127.0.0.1:1/dispatch' }),
    })

    let roster = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(roster.peers[0].stale, false, 'a fresh registration is not stale')
    assert.equal(roster.peers[0].available, true)

    const sent = await fixture.tools.get('cells_dispatch').execute({ target: 'ghost', prompt: 'hi', waitSeconds: 0 }, { agent })
    assert.equal(sent.dispatches[0].status, 'failed')

    roster = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(roster.peers[0].stats.failed, 1)
    assert.equal(typeof roster.peers[0].lastError.message, 'string', 'the failure reason is kept on the peer')
    assert.match(roster.peers[0].lastError.message, /fetch failed|ECONNREFUSED/i)

    await new Promise(resolve => setTimeout(resolve, 400))
    roster = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(roster.peers[0].stale, true, 'silence past peerStaleAfterMs marks it stale')
    assert.equal(roster.peers[0].available, false)
    assert.ok(roster.peers[0].seenSecondsAgo >= 0)

    // A broadcast no longer wastes a POST on it, and says why.
    await assert.rejects(
      () => fixture.tools.get('cells_dispatch').execute({ target: 'all', prompt: 'hi', waitSeconds: 0 }, { agent }),
      /stale: last heard/,
    )

    const removed = await fixture.tools.get('cells_peers').execute({ action: 'remove', name: 'ghost' }, {})
    assert.equal(removed.removed, true)
    roster = await fixture.tools.get('cells_peers').execute({}, {})
    assert.equal(roster.peers.length, 0)

    // The HTTP route does the same, and admits when nothing matched.
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'dead2', callbackUrl: 'http://127.0.0.1:1/x' }),
    })
    const deleted = await fetch(`${base}/api/v1/peers/dead2`, { method: 'DELETE' })
    assert.equal(deleted.status, 200)
    assert.equal((await deleted.json()).removed, true)
    const missing = await fetch(`${base}/api/v1/peers/dead2`, { method: 'DELETE' })
    assert.equal(missing.status, 404)
  } finally {
    dispose()
  }
})

test('a peer that accepts with 202 has not answered yet', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent } = createFakeAgent('session-202-1')
  fixture.register(agent)
  const peer = await startPeer(() => ({ status: 202, body: '{"accepted":true}' }))
  const dispose = apply(fixture.ctx, {})
  try {
    assert.ok(await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true))
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'acceptor', callbackUrl: `http://127.0.0.1:${peer.port}/dispatch` }),
    })

    const sent = await fixture.tools.get('cells_dispatch').execute({ target: 'acceptor', prompt: 'do it', waitSeconds: 0 }, { agent })
    assert.equal(sent.dispatches[0].status, 'sent', 'a 202 is an acceptance, not an answer')
    assert.equal(sent.dispatches[0].answer, null)

    const answered = await (await fetch(`${base}/api/v1/dispatches/${sent.dispatches[0].id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'the real answer' }),
    })).json()
    assert.equal(answered.duplicate, undefined, 'the later answer is not a duplicate')
    assert.equal(answered.dispatch.status, 'answered')
    assert.equal(answered.dispatch.answer, 'the real answer')

    // A notification accepted with 202 settles as noted when the ack arrives.
    const notified = await fixture.tools.get('cells_notify').execute({ target: 'acceptor', text: 'fyi', waitSeconds: 0 }, { agent })
    assert.equal(notified.dispatches[0].status, 'sent')
    const noted = await (await fetch(`${base}/api/v1/dispatches/${notified.dispatches[0].id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'noted' }),
    })).json()
    assert.equal(noted.dispatch.status, 'noted')
  } finally {
    peer.close()
    dispose()
  }
})

test('a peer that answers inline with 200 needs no second round trip', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent } = createFakeAgent('session-inline-1')
  fixture.register(agent)
  const peer = await startPeer(() => ({ status: 200, body: JSON.stringify({ answer: 'inline answer' }) }))
  const dispose = apply(fixture.ctx, {})
  try {
    assert.ok(await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true))
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'inline', callbackUrl: `http://127.0.0.1:${peer.port}/dispatch` }),
    })
    const sent = await fixture.tools.get('cells_dispatch').execute({ target: 'inline', prompt: 'do it', waitSeconds: 0 }, { agent })
    assert.equal(sent.dispatches[0].status, 'answered')
    assert.equal(sent.dispatches[0].answer, 'inline answer')
  } finally {
    peer.close()
    dispose()
  }
})

test('the hub serves a readable overview page and never writes an empty board entry', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const fixture = createFakeContext()
  const { agent } = createFakeAgent('session-view-1')
  fixture.register(agent)
  const peer = await startPeer(() => ({ status: 202, body: '' }))
  const dispose = apply(fixture.ctx, {})
  try {
    assert.ok(await waitUntil(async () => (await fixture.tools.get('cells_status').execute({}, {})).server.started === true))
    const report = await fixture.tools.get('cells_status').execute({}, {})
    const base = `http://127.0.0.1:${report.server.port}`
    assert.match(report.endpoints.view, /\/view$/, 'status advertises the page')
    await fixture.tools.get('cells_bind').execute({ action: 'bind' }, { agent })
    await fetch(`${base}/api/v1/peers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'watcher', callbackUrl: `http://127.0.0.1:${peer.port}/dispatch`, capabilities: ['watch'] }),
    })

    // A notification with no text in its acknowledgement must not dirty the board.
    const sent = await fixture.tools.get('cells_notify').execute({ target: 'watcher', text: 'heads up', waitSeconds: 0 }, { agent })
    await fetch(`${base}/api/v1/dispatches/${sent.dispatches[0].id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'noted' }),
    })
    const board = await (await fetch(`${base}/api/v1/board?limit=50`)).json()
    assert.ok(board.messages.length > 0, 'the dispatch notice is still recorded')
    for (const message of board.messages) {
      assert.equal(typeof message.text, 'string')
      assert.ok(message.text.length > 0, 'an empty board entry was written')
    }

    const page = await fetch(`${base}/view`)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type') ?? '', /text\/html/)
    const html = await page.text()
    assert.match(html, /<title>/)
    assert.match(html, /\/api\/v1\/board/, 'the page reads the same public routes a script would')
    assert.match(html, /\/api\/v1\/progress/)
    assert.match(html, /read-only/)
  } finally {
    peer.close()
    dispose()
  }
})

test('a loopback bind serves localhost only and advertises nothing', async () => {
  prepareHome()
  const { apply } = await import('../index.js')
  const { ctx, tools } = createFakeContext()
  const dispose = apply(ctx, {})
  try {
    const ready = await waitUntil(async () => (await tools.get('cells_status').execute({}, {})).server.started === true)
    assert.ok(ready, 'the listener is up')
    const status = await tools.get('cells_status').execute({}, {})
    assert.equal(status.endpoints.exposure, 'localhost')
    assert.match(status.endpoints.http[0], /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(status.discovery.started, true, 'the socket still listens so a local scanner is answered promptly')
    assert.equal(status.discovery.ready, false, 'a local-only hub has no address to advertise')
    assert.equal(status.discovery.beaconing, false)
  } finally {
    dispose()
  }
})

test('apply() starts nothing when the stored config disables the hub', async () => {
  const { home } = prepareHome()
  writeFileSync(join(home, 'dsh-cells-interlinked', 'config.json'), JSON.stringify({ enabled: false }), 'utf8')
  const { apply } = await import('../index.js')
  const { ctx, tools } = createFakeContext()
  const result = apply(ctx, {})
  assert.equal(result, undefined)
  assert.equal(tools.size, 0)
})
