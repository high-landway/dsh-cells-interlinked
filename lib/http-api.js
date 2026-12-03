/**
 * The HTTP carrier: a small JSON REST surface plus the MCP endpoint on one
 * listener. No authentication is applied by design — the deployment's choice —
 * so every route is bounded by a per-address request budget, a body-size cap,
 * and the length limits the store already enforces.
 */

import { createServer } from 'node:http'

import { renderViewPage } from './view.js'
import { clampInt, clampText, plainAddress } from './util.js'

/** Query-string long-poll ceiling for one HTTP request. */
const MAX_HTTP_WAIT_MS = 20000

/** A failure that maps onto an HTTP status code. */
class HttpError extends Error {
  /**
   * @param {number} status - response status.
   * @param {string} message - response message.
   */
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * Apply the permissive cross-origin policy a peer running in a browser needs.
 * @param {import('node:http').ServerResponse} res - response.
 */
function applyCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'content-type, accept, x-cells-peer')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Cells-Interlinked', '1')
}

/**
 * Send one JSON response.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - status code.
 * @param {unknown} value - JSON body.
 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value ?? null, null, 2)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

/**
 * Collect the request body up to the configured ceiling.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {number} limit - maximum bytes.
 * @returns {Promise<Buffer>} the body.
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        // Stop buffering and answer. The connection is closed by the caller, so
        // the unread remainder is discarded instead of corrupting the next
        // request on a keep-alive socket.
        req.pause()
        reject(new HttpError(413, `request body exceeds ${limit} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on('error', error => reject(new HttpError(400, error.message)))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

/**
 * Create the HTTP carrier.
 * @param {{ config: object, collab: object, mcp: object, describe: () => object, log?: object }} options - wiring.
 * @returns {{ start: () => void, stop: () => void, snapshot: () => object }} the carrier.
 */
export function createHttpApi({ config, collab, mcp, events, describe, log }) {
  const buckets = new Map()
  const streams = new Set()
  const state = { started: false, error: null, requests: 0, rejected: 0, lastRequestAt: null }
  let server = null

  /**
   * Consume one unit of an address's request budget.
   * @param {string} address - caller address.
   * @returns {boolean} whether the request is allowed.
   */
  function allow(address) {
    const bucket = buckets.get(address)
    const stamp = Date.now()
    if (bucket === undefined || stamp - bucket.since >= 60000) {
      buckets.set(address, { since: stamp, count: 1 })
      if (buckets.size > 512) buckets.clear()
      return true
    }
    bucket.count++
    return bucket.count <= config.requestLimitPerMinute
  }

  /**
   * Parse one JSON body.
   * @param {import('node:http').IncomingMessage} req - request.
   * @returns {Promise<Record<string, unknown>>} the parsed object.
   */
  async function jsonBody(req) {
    const raw = await readBody(req, config.maxBodyBytes)
    if (raw.length === 0) return {}
    let parsed
    try {
      parsed = JSON.parse(raw.toString('utf8'))
    } catch {
      throw new HttpError(400, 'request body must be JSON')
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'request body must be a JSON object')
    return parsed
  }

  /**
   * Route one request.
   * @param {import('node:http').IncomingMessage} req - request.
   * @param {import('node:http').ServerResponse} res - response.
   */
  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://cells-interlinked.local')
    const parts = url.pathname.split('/').filter(part => part.length > 0)
    const address = plainAddress(req.socket.remoteAddress)
    const method = req.method ?? 'GET'
    const query = url.searchParams

    // Any request that names a peer is evidence that it is still running; a dead
    // bridge cannot speak, so silence is what marks it stale.
    const identified = clampText(req.headers['x-cells-peer'], 80) || clampText(query.get('peer'), 80)
    if (identified.length > 0) {
      try {
        collab.touchPeer(identified)
      } catch {
        // An unknown name is not an error here; registration is what creates one.
      }
    }

    if (parts.length === 0) {
      sendJson(res, 200, {
        name: describe().name,
        description: 'DeepSeek Harness LAN collaboration hub',
        endpoints: describe().endpoints,
        peers: '/api/v1/peers',
        view: describe().endpoints.view,
      })
      return
    }

    // The one human-facing surface: a read-only overview built from the public
    // routes, so it cannot show anything a script could not also read.
    if (parts.length === 1 && parts[0] === 'view' && method === 'GET') {
      const html = renderViewPage({
        name: describe().name,
        version: describe().version,
        viewUrl: describe().endpoints.view,
      })
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
      })
      res.end(html)
      return
    }

    if (parts.length === 2 && parts[0] === '.well-known' && parts[1] === 'dsh-cells-interlinked' && method === 'GET') {
      sendJson(res, 200, describe())
      return
    }

    if (parts[0] !== 'api' || parts[1] !== 'v1') {
      if (parts[0] === 'mcp') {
        if (method !== 'POST') {
          res.writeHead(405, { allow: 'POST' })
          res.end()
          return
        }
        const payload = await jsonBody(req)
        const response = await mcp.handle(payload, {
          remoteAddress: address,
          peerName: clampText(req.headers['x-cells-peer'], 80) || undefined,
        })
        if (response === null) {
          res.writeHead(202)
          res.end()
          return
        }
        sendJson(res, 200, response)
        return
      }
      throw new HttpError(404, `no route for ${req.url ?? '/'}`)
    }

    const resource = parts[2]
    const identifier = parts[3]

    if (resource === 'info' && method === 'GET') {
      sendJson(res, 200, describe())
      return
    }

    if (resource === 'health' && method === 'GET') {
      sendJson(res, 200, { ok: true, uptimeMs: Date.now() - describe().startedAt, requests: state.requests })
      return
    }

    if (resource === 'board') {
      if (method === 'GET') {
        sendJson(res, 200, collab.boardRead({
          since: clampInt(query.get('since'), 0, Number.MAX_SAFE_INTEGER, 0),
          limit: clampInt(query.get('limit'), 1, 200, 50),
        }))
        return
      }
      if (method === 'POST') {
        const body = await jsonBody(req)
        sendJson(res, 201, collab.boardPost({
          from: { name: clampText(body.name, 80) || clampText(req.headers['x-cells-peer'], 80) || 'http peer', address, remote: true },
          text: body.text,
          kind: clampText(body.kind, 20) || 'note',
          replyTo: clampInt(body.replyTo, 0, Number.MAX_SAFE_INTEGER, NaN) || null,
          notify: body.notify === true,
        }))
        return
      }
      throw new HttpError(405, 'board accepts GET and POST')
    }

    if (resource === 'tasks') {
      if (identifier === undefined && method === 'GET') {
        sendJson(res, 200, collab.tasks({
          status: clampText(query.get('status'), 20) || undefined,
          limit: clampInt(query.get('limit'), 1, 200, 50),
        }))
        return
      }
      if (identifier === undefined && method === 'POST') {
        const body = await jsonBody(req)
        sendJson(res, 202, collab.taskSubmit({
          from: { name: clampText(body.name, 80) || clampText(req.headers['x-cells-peer'], 80) || 'http peer', address, remote: true },
          prompt: body.prompt,
        }))
        return
      }
      if (identifier !== undefined && method === 'GET') {
        const waitMs = clampInt(query.get('waitMs'), 0, MAX_HTTP_WAIT_MS, clampInt(query.get('wait'), 0, 30, 0) * 1000)
        const outcome = await collab.taskResult({
          id: identifier,
          waitSeconds: Math.floor(Math.min(waitMs, MAX_HTTP_WAIT_MS) / 1000),
        })
        sendJson(res, outcome.found === true ? 200 : 404, outcome)
        return
      }
      throw new HttpError(405, 'tasks accepts GET and POST')
    }

    if (resource === 'peers') {
      if (method === 'GET' && identifier === undefined) {
        sendJson(res, 200, collab.peers())
        return
      }
      if (method === 'POST' && identifier === undefined) {
        const body = await jsonBody(req)
        sendJson(res, 201, collab.peerRegister({
          name: body.name,
          callbackUrl: body.callbackUrl,
          capabilities: Array.isArray(body.capabilities) ? body.capabilities : undefined,
          description: body.description,
          remoteAddress: address,
        }))
        return
      }
      if (method === 'DELETE' && identifier !== undefined) {
        const outcome = collab.removePeer({ name: decodeURIComponent(identifier) })
        if (outcome.removed !== true) throw new HttpError(404, `unknown peer "${outcome.name}"`)
        sendJson(res, 200, outcome)
        return
      }
      throw new HttpError(405, 'peers accepts GET, POST and DELETE /peers/{name}')
    }

    if (resource === 'dispatches' && identifier !== undefined && parts[4] === 'result' && method === 'POST') {
      const body = await jsonBody(req)
      sendJson(res, 200, await collab.dispatchResult({
        id: identifier,
        status: clampText(body.status, 20) || 'answered',
        answer: body.answer,
        note: body.note,
        files: Array.isArray(body.files) ? body.files : undefined,
      }))
      return
    }

    if (resource === 'dispatches' && identifier !== undefined && parts[4] === 'progress' && method === 'POST') {
      const body = await jsonBody(req)
      sendJson(res, 200, collab.dispatchProgress({
        id: identifier,
        stage: body.stage,
        percent: typeof body.percent === 'number' ? body.percent : null,
        note: body.note,
      }))
      return
    }

    if (resource === 'inbox' && method === 'GET' && identifier === undefined) {
      const peer = clampText(query.get('peer'), 80)
      if (peer.length === 0) throw new HttpError(400, 'peer is required')
      sendJson(res, 200, await collab.inboxTake({
        peer,
        waitSeconds: clampInt(query.get('wait'), 0, 25, 0),
        leaseMs: clampInt(query.get('lease'), 1000, 600000, config.inboxLeaseMs),
      }))
      return
    }

    if (resource === 'changes' && method === 'GET') {
      sendJson(res, 200, collab.listChanges({
        limit: clampInt(query.get('limit'), 1, 200, 50),
        dispatchId: clampText(query.get('dispatchId'), 60) || undefined,
      }))
      return
    }

    if (resource === 'progress' && method === 'GET') {
      sendJson(res, 200, collab.progress({ limit: clampInt(query.get('limit'), 1, 200, 50) }))
      return
    }

    if (resource === 'results' && method === 'GET') {
      sendJson(res, 200, collab.results({ limit: clampInt(query.get('limit'), 1, 200, 50) }))
      return
    }

    if (resource === 'events' && method === 'GET' && identifier === undefined) {
      openEventStream(req, res, query)
      return
    }

    if (resource === 'files') {
      if (identifier === undefined && method === 'GET') {
        sendJson(res, 200, collab.fileList({ limit: clampInt(query.get('limit'), 1, 200, 50) }))
        return
      }
      if (identifier === undefined && method === 'POST') {
        const body = await readBody(req, config.maxFileBytes)
        const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].split(';')[0] : ''
        const outcome = await collab.filePut({
          buffer: body,
          name: query.get('name') ?? req.headers['x-cells-filename'],
          mediaType: contentType,
          note: query.get('note'),
          taskId: query.get('taskId'),
          dispatchId: query.get('dispatchId'),
          path: query.get('path'),
          from: {
            name: clampText(req.headers['x-cells-peer'], 80) || 'http peer',
            address,
            remote: true,
          },
        })
        sendJson(res, 201, outcome)
        return
      }
      if (identifier !== undefined && method === 'GET') {
        await downloadFile(identifier, res)
        return
      }
      throw new HttpError(405, 'files accepts GET and POST')
    }

    throw new HttpError(404, `no route for ${req.url ?? '/'}`)
  }

  /**
   * Stream one stored file back to a peer.
   * @param {string} id - file identifier.
   * @param {import('node:http').ServerResponse} res - response.
   */
  async function downloadFile(id, res) {
    const found = collab.fileGet({ id })
    if (found.found !== true) throw new HttpError(404, `unknown file ${id}`)
    const file = found.file
    if (!(await collab.blobExists(file.sha256))) throw new HttpError(410, `file ${id} is no longer stored`)
    collab.noteDownload(id)
    res.writeHead(200, {
      'content-type': file.mediaType,
      'content-length': file.size,
      'content-disposition': `attachment; filename="${encodeURIComponent(file.name)}"`,
      'x-cells-file-id': file.id,
    })
    const source = collab.streamBlob(file.sha256)
    source.on('error', error => {
      log?.warn?.(`streaming file ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
      res.destroy(error)
    })
    source.pipe(res)
  }

  /**
   * Open a server-sent event stream so a peer can follow board, task, progress,
   * and file changes without polling.
   * @param {import('node:http').IncomingMessage} req - request.
   * @param {import('node:http').ServerResponse} res - response.
   * @param {URLSearchParams} query - request query.
   */
  function openEventStream(req, res, query) {
    if (streams.size >= config.maxEventStreams) throw new HttpError(429, `at most ${config.maxEventStreams} event streams may be open`)
    const since = clampInt(query.get('since'), 0, Number.MAX_SAFE_INTEGER, 0)
    const replay = events.replay(since)
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    })
    // Flush the headers immediately: a peer that waits for the response before
    // triggering work must not deadlock against a stream with nothing to replay.
    res.flushHeaders?.()
    res.write(': stream open\n\n')
    streams.add(res)
    const write = event => {
      if (res.writableEnded) return
      res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    if (replay.reset) res.write(`event: reset\ndata: ${JSON.stringify({ lastSeq: replay.lastSeq })}\n\n`)
    for (const event of replay.events) write(event)
    const unsubscribe = events.subscribe(write)
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n')
    }, 15000)
    heartbeat.unref?.()
    const close = () => {
      clearInterval(heartbeat)
      unsubscribe()
      streams.delete(res)
    }
    req.on('close', close)
    res.on('close', close)
  }

  function start() {
    if (server !== null) return
    server = createServer((req, res) => {
      state.requests++
      state.lastRequestAt = Date.now()
      applyCors(res)
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }
      const address = plainAddress(req.socket.remoteAddress)
      if (!allow(address)) {
        state.rejected++
        if (state.rejected % 100 === 1) log?.warn?.(`rate limit reached for ${address}`)
        sendJson(res, 429, { error: 'too many requests; retry shortly' })
        return
      }
      Promise.resolve(route(req, res)).catch(error => {
        const status = Number.isInteger(error?.status) ? error.status : 500
        if (status >= 500) log?.warn?.(`request failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        if (status === 413) res.setHeader('connection', 'close')
        if (!res.headersSent) sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
        else res.end()
      })
    })
    server.on('error', error => {
      const message = error instanceof Error ? error.message : String(error)
      state.error = error?.code === 'EADDRINUSE'
        ? `${message}; another hub instance already holds this port — stop it or change httpPort in config.json`
        : message
      log?.warn?.(`HTTP listener failed: ${state.error}`)
      state.started = false
    })
    server.listen(config.httpPort, config.bindAddress, () => {
      state.started = true
      state.error = null
      log?.info?.(`collaboration hub listening on http://${config.bindAddress}:${config.httpPort}`)
    })
  }

  function stop() {
    if (server === null) return
    const closing = server
    server = null
    try {
      closing.closeAllConnections?.()
      closing.close()
    } catch (error) {
      log?.warn?.(`HTTP listener stop failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    state.started = false
  }

  function snapshot() {
    const bound = server?.address?.()
    return {
      bindAddress: config.bindAddress,
      port: bound !== null && typeof bound === 'object' ? bound.port : config.httpPort,
      started: state.started,
      error: state.error,
      requests: state.requests,
      rejected: state.rejected,
      lastRequestAt: state.lastRequestAt,
    }
  }

  return { start, stop, snapshot }
}
