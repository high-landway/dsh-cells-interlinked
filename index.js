/**
 * dsh-cells-interlinked — one DeepSeek Harness becomes a LAN collaboration hub.
 *
 * The plugin starts two listeners (HTTP + MCP on one port, UDP discovery on
 * another), registers the `cells_*` tools the hub agent uses, and turns a
 * peer's submitted task into one next-turn prompt in the bound session. It
 * imports no Harness package: tools are plain registry-ready definitions and
 * settings come from `<DSH_HOME>/dsh-cells-interlinked/config.json`, so the bundle works
 * from any profile without its own dependency tree.
 *
 * @module dsh-cells-interlinked
 */

import { loadConfig } from './lib/config.js'
import { Store, isTaskStale } from './lib/store.js'
import { createHub } from './lib/hub.js'
import { createDiscovery } from './lib/discovery.js'
import { createHttpApi } from './lib/http-api.js'
import { createMcp } from './lib/mcp.js'
import { createCollab } from './lib/collab.js'
import { registerTools } from './lib/tools.js'
import { createEvents } from './lib/events.js'
import { createBlobStore } from './lib/files.js'
import { createChanges } from './lib/changes.js'
import { VERSION } from './lib/version.js'
import { hostName, lanAddresses } from './lib/net.js'

/** Cordis plugin name. */
export const name = 'cells-interlinked'

/** Required Host services: the live-agent registry and the tool registry. */
export const inject = ['agents', 'tools']

/** Plugin version reported to peers. */
export { VERSION }

/**
 * Process-wide slot for the live hub. A hub owns two process-global ports, so a
 * reload must supersede an earlier instance instead of racing it for the port:
 * two live instances would make one beacon twice and lose the HTTP listener to
 * EADDRINUSE.
 */
const INSTANCE_KEY = Symbol.for('dsh-cells-interlinked.instance@1')

/**
 * Activate the hub.
 * @param {object} ctx - Cordis context carrying `agents` and `tools`.
 * @param {Record<string, unknown>} [rowConfig] - optional row-level overrides.
 * @returns {(() => void) | undefined} the disposer, or undefined when disabled.
 */
export function apply(ctx, rowConfig) {
  const logger = (() => {
    try {
      return ctx.logger?.('cells-interlinked')
    } catch {
      return undefined
    }
  })()
  const log = {
    info: message => logger?.info?.(message),
    warn: message => logger?.warn?.(message),
  }

  const loaded = loadConfig(rowConfig ?? {})
  const { config } = loaded

  // Supersede any earlier hub in this process before reading or claiming
  // anything: the previous instance releases both ports and flushes its state
  // first, so this instance loads the freshest state and a reload always ends
  // with exactly one listener and one beacon.
  const previous = globalThis[INSTANCE_KEY]
  if (previous !== undefined && previous !== null) {
    try {
      previous.stop()
      log.info('stopped a previous hub instance in this process')
    } catch (error) {
      log.warn(`cannot stop the previous hub instance: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (!config.enabled) {
    log.info(`disabled in ${loaded.configPath}; no listener started`)
    return undefined
  }

  // Shared state, event stream, and the file store live for the whole instance:
  // every transport reads the same objects, so MCP and HTTP never disagree.
  const events = createEvents({ capacity: config.maxEventsBuffered })
  const blobs = createBlobStore({ directory: loaded.filesPath, log })

  const store = new Store({
    persistPath: loaded.statePath,
    limits: {
      board: config.maxBoardMessages,
      pendingTasks: config.maxPendingTasks,
      messageChars: config.maxMessageChars,
      promptChars: config.maxPromptChars,
      answerChars: config.maxAnswerChars,
    },
    events,
    log,
  })
  const hub = createHub({ ctx, store, config, log })

  // The workspace a session may share files from and take files into. The
  // Host is unsandboxed, so confinement is enforced here, by the tool.
  const workingDirectory = (() => {
    try {
      return ctx.get?.('workingDirectory')
    } catch {
      return undefined
    }
  })()

  /**
   * Resolve the workspace root of the calling agent.
   * @param {{ agent?: object }} exec - tool execution context.
   * @returns {string | null} absolute directory, or null when unknown.
   */
  function workspaceOf(exec) {
    const agent = exec?.agent
    if (agent === undefined) return null
    try {
      const resolved = workingDirectory?.get?.(agent.session)
      if (typeof resolved === 'string' && resolved.length > 0) return resolved
    } catch {
      // Fall through to the session header.
    }
    const fromHeader = agent.session?.header?.cwd
    return typeof fromHeader === 'string' && fromHeader.length > 0 ? fromHeader : null
  }

  // Changes a peer hands back are attributed and applied against the workspace of
  // whoever is bound as the hub, which is the tree the whole collaboration targets.
  const changes = createChanges({
    store,
    blobs,
    config,
    log,
    workspaceRoot: () => workspaceOf({ agent: hub.resolve() }),
  })

  let httpApi
  let discoverySvc

  /**
   * Whether the listener is reachable from the network. A loopback bind is a
   * local-only hub: it must not advertise LAN addresses, because peers would be
   * sent to a port that refuses them.
   * @returns {boolean} true for a wildcard or non-loopback bind address.
   */
  function lanFacing() {
    const address = config.bindAddress
    if (address === '0.0.0.0' || address === '::' || address === '') return true
    return !/^(127\.|::1$|localhost$|\[::1\])/i.test(address)
  }

  /** @returns {object} the endpoint block peers receive. */
  function endpoints() {
    // Report the port the listener actually bound, so a configured port of 0 (or
    // a listener that failed) never produces a URL nobody can reach.
    const bound = httpApi?.snapshot?.().port
    const port = typeof bound === 'number' && bound > 0 ? bound : config.httpPort
    const addresses = lanFacing()
      ? lanAddresses().map(entry => `http://${entry.address}:${port}`)
      : [`http://127.0.0.1:${port}`]
    const primary = addresses[0] ?? `http://127.0.0.1:${port}`
    return {
      http: addresses,
      primary,
      wellKnown: `${primary}/.well-known/dsh-cells-interlinked`,
      mcp: `${primary}/mcp`,
      api: `${primary}/api/v1`,
      view: `${primary}/view`,
      discoveryPort: config.discoveryPort,
      exposure: lanFacing() ? 'lan' : 'localhost',
    }
  }

  /** @returns {object} hub facts for the discovery beacon. */
  function facts() {
    const snapshot = httpApi?.snapshot?.()
    return {
      instanceId: store.instanceId,
      name: config.displayName,
      host: hostName(),
      httpPort: typeof snapshot?.port === 'number' && snapshot.port > 0 ? snapshot.port : config.httpPort,
      discoveryPort: config.discoveryPort,
      startedAt: store.startedAt,
      // A local-only hub advertises nothing: there is no address to reach it on.
      httpReady: snapshot?.started === true && lanFacing(),
      tools: mcp.descriptor().map(tool => tool.name),
    }
  }

  /** @returns {object} the document served at the well-known URL and returned to MCP peers. */
  function describe() {
    const counters = store.snapshot()
    const binding = hub.state()
    return {
      name: config.displayName,
      kind: 'dsh-cells-interlinked',
      version: VERSION,
      protocol: { beacon: 1, mcp: 'streamable-http', rest: 'v1' },
      host: hostName(),
      instanceId: store.instanceId,
      startedAt: store.startedAt,
      endpoints: endpoints(),
      server: httpApi?.snapshot?.() ?? { started: false, error: 'not started' },
      discovery: discoverySvc?.snapshot?.() ?? { started: false, error: 'not started', port: config.discoveryPort },
      hub: { bound: binding.bound, live: binding.live },
      authentication: 'none',
      counts: { board: counters.board, tasks: counters.tasks, peers: counters.peers, dispatches: counters.dispatches, files: counters.files, changes: counters.changes },
      tools: mcp.descriptor(),
      guide: {
        mcp: 'POST JSON-RPC 2.0 to the mcp URL with Accept: application/json, text/event-stream.',
        rest: 'GET/POST JSON under the api URL; /tasks accepts a prompt, /tasks/{id}?wait=20 long-polls.',
        discovery: 'Broadcast the literal text DSH_CELLS_INTERLINKED_DISCOVER to this host\'s discovery port and read the JSON reply.',
      },
    }
  }

  /**
   * Hand one queued task to the hub session, one at a time.
   * @returns {{ delivered: boolean, taskId?: string, reason?: string, pending?: number }} the outcome.
   */
  function pump() {
    const active = store.listTasks({ status: 'delivered', limit: 200 })
    if (active.length > 0) {
      return { delivered: false, reason: 'the hub session is still working on a task', pending: active.length }
    }
    const next = store.listTasks({ status: 'queued', limit: 1 })[0]
    if (next === undefined) return { delivered: false, reason: 'no queued task' }
    const outcome = hub.notifyTask(next)
    return { ...outcome, taskId: next.id }
  }

  const collab = createCollab({ store, hub, config, log, describe, pump, blobs, changes })
  const mcp = createMcp({ collab, config, describe })
  httpApi = createHttpApi({ config, collab, mcp, events, describe, log })
  discoverySvc = createDiscovery({ config, log, facts })

  const disposeTools = registerTools({
    ctx,
    store,
    hub,
    collab,
    config,
    describe,
    pump,
    configPath: loaded.configPath,
    workspaceOf,
    log,
  })

  /**
   * Recover from a hub session that disappeared under a task, time out a task
   * nobody answered, and hand the next queued task over once the queue is idle.
   */
  function tick() {
    const stamp = Date.now()
    const live = hub.state().live
    for (const task of store.listTasks({ status: 'delivered', limit: 200 })) {
      const handoverAge = stamp - (task.deliveredAt ?? stamp)
      if (!live && handoverAge > 3000) {
        store.requeueTask(task.id)
        continue
      }
      // Staleness is measured from the last progress update, so a long job that
      // keeps reporting itself alive is never timed out mid-work.
      if (isTaskStale(task, stamp, config.taskTimeoutMs)) {
        store.settleTask(task.id, {
          status: 'timeout',
          note: 'no activity within the configured budget; report progress with cells_task_progress to extend it',
        })
      }
    }
    if (store.listTasks({ status: 'delivered', limit: 1 }).length === 0) pump()
    // Retention and quota are enforced on a timer as well as on upload, so an
    // idle hub still releases disk.
    Promise.resolve(collab.prune()).catch(error => {
      log.warn(`cannot prune the file store: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  const timer = setInterval(tick, 5000)
  timer.unref?.()

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    clearInterval(timer)
    discoverySvc.stop()
    httpApi.stop()
    disposeTools()
    store.dispose()
    events.dispose()
    if (globalThis[INSTANCE_KEY]?.stop === dispose) delete globalThis[INSTANCE_KEY]
    log.info('collaboration hub stopped')
  }

  // Explicit lifecycle registration: the ports must be released on unload even if
  // the loader never calls this plugin's returned disposer.
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => dispose)
    } catch (error) {
      log.warn(`ctx.effect registration failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  globalThis[INSTANCE_KEY] = { stop: dispose }

  httpApi.start()
  discoverySvc.start()
  if (loaded.created) log.info(`created ${loaded.configPath} with defaults`)
  const descriptor = endpoints()
  log.info(`collaboration hub ready: ${descriptor.primary} (MCP ${descriptor.mcp}, discovery udp/${config.discoveryPort})`)

  return dispose
}
