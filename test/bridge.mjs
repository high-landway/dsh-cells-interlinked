/**
 * Peer-bridge test: a fake hub records what the bridge registers, reports, and
 * answers, and the bridge is driven through both of its hooks.
 *
 *   node test/bridge.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULTS, createBridge } from '../peer/bridge.mjs'

/**
 * Poll until the predicate holds.
 * @param {() => boolean} predicate - condition.
 * @param {number} [timeoutMs] - budget.
 * @returns {Promise<boolean>} whether it held.
 */
async function waitUntil(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return false
}

/**
 * Start a fake hub that records registrations, progress posts, and results.
 * @returns {Promise<{ url: string, state: object, close: () => void }>} the hub.
 */
async function startHub() {
  const state = { registrations: [], progress: [], results: [], inbox: [], uploads: [] }
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', chunk => {
      raw += chunk
    })
    request.on('end', () => {
      let body = {}
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw)
        } catch {
          body = {}
        }
      }
      const url = request.url ?? ''
      if (url.startsWith('/api/v1/files') && request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('hello from the hub')
        return
      }
      if (url.startsWith('/api/v1/files') && request.method === 'POST') {
        state.uploads.push({ url, body: raw })
        response.writeHead(201, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ file: { id: `f-produced-${state.uploads.length}`, name: 'uploaded' } }))
        return
      }
      if (url === '/api/v1/peers') {
        state.registrations.push(body)
        response.writeHead(201, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ peer: { id: 'peer-test', name: body.name, callbackUrl: body.callbackUrl, available: true } }))
        return
      }
      const progress = /^\/api\/v1\/dispatches\/([^/]+)\/progress$/.exec(url)
      if (progress !== null) {
        state.progress.push({ id: progress[1], body })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"dispatch":{}}')
        return
      }
      if (url.startsWith('/api/v1/inbox')) {
        const message = state.inbox.shift() ?? null
        state.inboxPolls = (state.inboxPolls ?? 0) + 1
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message }))
        return
      }
      const result = /^\/api\/v1\/dispatches\/([^/]+)\/result$/.exec(url)
      if (result !== null) {
        state.results.push({ id: result[1], body })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"dispatch":{}}')
        return
      }
      response.writeHead(404)
      response.end('{}')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    close: () => server.close(),
  }
}

/**
 * Build one dispatch payload.
 * @param {string} hubUrl - fake hub base.
 * @param {{ id: string, prompt: string }} input - dispatch identity.
 * @returns {object} the payload.
 */
function dispatchPayload(hubUrl, { id, prompt }) {
  return {
    type: 'dsh-cells-interlinked-dispatch',
    v: 1,
    dispatchId: id,
    from: { name: 'main agent', session: 'session-test', remote: false },
    prompt,
    replyUrl: `${hubUrl}/api/v1/dispatches/${id}/result`,
    progressUrl: `${hubUrl}/api/v1/dispatches/${id}/progress`,
    mcpUrl: `${hubUrl.replace(/\/api\/v1$/, '')}/mcp`,
  }
}

test('the command hook answers a dispatch and reports back to the hub', async () => {
  const hub = await startHub()
  const bridge = await createBridge({
    ...DEFAULTS,
    name: 'echo-peer',
    bind: '127.0.0.1',
    port: 0,
    hub: hub.url,
    token: 's3cret',
    capabilities: ['echo'],
    description: 'echoes the prompt in upper case',
    exec: `"${process.execPath}" test/fixtures/echo.mjs`,
    registerIntervalMs: 0,
    quiet: true,
  })
  try {
    await bridge.ready
    assert.ok(await waitUntil(() => hub.state.registrations.length === 1), 'the bridge registered itself')
    const registration = hub.state.registrations[0]
    assert.equal(registration.name, 'echo-peer')
    assert.deepEqual(registration.capabilities, ['echo'])
    assert.match(registration.callbackUrl, /:(\d+)\/dispatch$/)

    const target = `http://127.0.0.1:${bridge.port}/dispatch`
    const accepted = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cells-dispatch-token': 's3cret' },
      body: JSON.stringify(dispatchPayload(hub.url, { id: 'd-test', prompt: 'hello bridge' })),
    })
    assert.equal(accepted.status, 202, 'the bridge accepts immediately so the model call can outlive the POST')

    assert.ok(await waitUntil(() => hub.state.results.length === 1), 'the answer reached the hub')
    assert.equal(hub.state.results[0].id, 'd-test')
    assert.equal(hub.state.results[0].body.status, 'answered', JSON.stringify(hub.state.results[0].body))
    assert.equal(hub.state.results[0].body.answer, 'HELLO BRIDGE')
    assert.ok(hub.state.progress.length >= 1, 'progress was reported before the answer')

    // The token is the bridge's own protection: a hub without it gets nothing done.
    const untokened = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(dispatchPayload(hub.url, { id: 'd-2', prompt: 'no token' })),
    })
    assert.equal(untokened.status, 401)

    const wrongType = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cells-dispatch-token': 's3cret' },
      body: JSON.stringify({ type: 'something-else', v: 1, prompt: 'x' }),
    })
    assert.equal(wrongType.status, 400)

    const health = await fetch(`http://127.0.0.1:${bridge.port}/health`)
    assert.equal(health.status, 200)
    const report = await health.json()
    assert.equal(report.stats.received, 1)
    assert.equal(report.stats.answered, 1)
    assert.ok(report.stats.rejected >= 2)
  } finally {
    await bridge.close()
    hub.close()
  }
})

test('the module hook answers, and a failure is reported as failed', async () => {
  const hub = await startHub()
  const bridge = await createBridge({
    ...DEFAULTS,
    name: 'module-peer',
    bind: '127.0.0.1',
    port: 0,
    hub: hub.url,
    token: '',
    execModule: 'test/fixtures/respond.mjs',
    registerIntervalMs: 0,
    quiet: true,
  })
  try {
    await bridge.ready
    const target = `http://127.0.0.1:${bridge.port}/dispatch`
    const post = payload => fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

    assert.equal((await post(dispatchPayload(hub.url, { id: 'd-a', prompt: 'module hello' }))).status, 202)
    assert.ok(await waitUntil(() => hub.state.results.length === 1))
    assert.equal(hub.state.results[0].body.status, 'answered')
    assert.equal(hub.state.results[0].body.answer, 'MODULE:module hello')

    assert.equal((await post(dispatchPayload(hub.url, { id: 'd-b', prompt: 'FAIL now' }))).status, 202)
    assert.ok(await waitUntil(() => hub.state.results.length === 2))
    assert.equal(hub.state.results[1].body.status, 'failed')
    assert.match(hub.state.results[1].body.answer, /bridge failed: fixture asked to fail/)
    assert.equal(bridge.stats().answered, 1)
    assert.equal(bridge.stats().failed, 1)
  } finally {
    await bridge.close()
    hub.close()
  }
})

test('a notification is shown and acknowledged without spending a model call', async () => {
  const hub = await startHub()
  const bridge = await createBridge({
    ...DEFAULTS,
    name: 'notify-peer',
    bind: '127.0.0.1',
    port: 0,
    hub: hub.url,
    token: '',
    execModule: 'test/fixtures/respond.mjs',
    registerIntervalMs: 0,
    quiet: true,
    progress: false,
  })
  try {
    await bridge.ready
    const payload = dispatchPayload(hub.url, { id: 'd-notice', prompt: 'heads up: main is running the test suite' })
    payload.kind = 'notify'
    const accepted = await fetch(`http://127.0.0.1:${bridge.port}/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    assert.equal(accepted.status, 202)

    assert.ok(await waitUntil(() => hub.state.results.length === 1), 'the bridge acknowledged the notification')
    const result = hub.state.results[0].body
    assert.equal(result.status, 'noted')
    assert.equal(result.answer, undefined, 'the model was not called for a notification')

    const state = await (await fetch(`http://127.0.0.1:${bridge.port}/state`)).json()
    assert.equal(state.stats.notified, 1)
    assert.equal(state.entries.length, 2, 'the notification and its acknowledgement are both shown')
    assert.equal(state.entries[0].role, 'hub')
    assert.equal(state.entries[0].kind, 'notify')
    assert.equal(state.entries[0].text, 'heads up: main is running the test suite')
    assert.equal(state.entries[0].label, 'hub → this peer (notify) · from main agent (session-test)')
    assert.equal(state.entries[1].role, 'peer')
    assert.equal(state.entries[1].label, 'this peer → hub · notify-peer')
    assert.equal(state.entries[1].text, 'noted (no model call)')
    assert.equal(bridge.stats().answered, 0)
  } finally {
    await bridge.close()
    hub.close()
  }
})

test('workdir mode carries files in and sends produced files back', async () => {
  const hub = await startHub()
  const workspace = mkdtempSync(join(tmpdir(), 'cells-bridge-workdir-'))
  const bridge = await createBridge({
    ...DEFAULTS,
    name: 'coder-peer',
    bind: '127.0.0.1',
    port: 0,
    hub: hub.url,
    token: '',
    exec: `"${process.execPath}" test/fixtures/workdir-agent.mjs`,
    workdir: workspace,
    registerIntervalMs: 0,
    quiet: true,
    progress: false,
  })
  try {
    await bridge.ready
    const payload = dispatchPayload(hub.url, { id: 'd-work', prompt: 'add tests' })
    payload.files = [{
      id: 'f-source',
      name: 'source.ts',
      path: 'src/source.ts',
      size: 19,
      mediaType: 'text/plain',
      url: `${hub.url}/api/v1/files/f-source`,
    }]
    const accepted = await fetch(`http://127.0.0.1:${bridge.port}/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    assert.equal(accepted.status, 202)

    assert.ok(await waitUntil(() => hub.state.results.length === 1), 'the bridge answered')
    const result = hub.state.results[0].body
    assert.equal(result.status, 'answered')
    assert.equal(result.answer, 'handled 1 file(s)')
    assert.equal(result.files.length, 2, 'both outbox files were uploaded and reported')

    assert.equal(hub.state.uploads.length, 2, 'the bridge uploaded what the command produced')
    const uploaded = hub.state.uploads.map(item => item.body).join('\n')
    assert.match(uploaded, /prompt was: add tests/)
    assert.match(uploaded, /received: src\/source\.ts/, 'the nested inbox path was preserved')
    assert.match(uploaded, /HELLO FROM THE HUB/, 'the inbox file was really downloaded')
    assert.ok(
      hub.state.uploads.some(item => item.url.includes('path=src%2Fsummary.txt')),
      'a produced file keeps its subdirectory in the upload',
    )
  } finally {
    await bridge.close()
    hub.close()
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('inbox mode pulls messages without any inbound port, and shows them in a local console', async () => {
  const hub = await startHub()
  hub.state.inbox.push({
    id: 'm-1',
    prompt: 'hello inbox mode',
    from: { name: 'main agent', session: 'session-test' },
    status: 'queued',
  })
  const bridge = await createBridge({
    ...DEFAULTS,
    name: 'pull-peer',
    inbox: true,
    consoleBind: '127.0.0.1',
    consolePort: 0,
    hub: hub.url,
    token: '',
    execModule: 'test/fixtures/respond.mjs',
    pollWaitSeconds: 0,
    leaseMs: 30000,
    registerIntervalMs: 0,
    quiet: true,
    progress: false,
  })
  try {
    await bridge.ready
    assert.ok(await waitUntil(() => hub.state.registrations.length === 1), 'the inbox peer registered itself')
    assert.equal(hub.state.registrations[0].callbackUrl, undefined, 'an inbox peer registers without a callback URL')

    assert.ok(await waitUntil(() => hub.state.results.length === 1), 'the answer reached the hub')
    assert.equal(hub.state.results[0].body.status, 'answered')
    assert.equal(hub.state.results[0].body.answer, 'MODULE:hello inbox mode')
    assert.ok((hub.state.inboxPolls ?? 0) >= 1, 'the bridge polled the inbox')

    const consoleState = await (await fetch(`http://127.0.0.1:${bridge.port}/state`)).json()
    assert.equal(consoleState.mode, 'inbox')
    assert.ok(consoleState.entries.length >= 2, 'the exchange is visible locally')
    assert.equal(consoleState.entries[0].role, 'hub')
    assert.equal(consoleState.entries[0].text, 'hello inbox mode')
    assert.match(consoleState.entries[0].label, /from main agent \(session-test\)/, 'the page says which sender spoke')
    assert.equal(consoleState.entries[1].role, 'peer')
    assert.equal(consoleState.entries[1].text, 'MODULE:hello inbox mode')

    const page = await (await fetch(`http://127.0.0.1:${bridge.port}/`)).text()
    assert.match(page, /cells bridge/)
    assert.match(page, /\/state/)

    const push = await fetch(`http://127.0.0.1:${bridge.port}${'/dispatch'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'dsh-cells-interlinked-dispatch', v: 1, prompt: 'x' }),
    })
    assert.equal(push.status, 405, 'an inbox bridge refuses pushed work instead of racing its own poll')
  } finally {
    await bridge.close()
    hub.close()
  }
})
