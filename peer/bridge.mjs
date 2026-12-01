#!/usr/bin/env node
/**
 * Generic peer bridge: the piece that turns "the hub POSTed a task at me" into
 * "a model actually answered it".
 *
 * The hub only speaks HTTP. Nothing on a peer machine wakes that peer's model on
 * its own, so this bridge does the translation: it opens a callback endpoint,
 * validates the dispatch, runs whatever command you point it at (a model API
 * adapter, `claude -p`, your own script), reports progress, and posts the answer
 * back to the hub's reply URL.
 *
 * Zero dependencies, Node 18+.
 *
 *   node bridge.mjs --hub http://192.168.1.5:45871 --name gpt \
 *     --exec "node adapters/openai.mjs" \
 *     --token shared-secret
 *
 * The command contract is deliberately boring, so anything can be plugged in:
 * the prompt arrives in the `CELLS_PROMPT` environment variable, the answer is
 * whatever the command prints on stdout, and a non-zero exit means failure.
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { networkInterfaces, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Payload discriminator the hub sends. */
const DISPATCH_TYPE = 'dsh-cells-interlinked-dispatch'

/** Defaults; every one of them can be overridden on the command line. */
export const DEFAULTS = {
  name: undefined,
  bind: '0.0.0.0',
  port: 8099,
  path: '/dispatch',
  hub: 'http://127.0.0.1:45871',
  callback: undefined,
  exec: undefined,
  execModule: undefined,
  token: '',
  timeoutMs: 120000,
  concurrency: 1,
  maxPromptChars: 100000,
  maxBodyBytes: 131072,
  capabilities: [],
  description: undefined,
  registerIntervalMs: 60000,
  progress: true,
  notifyReply: false,
  quiet: false,
  inbox: false,
  workdir: undefined,
  maxUploadBytes: 26214400,
  consoleBind: '127.0.0.1',
  consolePort: 8099,
  leaseMs: 60000,
  pollWaitSeconds: 25,
  sse: false,
}

/**
 * Parse `--flag value`, `--flag=value`, and `--no-flag` arguments.
 * @param {string[]} argv - arguments after the script name.
 * @returns {Record<string, string | boolean>} parsed options.
 */
export function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const equal = token.indexOf('=')
    if (equal > 2) {
      options[token.slice(2, equal)] = token.slice(equal + 1)
      continue
    }
    const key = token.slice(2)
    if (key.startsWith('no-')) {
      options[key.slice(3)] = false
      continue
    }
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      options[key] = next
      index++
    } else {
      options[key] = true
    }
  }
  return options
}

/**
 * The address other machines on the LAN can reach, best-ranked first.
 * @returns {string} dotted IPv4 address.
 */
function primaryAddress() {
  const found = []
  for (const records of Object.values(networkInterfaces())) {
    for (const info of records ?? []) {
      const family = info.family
      if ((family !== 'IPv4' && family !== 4) || info.internal) continue
      found.push(info.address)
    }
  }
  const rank = address => {
    const parts = address.split('.').map(Number)
    if (parts[0] === 10) return 0
    if (parts[0] === 192 && parts[1] === 168) return 1
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 2
    if (parts[0] === 169 && parts[1] === 254) return 9
    return 5
  }
  found.sort((left, right) => rank(left) - rank(right))
  return found[0] ?? '127.0.0.1'
}

/**
 * Turn parsed arguments into one normalized option set.
 * @param {string[]} argv - CLI arguments.
 * @returns {object} options.
 */
export function optionsFromArgv(argv) {
  const raw = parseArgs(argv)
  const options = { ...DEFAULTS }
  const text = key => (typeof raw[key] === 'string' ? raw[key] : undefined)
  const number = key => (raw[key] === undefined ? undefined : Number(raw[key]))

  options.name = text('name') ?? `bridge-${hostname()}`
  options.bind = text('bind') ?? options.bind
  options.port = Number.isFinite(number('port')) ? Math.trunc(number('port')) : options.port
  options.path = text('path') ?? options.path
  options.hub = (text('hub') ?? options.hub).replace(/\/+$/, '')
  options.callback = text('callback')
  options.exec = text('exec')
  options.execModule = text('exec-module')
  options.token = text('token') ?? ''
  options.timeoutMs = Number.isFinite(number('timeout-ms')) ? Math.trunc(number('timeout-ms')) : options.timeoutMs
  options.concurrency = Number.isFinite(number('concurrency')) ? Math.max(1, Math.trunc(number('concurrency'))) : options.concurrency
  options.maxPromptChars = Number.isFinite(number('max-prompt-chars')) ? Math.trunc(number('max-prompt-chars')) : options.maxPromptChars
  options.maxBodyBytes = Number.isFinite(number('max-body-bytes')) ? Math.trunc(number('max-body-bytes')) : options.maxBodyBytes
  options.registerIntervalMs = Number.isFinite(number('register-interval-ms')) ? Math.trunc(number('register-interval-ms')) : options.registerIntervalMs
  options.capabilities = (text('capabilities') ?? '').split(',').map(item => item.trim()).filter(Boolean)
  options.description = text('description')
  options.quiet = raw['quiet'] === true
  options.progress = raw['progress'] !== false
  options.notifyReply = raw['notify-reply'] === true
  options.inbox = raw['inbox'] === true
  options.sse = raw['sse'] === true
  options.workdir = text('workdir')
  options.maxUploadBytes = Number.isFinite(number('max-upload-bytes')) ? Math.trunc(number('max-upload-bytes')) : options.maxUploadBytes
  options.consoleBind = text('console-bind') ?? options.consoleBind
  options.consolePort = Number.isFinite(number('console-port')) ? Math.trunc(number('console-port')) : options.consolePort
  options.leaseMs = Number.isFinite(number('lease-ms')) ? Math.trunc(number('lease-ms')) : options.leaseMs
  options.pollWaitSeconds = Number.isFinite(number('poll-wait-seconds')) ? Math.trunc(number('poll-wait-seconds')) : options.pollWaitSeconds
  return options
}

/**
 * Send one JSON POST, retrying twice on a network failure.
 * @param {string} url - target.
 * @param {object} body - JSON body.
 * @param {{ token?: string, timeoutMs?: number }} [extra] - header and timeout.
 * @returns {Promise<boolean>} whether the receiver accepted it.
 */
async function postJson(url, body, { token, timeoutMs = 10000 } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (typeof token === 'string' && token.length > 0) headers['x-cells-dispatch-token'] = token
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.ok) return true
      if (response.status < 500) return false
    } catch {
      // Network failure: retry once or twice.
    }
    await new Promise(settle => setTimeout(settle, 400 * (attempt + 1)))
  }
  return false
}

/**
 * Read a request body up to a limit.
 * @param {import('node:http').IncomingMessage} request - request.
 * @param {number} limit - maximum bytes.
 * @returns {Promise<string>} the body.
 */
function readBody(request, limit) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = []
    let size = 0
    request.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        request.pause()
        rejectPromise(new Error(`body exceeds ${limit} bytes`))
        return
      }
      chunks.push(chunk)
    })
    request.on('error', rejectPromise)
    request.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
  })
}

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} response - response.
 * @param {number} status - status code.
 * @param {unknown} value - body.
 */
function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

/**
 * Create the bridge: a callback endpoint plus the machinery that answers.
 * @param {object} options - normalized options; see {@link optionsFromArgv}.
 * @returns {Promise<{ port: number, callbackUrl: string, stats: () => object, close: () => Promise<void>, ready: Promise<void> }>} the bridge.
 */
export async function createBridge(options) {
  const log = message => {
    if (!options.quiet) process.stderr.write(`[bridge ${options.name}] ${message}\n`)
  }
  const stats = { received: 0, answered: 0, failed: 0, notified: 0, rejected: 0, inflight: 0 }
  let modulePromise = null
  /** The conversation this peer shows its operator, newest last. */
  const entries = []

  /**
   * Append one line to the local conversation view.
   * @param {'hub'|'peer'|'note'} role - who said it.
   * @param {string} text - the text.
   * @param {string} [id] - dispatch identifier.
   * @param {{ from?: object | null, kind?: string | null }} [extra] - sender and kind.
   */
  function pushEntry(role, text, id, extra = {}) {
    entries.push({
      at: Date.now(),
      role,
      text: String(text ?? ''),
      id: id ?? null,
      from: extra.from ?? null,
      kind: extra.kind ?? null,
    })
    if (entries.length > 200) entries.splice(0, entries.length - 200)
    if (!options.quiet) process.stderr.write(`[bridge ${options.name}] ${role === 'hub' ? '<<' : '>>'} ${String(text ?? '').slice(0, 200)}\n`)
  }

  /**
   * The "who said it" label for one console entry, so a page with several senders
   * never has to guess whose message it is looking at.
   * @param {object} entry - console entry.
   * @returns {string} the label.
   */
  function entryLabel(entry) {
    if (entry.role === 'note') return 'local note'
    if (entry.role === 'peer') return `this peer → hub · ${options.name}`
    const sender = entry.from ?? {}
    const name = typeof sender.name === 'string' && sender.name.length > 0 ? sender.name : 'hub'
    const session = typeof sender.session === 'string' && sender.session.length > 0 ? ` (${sender.session.slice(0, 16)})` : ''
    const kind = entry.kind === 'notify' ? ' (notify)' : ''
    return `hub → this peer${kind} · from ${name}${session}`
  }

  /** @returns {object} the console state document. */
  function consoleState() {
    return {
      peer: options.name,
      mode: options.inbox ? 'inbox' : 'callback',
      stats,
      entries: entries.map(entry => ({ ...entry, label: entryLabel(entry) })),
    }
  }

  /** @returns {string} a self-contained console page. */
  function consolePage() {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>cells bridge · ${options.name}</title>
<style>
  :root { color-scheme: light dark }
  body { margin: 0; font: 15px/1.5 ui-sans-serif, system-ui, sans-serif; background: #0f1115; color: #e6e8ee }
  header { padding: 14px 20px; border-bottom: 1px solid #23262e; display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap }
  header b { font-size: 16px }
  header span { color: #8b93a7; font-size: 13px }
  main { padding: 16px 20px 40px; display: grid; gap: 10px; max-width: 900px }
  .row { border: 1px solid #23262e; border-radius: 10px; padding: 10px 12px; background: #151821 }
  .row.hub { border-color: #3b82f6 }
  .row.notify { border-color: #f59e0b; background: #1c1a14 }
  .row.peer { border-color: #22d3ee }
  .row.note { border-color: #4b5563; background: #14161c }
  .who { font-size: 12px; color: #8b93a7; margin-bottom: 4px }
  .text { white-space: pre-wrap; word-break: break-word }
  .empty { color: #8b93a7 }
</style></head>
<body>
<header><b>cells bridge · ${options.name}</b><span id="mode"></span><span id="stat"></span></header>
<main id="log"></main>
<script>
  const log = document.getElementById('log')
  const mode = document.getElementById('mode')
  const stat = document.getElementById('stat')
  const escape = text => text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
  async function refresh() {
    try {
      const state = await (await fetch('/state')).json()
      mode.textContent = state.mode === 'inbox' ? 'polls its inbox' : 'accepts callbacks'
      stat.textContent = state.stats.answered + ' answered · ' + state.stats.notified + ' notified · ' + state.stats.failed + ' failed · ' + state.stats.inflight + ' running'
      if (state.entries.length === 0) { log.innerHTML = '<div class="empty">waiting for the hub…</div>'; return }
      log.innerHTML = state.entries.map(entry =>
        '<div class="row ' + (entry.role === 'hub' ? (entry.kind === 'notify' ? 'notify' : 'hub') : entry.role) + '">' +
        '<div class="who">' + escape(entry.label ?? '') +
        (entry.id ? ' · ' + escape(entry.id) : '') + ' · ' + new Date(entry.at).toLocaleTimeString() + '</div>' +
        '<div class="text">' + escape(entry.text) + '</div></div>').join('')
    } catch { stat.textContent = 'hub unreachable?' }
  }
  refresh()
  setInterval(refresh, 1500)
</script></body></html>`
  }

  /**
   * Send one HTML response.
   * @param {import('node:http').ServerResponse} response - response.
   * @param {string} html - document.
   */
  function sendHtml(response, html) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) })
    response.end(html)
  }

  /**
   * Run the configured command with the prompt in its environment and its stdout
   * captured through a file, so no named pipes are involved at all.
   * @param {string} prompt - the task text.
   * @param {object} dispatch - the dispatch payload.
   * @returns {Promise<string>} the answer.
   */
  async function runCommand(prompt, dispatch) {
    const directory = mkdtempSync(join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'cells-bridge-'))
    const outPath = join(directory, 'out.txt')
    const errPath = join(directory, 'err.txt')
    const outFd = openSync(outPath, 'w')
    const errFd = openSync(errPath, 'w')
    let timer
    try {
      const env = {
        ...process.env,
        CELLS_PROMPT: prompt,
        CELLS_DISPATCH_ID: String(dispatch?.dispatchId ?? ''),
        CELLS_REPLY_URL: String(dispatch?.replyUrl ?? ''),
        CELLS_HUB: options.hub,
        CELLS_PEER_NAME: options.name,
        ...(dispatch?.inboxDir === undefined || dispatch?.inboxDir === null
          ? {}
          : { CELLS_INBOX_DIR: dispatch.inboxDir, CELLS_OUTBOX_DIR: dispatch.outboxDir }),
      }
      const exitCode = await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(options.exec, { shell: true, env, stdio: ['ignore', outFd, errFd], windowsHide: true })
        timer = setTimeout(() => {
          child.kill()
          rejectPromise(new Error(`command timed out after ${options.timeoutMs}ms`))
        }, options.timeoutMs)
        timer.unref?.()
        child.on('error', error => {
          clearTimeout(timer)
          rejectPromise(error)
        })
        child.on('close', code => {
          clearTimeout(timer)
          resolvePromise(code ?? 0)
        })
      })
      const stdout = readFileSync(outPath, 'utf8')
      const stderr = readFileSync(errPath, 'utf8')
      if (exitCode !== 0) {
        throw new Error(`command exited ${exitCode}: ${stderr.trim().slice(0, 400) || '(no stderr)'}`)
      }
      const answer = stdout.trim()
      if (answer.length === 0) throw new Error('command produced no output on stdout')
      return answer
    } finally {
      clearTimeout(timer)
      try {
        closeSync(outFd)
        closeSync(errFd)
      } catch {
        // Already closed.
      }
      try {
        rmSync(directory, { recursive: true, force: true })
      } catch {
        // Best effort.
      }
    }
  }

  /**
   * Answer one dispatch with the configured command or module.
   * @param {string} prompt - the task text.
   * @param {object} dispatch - the dispatch payload.
   * @returns {Promise<string>} the answer.
   */
  async function answer(prompt, dispatch) {
    if (options.execModule !== undefined) {
      modulePromise ??= import(pathToFileURL(resolve(options.execModule)).href)
      const loaded = await modulePromise
      const respond = loaded.respond ?? loaded.default
      if (typeof respond !== 'function') throw new Error(`${options.execModule} must export respond()`)
      const result = await respond({ prompt, dispatch, log })
      const text = typeof result === 'string' ? result : result?.answer
      if (typeof text !== 'string' || text.trim().length === 0) throw new Error('respond() returned no answer')
      return text.trim()
    }
    return runCommand(prompt, dispatch)
  }

  /**
   * Handle one accepted dispatch: report progress, answer, post the result.
   * @param {object} dispatch - the dispatch payload.
   */
  /**
   * Prepare the per-dispatch inbox and outbox directories when --workdir is set.
   * @param {string} dispatchId - dispatch identifier.
   * @returns {{ inbox: string, outbox: string }} the directories.
   */
  function prepareWorkspace(dispatchId) {
    const safeId = String(dispatchId ?? 'dispatch').replace(/[^A-Za-z0-9_-]/g, '_')
    const root = resolve(options.workdir)
    const inbox = join(root, 'inbox', safeId)
    const outbox = join(root, 'outbox', safeId)
    mkdirSync(inbox, { recursive: true })
    mkdirSync(outbox, { recursive: true })
    return { inbox, outbox }
  }

  /**
   * Normalize a hub-supplied path into a safe relative path below a root.
   * @param {unknown} value - candidate.
   * @returns {string | null} the relative path, or null when unsafe.
   */
  function safeRelative(value) {
    const raw = String(value ?? '').replace(/\\/g, '/').trim()
    if (raw.length === 0) return null
    const parts = raw.split('/').filter(part => part.length > 0 && part !== '.')
    if (parts.length === 0 || parts.some(part => part === '..')) return null
    return parts.map(part => part.replace(/[\u0000-\u001f<>:"|?*]/g, ' ').trim()).filter(Boolean).join('/')
  }

  /**
   * Download the files the hub attached to a dispatch, preserving relative paths.
   * @param {object[]} files - file descriptors with a `url`.
   * @param {string} directory - destination directory.
   * @returns {Promise<string[]>} saved relative paths.
   */
  async function downloadFiles(files, directory) {
    if (!Array.isArray(files) || files.length === 0) return []
    const saved = []
    for (const file of files) {
      if (typeof file?.url !== 'string' || file.url.length === 0) continue
      const relative = safeRelative(file.path ?? file.name ?? file.id)
      if (relative === null) {
        log(`skipping a file with an unsafe path: ${String(file?.name ?? file?.id ?? '?')}`)
        continue
      }
      try {
        const response = await fetch(file.url, { signal: AbortSignal.timeout(options.timeoutMs) })
        if (!response.ok) throw new Error(`responded ${response.status}`)
        const buffer = Buffer.from(await response.arrayBuffer())
        const target = join(directory, ...relative.split('/'))
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, buffer)
        saved.push(relative)
      } catch (error) {
        log(`could not fetch ${file.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return saved
  }

  /**
   * Walk a directory, returning relative paths with forward slashes.
   * @param {string} root - directory.
   * @param {string} [prefix] - accumulated prefix.
   * @returns {string[]} relative file paths.
   */
  function walkFiles(root, prefix = '') {
    const found = []
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) found.push(...walkFiles(join(root, entry.name), relative))
      else if (entry.isFile()) found.push(relative)
    }
    return found
  }

  /**
   * Upload whatever the command produced into the outbox, keeping its layout so
   * the hub can attribute each file to a workspace path.
   * @param {string} directory - outbox directory.
   * @param {string} dispatchId - dispatch identifier.
   * @returns {Promise<string[]>} stored file identifiers.
   */
  async function uploadOutbox(directory, dispatchId) {
    const ids = []
    for (const relative of walkFiles(directory)) {
      const path = join(directory, ...relative.split('/'))
      let size = 0
      try {
        const info = statSync(path)
        if (!info.isFile()) continue
        size = info.size
      } catch {
        continue
      }
      if (size === 0) continue
      if (size > options.maxUploadBytes) {
        log(`${relative} is ${size} bytes, over --max-upload-bytes (${options.maxUploadBytes}); not uploaded`)
        continue
      }
      try {
        const query = new URLSearchParams({ name: relative, path: relative, dispatchId: String(dispatchId ?? '') })
        const response = await fetch(`${options.hub}/api/v1/files?${query.toString()}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            ...(options.token.length > 0 ? { 'x-cells-dispatch-token': options.token } : {}),
          },
          body: readFileSync(path),
        })
        if (!response.ok) throw new Error(`upload responded ${response.status}`)
        const data = await response.json()
        if (typeof data?.file?.id === 'string') ids.push(data.file.id)
      } catch (error) {
        log(`could not upload ${relative}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return ids
  }

  async function processDispatch(dispatch) {
    const prompt = String(dispatch.prompt ?? '').slice(0, options.maxPromptChars)
    const sender = dispatch.from ?? null
    const kind = dispatch.kind === 'notify' ? 'notify' : 'dispatch'
    pushEntry('hub', prompt, dispatch.dispatchId, { from: sender, kind })
    const progressUrl = typeof dispatch.progressUrl === 'string'
      ? dispatch.progressUrl
      : String(dispatch.replyUrl ?? '').replace(/\/result$/, '/progress')
    const reply = async (status, text, note, files) => {
      const body = { status, answer: text, note }
      if (Array.isArray(files) && files.length > 0) body.files = files
      const ok = await postJson(dispatch.replyUrl, body, { token: options.token })
      if (!ok) log(`could not post the ${status} answer for ${dispatch.dispatchId}`)
    }

    // With --workdir the exchange becomes file-based: the hub's attachments land in
    // inbox/<dispatchId>, and anything the command writes to outbox/<dispatchId>
    // goes back with the answer.
    let workspace
    if (options.workdir !== undefined) {
      workspace = prepareWorkspace(dispatch.dispatchId)
      const saved = await downloadFiles(dispatch.files, workspace.inbox)
      if (saved.length > 0) pushEntry('note', `${saved.length} file(s) received into ${workspace.inbox}`, dispatch.dispatchId)
      dispatch = { ...dispatch, inboxDir: workspace.inbox, outboxDir: workspace.outbox }
    }

    try {
      // A notification asks for an acknowledgement, not for work: show it and
      // acknowledge without spending a model call unless the operator opted in.
      if (dispatch.kind === 'notify') {
        let replyText
        if (options.notifyReply) {
          try {
            replyText = await answer(prompt, dispatch)
          } catch (error) {
            log(`notification reply failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        stats.notified += 1
        await reply('noted', replyText)
        pushEntry('peer', typeof replyText === 'string' && replyText.length > 0 ? replyText : 'noted (no model call)', dispatch.dispatchId, { kind })
        log(`noted ${dispatch.dispatchId}`)
        return
      }
      if (options.progress && typeof progressUrl === 'string' && progressUrl.length > 0) {
        await postJson(progressUrl, { stage: `running ${options.exec ?? options.execModule}`, note: null }, { token: options.token })
      }
      const text = await answer(prompt, dispatch)
      const produced = workspace === undefined ? [] : await uploadOutbox(workspace.outbox, dispatch.dispatchId)
      stats.answered += 1
      pushEntry('peer', produced.length > 0 ? `${text}\n\n[${produced.length} file(s) sent back]` : text, dispatch.dispatchId, { kind })
      await reply('answered', text, null, produced)
      log(`answered ${dispatch.dispatchId} (${text.length} chars, ${produced.length} file(s))`)
    } catch (error) {
      const produced = workspace === undefined ? [] : await uploadOutbox(workspace.outbox, dispatch.dispatchId).catch(() => [])
      stats.failed += 1
      const message = error instanceof Error ? error.message : String(error)
      pushEntry('peer', `failed: ${message}`, dispatch.dispatchId, { kind })
      log(`failed ${dispatch.dispatchId}: ${message}`)
      await reply('failed', `bridge failed: ${message}`, message.slice(0, 300), produced)
    }
  }

  const server = createServer((request, response) => {
    void (async () => {
      const path = (request.url ?? '/').split('?')[0]
      if (request.method === 'GET') {
        if (path === '/' || path === '/console') {
          sendHtml(response, consolePage())
          return
        }
        if (path === '/state') {
          sendJson(response, 200, consoleState())
          return
        }
        sendJson(response, 200, { ok: true, name: options.name, mode: options.inbox ? 'inbox' : 'callback', busy: stats.inflight, stats })
        return
      }
      if (request.method !== 'POST') {
        sendJson(response, 405, { error: 'POST only' })
        return
      }
      if (options.inbox) {
        // An inbox bridge reaches out instead of listening for work; this endpoint
        // only exists so the operator can watch the conversation.
        sendJson(response, 405, { error: 'this bridge polls its inbox; it does not accept pushes' })
        return
      }
      let raw
      try {
        raw = await readBody(request, options.maxBodyBytes)
      } catch (error) {
        stats.rejected += 1
        sendJson(response, 413, { error: error.message })
        return
      }
      let dispatch
      try {
        dispatch = JSON.parse(raw)
      } catch {
        stats.rejected += 1
        sendJson(response, 400, { error: 'body must be JSON' })
        return
      }
      if (dispatch?.type !== DISPATCH_TYPE || dispatch?.v !== 1) {
        stats.rejected += 1
        sendJson(response, 400, { error: 'not a dsh-cells-interlinked dispatch' })
        return
      }
      if (options.token.length > 0 && request.headers['x-cells-dispatch-token'] !== options.token) {
        stats.rejected += 1
        sendJson(response, 401, { error: 'dispatch token missing or wrong' })
        return
      }
      if (stats.inflight >= options.concurrency) {
        stats.rejected += 1
        sendJson(response, 429, { error: `bridge is busy (${stats.inflight}/${options.concurrency})` })
        return
      }
      stats.received += 1
      stats.inflight += 1
      // Accept immediately: the model call may outlive the hub's POST timeout.
      response.writeHead(202)
      response.end(JSON.stringify({ accepted: true }))
      processDispatch(dispatch)
        .catch(error => log(`dispatch crashed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          stats.inflight -= 1
        })
    })().catch(error => {
      if (!response.headersSent) sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
    })
  })

  const listenBind = options.inbox ? options.consoleBind : options.bind
  const listenPort = options.inbox ? options.consolePort : options.port
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(listenPort, listenBind, resolvePromise)
  })
  const port = server.address().port
  const callbackUrl = options.inbox
    ? null
    : options.callback ?? `http://${primaryAddress()}:${port}${options.path}`
  const consoleUrl = `http://127.0.0.1:${port}/`

  let stopped = false
  let timer = null
  let hint = false
  let inboxAbort = null
  let sseAbort = null
  let backoff = null

  /** @returns {Promise<void>} resolves after the backoff, or immediately once stopped. */
  const sleepBackoff = async () => {
    await new Promise(resolvePromise => {
      backoff = setTimeout(resolvePromise, 1500)
      backoff.unref?.()
    })
    if (backoff !== null) clearTimeout(backoff)
    backoff = null
  }

  /**
   * Take the next inbox message, long-polling unless the event stream already
   * hinted that something is waiting.
   * @returns {Promise<object | null>} the dispatch, or null.
   */
  async function takeNext() {
    const wait = hint ? 0 : options.pollWaitSeconds
    hint = false
    inboxAbort = new AbortController()
    try {
      const url = `${options.hub}/api/v1/inbox?peer=${encodeURIComponent(options.name)}&wait=${wait}&lease=${options.leaseMs}`
      const response = await fetch(url, { signal: inboxAbort.signal })
      if (!response.ok) throw new Error(`inbox responded ${response.status}`)
      const data = await response.json()
      return data?.message ?? null
    } finally {
      inboxAbort = null
    }
  }

  /** Answer inbox messages forever. */
  async function pollLoop() {
    while (!stopped) {
      try {
        const message = await takeNext()
        if (message === null) {
          // A zero-second wait means "asked and nothing was there"; pause so an
          // idle bridge does not spin.
          await new Promise(resolvePromise => setTimeout(resolvePromise, 200).unref?.())
          continue
        }
        stats.received += 1
        stats.inflight += 1
        await processDispatch({
          dispatchId: message.id,
          prompt: message.prompt,
          from: message.from,
          replyUrl: `${options.hub}/api/v1/dispatches/${message.id}/result`,
          progressUrl: `${options.hub}/api/v1/dispatches/${message.id}/progress`,
        })
      } catch (error) {
        if (stopped) break
        if (error instanceof Error && error.name === 'AbortError') continue
        log(`inbox poll failed: ${error instanceof Error ? error.message : String(error)}`)
        await sleepBackoff()
      } finally {
        if (stats.inflight > 0) stats.inflight -= 1
      }
    }
  }

  /**
   * Follow the hub's event stream only to shorten the wait: a queue event for
   * this peer aborts the pending long poll, so delivery is immediate when the
   * stream works and still reliable when it does not.
   */
  async function sseLoop() {
    while (!stopped) {
      try {
        sseAbort = new AbortController()
        const response = await fetch(`${options.hub}/api/v1/events?since=0`, { signal: sseAbort.signal })
        if (!response.ok || response.body === null) throw new Error(`events responded ${response.status}`)
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!stopped) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let boundary = buffer.indexOf('\n\n')
          while (boundary >= 0) {
            const chunk = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            const dataLine = chunk.split('\n').find(line => line.startsWith('data:'))
            if (dataLine !== undefined) {
              try {
                const event = JSON.parse(dataLine.slice(5).trim())
                const target = event?.data?.peerName
                if (event?.type === 'dispatch' && target === options.name && (event.data.status === 'queued' || event.data.status === 'sent')) {
                  hint = true
                  inboxAbort?.abort()
                }
              } catch {
                // Ignore a malformed frame; the next poll still works.
              }
            }
            boundary = buffer.indexOf('\n\n')
          }
        }
      } catch (error) {
        if (stopped) break
        if (error instanceof Error && error.name === 'AbortError') break
        log(`event stream ended: ${error instanceof Error ? error.message : String(error)}`)
        await sleepBackoff()
      } finally {
        sseAbort = null
      }
    }
  }

  const register = async () => {
    const body = {
      name: options.name,
      capabilities: options.capabilities,
      description: options.description,
      ...(callbackUrl === null ? {} : { callbackUrl }),
    }
    const ok = await postJson(`${options.hub}/api/v1/peers`, body, { token: options.token })
    log(ok
      ? `registered with ${options.hub} as ${options.name} (${callbackUrl === null ? 'inbox delivery' : callbackUrl})`
      : `could not register with ${options.hub}`)
  }
  const ready = register()
  if (options.registerIntervalMs > 0) {
    timer = setInterval(() => {
      void register()
    }, options.registerIntervalMs)
    timer.unref?.()
  }

  const loops = []
  if (options.inbox) loops.push(pollLoop())
  if (options.sse) loops.push(sseLoop())

  const close = async () => {
    stopped = true
    if (timer !== null) clearInterval(timer)
    timer = null
    if (backoff !== null) clearTimeout(backoff)
    backoff = null
    inboxAbort?.abort()
    sseAbort?.abort()
    await Promise.allSettled(loops)
    await new Promise(resolvePromise => server.close(() => resolvePromise()))
  }

  return { port, callbackUrl, consoleUrl, ready, stats: () => ({ ...stats }), entries: () => [...entries], close }
}

/**
 * CLI entry point.
 * @param {string[]} argv - arguments after the script name.
 * @returns {Promise<void>} when the bridge is running.
 */
export async function main(argv) {
  const options = optionsFromArgv(argv)
  if (options.exec === undefined && options.execModule === undefined) {
    process.stderr.write('bridge: pass --exec "<command>" or --exec-module <path>\n')
    process.stderr.write('  the prompt arrives in CELLS_PROMPT, the answer is the command\'s stdout\n')
    process.exitCode = 2
    return
  }
  if (options.token.length === 0 && !options.inbox) {
    process.stderr.write('[bridge] WARNING: no --token. Any host that can reach this port can spend your API quota.\n')
  }
  const bridge = await createBridge(options)
  process.stderr.write(
    options.inbox
      ? `[bridge ${options.name}] polling the inbox of ${options.hub}${options.sse ? ' (event stream on)' : ''}\n`
      : `[bridge ${options.name}] listening on ${bridge.callbackUrl}\n`,
  )
  process.stderr.write(`[bridge ${options.name}] console: ${bridge.consoleUrl}\n`)
  const stop = () => {
    void bridge.close().then(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`bridge: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
