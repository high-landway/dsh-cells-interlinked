/**
 * UDP discovery: this hub answers probe datagrams and periodically broadcasts a
 * beacon so any program on the network can find it without being told a URL.
 * The beacon carries no secret and no task data.
 */

import { createSocket } from 'node:dgram'
import { broadcastTargets, lanAddresses } from './net.js'

/** Probe text a scanner sends to the discovery port. */
export const PROBE_TEXT = 'DSH_CELLS_INTERLINKED_DISCOVER'

/** Beacon protocol tag. */
export const BEACON_TYPE = 'dsh-cells-interlinked'

/** Beacon protocol revision. */
export const BEACON_VERSION = 1

/**
 * Compose the beacon payload for one target address.
 * @param {{ address: string, interfaceName: string }} target - local address facing the network.
 * @param {{ instanceId: string, name: string, host: string, httpPort: number, discoveryPort: number, startedAt: number, tools: string[] }} facts - hub facts.
 * @returns {object} the beacon.
 */
export function beaconPayload(target, facts) {
  const base = `http://${target.address}:${facts.httpPort}`
  return {
    type: BEACON_TYPE,
    v: BEACON_VERSION,
    instanceId: facts.instanceId,
    name: facts.name,
    host: facts.host,
    ip: target.address,
    httpPort: facts.httpPort,
    discoveryPort: facts.discoveryPort,
    wellKnown: `${base}/.well-known/dsh-cells-interlinked`,
    mcpUrl: `${base}/mcp`,
    apiUrl: `${base}/api/v1`,
    startedAt: facts.startedAt,
    tools: facts.tools,
    ts: Date.now(),
  }
}

/**
 * Create the discovery service.
 * @param {{ config: object, log?: object, facts: () => object }} options - wiring; `facts` returns hub facts.
 * @returns {{ start: () => void, stop: () => void, snapshot: () => object }} the service.
 */
export function createDiscovery({ config, log, facts }) {
  let socket = null
  let timer = null
  const state = { started: false, error: null, sent: 0, probesAnswered: 0 }

  /**
   * Read the port this socket bound, tolerating a socket that is not listening
   * yet: `dgram.address()` throws on an unbound socket.
   * @returns {number | null} the bound port.
   */
  function boundPort() {
    if (socket === null) return null
    try {
      const address = socket.address?.()
      return address !== null && typeof address === 'object' && typeof address.port === 'number' ? address.port : null
    } catch {
      return null
    }
  }

  /**
   * Build the beacon for the primary LAN address, reporting the port this socket
   * actually bound, so a hub started on port 0 still advertises a usable port.
   * @returns {object} payload.
   */
  function primaryBeacon() {
    const addresses = lanAddresses()
    const target = addresses[0] ?? { address: '127.0.0.1', interfaceName: 'loopback' }
    const base = facts()
    const bound = boundPort()
    return beaconPayload(target, { ...base, discoveryPort: typeof bound === 'number' && bound > 0 ? bound : base.discoveryPort })
  }

  /** @returns {number} the port this hub is reachable on for beacons. */
  function listenPort() {
    const bound = boundPort()
    return typeof bound === 'number' && bound > 0 ? bound : config.discoveryPort
  }

  /**
   * Whether this hub should advertise itself at all: a beacon that names a port
   * no listener holds would send peers to a dead endpoint.
   * @returns {boolean} whether the HTTP listener is ready.
   */
  function ready() {
    const snapshot = facts()
    return snapshot === null || typeof snapshot !== 'object' || snapshot.httpReady !== false
  }

  /**
   * Broadcast one beacon to every destination.
   * @param {string[]} targets - destination addresses.
   */
  function broadcast(targets) {
    if (socket === null || !ready()) return
    const port = listenPort()
    if (port <= 0) return
    let payload
    try {
      payload = Buffer.from(JSON.stringify(primaryBeacon()), 'utf8')
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error)
      return
    }
    for (const address of targets) {
      socket.send(payload, port, address, error => {
        if (error === null) state.sent++
      })
    }
  }

  function start() {
    if (!config.discoveryEnabled) {
      state.error = 'discovery is disabled in config.json'
      return
    }
    try {
      socket = createSocket({ type: 'udp4', reuseAddr: true })
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error)
      log?.warn?.(`discovery socket failed: ${state.error}`)
      return
    }
    socket.on('error', error => {
      state.error = error instanceof Error ? error.message : String(error)
      log?.warn?.(`discovery socket error: ${state.error}`)
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      try {
        socket?.close()
      } catch {
        // Already closed.
      }
      socket = null
      state.started = false
    })
    socket.on('message', (buffer, remote) => {
      const text = buffer.toString('utf8', 0, Math.min(buffer.length, 256)).trim()
      if (!text.includes(PROBE_TEXT) || socket === null || !ready()) return
      state.probesAnswered++
      let payload
      try {
        payload = Buffer.from(JSON.stringify(primaryBeacon()), 'utf8')
      } catch {
        return
      }
      socket.send(payload, remote.port, remote.address, () => {})
    })
    socket.bind({ port: config.discoveryPort, exclusive: false }, () => {
      try {
        socket?.setBroadcast(true)
      } catch (error) {
        log?.warn?.(`discovery broadcast unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
      state.started = true
      broadcast(broadcastTargets())
      timer = setInterval(() => broadcast(broadcastTargets()), config.beaconIntervalMs)
      timer.unref?.()
    })
  }

  function stop() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    if (socket !== null) {
      try {
        socket.close()
      } catch {
        // Already closed.
      }
      socket = null
    }
    state.started = false
  }

  function snapshot() {
    return {
      enabled: config.discoveryEnabled,
      port: config.discoveryPort,
      boundPort: boundPort(),
      started: state.started,
      ready: ready(),
      beaconing: state.started && ready(),
      error: state.error,
      sent: state.sent,
      probesAnswered: state.probesAnswered,
      intervalMs: config.beaconIntervalMs,
      broadcastTargets: broadcastTargets(),
      addresses: lanAddresses().map(entry => entry.address),
    }
  }

  return { start, stop, snapshot }
}
