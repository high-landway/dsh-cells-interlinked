#!/usr/bin/env node
/**
 * Find DeepSeek Harness collaboration hubs on the local network.
 *
 * Zero dependencies, Node 18+. Run it on any machine that shares the LAN with a
 * hub host:
 *
 *   node discover.mjs                          # listen + probe for 3 seconds
 *   node discover.mjs --seconds 6 --json       # machine-readable output
 *   node discover.mjs --url http://192.168.1.5:45871
 *   node discover.mjs --probe 192.168.1.5      # unicast probe to one address
 *   node discover.mjs --scan 26.1.2.0/24       # unicast probe across a subnet
 *
 * A hub broadcasts a JSON beacon every couple of seconds and answers the probe
 * text below, so listening alone usually finds it; the probes make discovery
 * immediate and cover networks that drop unsolicited broadcast traffic.
 *
 * `--probe` and `--scan` exist for virtual LANs (Radmin, some VPNs) where the
 * adapter carries unicast packets but not broadcast: they send the same probe
 * straight at each address, which the hub answers regardless of broadcast.
 */

import { createSocket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
import { pathToFileURL } from 'node:url'

const PROBE_TEXT = 'DSH_CELLS_INTERLINKED_DISCOVER'

/** Most addresses one `--scan` may expand to. */
const SCAN_HOST_LIMIT = 1024

/**
 * Parse `--flag value` and `--switch` arguments.
 * @param {string[]} argv - arguments after the script name.
 * @returns {Record<string, string | boolean>} parsed options.
 */
function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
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
 * @param {{ family: string | number, internal: boolean, address: string, netmask: string }} info - interface record.
 * @returns {boolean} whether this is a LAN IPv4 record.
 */
function isLanIpv4(info) {
  const family = info.family
  return (family === 'IPv4' || family === 4) && !info.internal && typeof info.address === 'string'
}

/**
 * @param {string} ip - dotted IPv4 address.
 * @returns {number} unsigned 32-bit value.
 */
function ipToInt(ip) {
  return ip.split('.').reduce((accumulator, part) => ((accumulator << 8) + Number(part)) >>> 0, 0) >>> 0
}

/**
 * @param {number} value - unsigned 32-bit value.
 * @returns {string} dotted IPv4 address.
 */
function intToIp(value) {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.')
}

/** @returns {string[]} broadcast destinations for this host. */
function broadcastTargets() {
  const targets = new Set(['255.255.255.255'])
  for (const records of Object.values(networkInterfaces())) {
    for (const info of records ?? []) {
      if (!isLanIpv4(info) || typeof info.netmask !== 'string') continue
      try {
        const address = ipToInt(info.address)
        const mask = ipToInt(info.netmask)
        targets.add(intToIp((address & mask) | (~mask >>> 0)))
      } catch {
        // Skip a malformed interface.
      }
    }
  }
  return [...targets]
}

/**
 * Rank an address for display: a private range is the one a peer is most likely
 * to reach, a link-local one the least.
 * @param {string | undefined} address - dotted IPv4 address.
 * @returns {number} lower sorts earlier.
 */
function rank(address) {
  if (typeof address !== 'string') return 99
  const parts = address.split('.').map(Number)
  if (parts[0] === 10) return 0
  if (parts[0] === 192 && parts[1] === 168) return 1
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 2
  if (parts[0] === 169 && parts[1] === 254) return 9
  return 5
}

/**
 * Expand an IPv4 address or CIDR block into host addresses.
 * @param {string} text - `a.b.c.d` or `a.b.c.d/n`.
 * @param {{ maxHosts?: number }} [options] - expansion limit.
 * @returns {string[]} host addresses, network and broadcast excluded for /0–/30.
 */
export function parseCidr(text, { maxHosts = SCAN_HOST_LIMIT } = {}) {
  const raw = String(text ?? '').trim()
  const [address, bits] = raw.split('/')
  const parts = String(address ?? '').split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw new Error(`not an IPv4 address: ${raw}`)
  }
  const prefix = bits === undefined || bits === '' ? 32 : Number(bits)
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new Error(`not an IPv4 prefix: ${raw}`)
  const base = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (base & mask) >>> 0
  const size = 2 ** (32 - prefix)
  const hosts = []
  if (prefix >= 31) {
    // /31 and /32 have no reserved network or broadcast address.
    for (let index = 0; index < Math.min(size, maxHosts); index++) hosts.push(intToIp(network + index))
    return hosts
  }
  const usable = size - 2
  if (usable > maxHosts) {
    throw new Error(`refusing to scan ${raw}: ${usable} hosts (limit ${maxHosts}); try a /24 or smaller`)
  }
  for (let index = 1; index <= usable; index++) hosts.push(intToIp(network + index))
  return hosts
}

/**
 * Probe a list of addresses directly, one unicast datagram each. This is the
 * path that works on virtual LANs which do not forward broadcast.
 * @param {{ hosts: string[], port?: number, timeoutMs?: number }} input - targets.
 * @returns {Promise<object[]>} discovered beacons, most recent first.
 */
export function probeTargets({ hosts, port = 45872, timeoutMs = 2000 }) {
  return new Promise((resolve, reject) => {
    const found = new Map()
    const socket = createSocket({ type: 'udp4' })
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // Already closed.
      }
      resolve([...found.values()].sort((left, right) => (right.seenAt ?? 0) - (left.seenAt ?? 0)))
    }
    const timer = setTimeout(finish, Math.max(200, timeoutMs))
    socket.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // Already closed.
      }
      reject(error)
    })
    socket.on('message', (buffer, remote) => {
      const text = buffer.toString('utf8', 0, 65536).trim()
      if (text.length === 0 || text[0] !== '{') return
      try {
        const beacon = JSON.parse(text)
        if (beacon?.type !== 'dsh-cells-interlinked') return
        const ip = remote.address !== undefined && remote.address.length > 0 ? remote.address : beacon.ip
        const httpPort = Number(beacon.httpPort)
        const base = Number.isFinite(httpPort) && httpPort > 0 ? `http://${ip}:${httpPort}` : undefined
        const key = String(beacon.instanceId ?? ip)
        if (found.has(key)) return
        found.set(key, {
          ...beacon,
          ip,
          httpPort: Number.isFinite(httpPort) ? httpPort : beacon.httpPort,
          seenAt: Date.now(),
          ...(base === undefined ? {} : { mcpUrl: `${base}/mcp`, apiUrl: `${base}/api/v1`, wellKnown: `${base}/.well-known/dsh-cells-interlinked` }),
        })
      } catch {
        // Not a beacon.
      }
    })
    socket.bind(0, () => {
      const probe = Buffer.from(PROBE_TEXT, 'utf8')
      const send = () => {
        for (const host of hosts) socket.send(probe, port, host, () => {})
      }
      send()
      // One retry: the first datagram can be dropped while a hub socket warms up.
      const retry = setTimeout(send, Math.min(700, Math.max(200, Math.round(timeoutMs / 3))))
      retry.unref?.()
    })
  })
}

/**
 * Speak to one hub directly instead of scanning.
 * @param {string} url - hub base URL.
 * @returns {Promise<object | null>} the descriptor.
 */
async function describeUrl(url) {
  const base = url.replace(/\/+$/, '')
  const response = await fetch(`${base}/.well-known/dsh-cells-interlinked`, { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`${base}/.well-known/dsh-cells-interlinked responded ${response.status}`)
  return response.json()
}

/**
 * Scan the LAN for beacons.
 * @param {{ port: number, seconds: number }} options - scan window.
 * @returns {Promise<object[]>} discovered beacons, most recent first.
 */
function scan({ port, seconds }) {
  return new Promise((resolve, reject) => {
    const found = new Map()
    const socket = createSocket({ type: 'udp4', reuseAddr: true })
    let closed = false

    /** @param {object} beacon - parsed beacon. */
    const remember = beacon => {
      // One hub reaches us through several interfaces, so collapse duplicates by
      // instance and keep the address a peer is most likely to reach.
      const key = String(beacon.instanceId ?? beacon.ip ?? 'unknown')
      const stamp = Date.now()
      const previous = found.get(key)
      if (previous === undefined) {
        found.set(key, { ...beacon, seenAt: stamp, alternates: [] })
        return
      }
      const alternates = Array.isArray(previous.alternates) ? previous.alternates : []
      if (beacon.ip !== undefined && beacon.ip !== previous.ip && !alternates.includes(beacon.ip)) alternates.push(beacon.ip)
      if (rank(beacon.ip) < rank(previous.ip)) found.set(key, { ...beacon, seenAt: stamp, alternates })
      else found.set(key, { ...previous, seenAt: stamp, alternates: alternates.slice(0, 8) })
    }

    socket.on('error', error => {
      if (closed) return
      closed = true
      try {
        socket.close()
      } catch {
        // Already closed.
      }
      reject(error)
    })

    socket.on('message', (buffer, remote) => {
      const text = buffer.toString('utf8', 0, 65536).trim()
      if (text.length === 0 || text[0] !== '{') return
      try {
        const beacon = JSON.parse(text)
        if (beacon?.type !== 'dsh-cells-interlinked') return
        // The address this datagram actually came from is the one route that works
        // for us; a multi-homed hub advertises only one of its addresses.
        const ip = remote.address !== undefined && remote.address.length > 0 ? remote.address : beacon.ip
        const port = Number(beacon.httpPort)
        const base = Number.isFinite(port) && port > 0 ? `http://${ip}:${port}` : undefined
        remember({
          ...beacon,
          ip,
          httpPort: Number.isFinite(port) ? port : beacon.httpPort,
          ...(base === undefined ? {} : { mcpUrl: `${base}/mcp`, apiUrl: `${base}/api/v1`, wellKnown: `${base}/.well-known/dsh-cells-interlinked` }),
        })
      } catch {
        // Not a beacon; ignore other traffic on this port.
      }
    })

    socket.bind({ port, exclusive: false }, () => {
      try {
        socket.setBroadcast(true)
      } catch {
        // Broadcast may be refused; unicast beacons still arrive.
      }
      const probe = Buffer.from(PROBE_TEXT, 'utf8')
      const sendProbe = () => {
        for (const address of broadcastTargets()) socket.send(probe, port, address, () => {})
      }
      sendProbe()
      const repeat = setInterval(sendProbe, 1000)
      setTimeout(() => {
        clearInterval(repeat)
        closed = true
        try {
          socket.close()
        } catch {
          // Already closed.
        }
        resolve([...found.values()].sort((left, right) => (right.seenAt ?? 0) - (left.seenAt ?? 0)))
      }, Math.max(500, seconds * 1000))
    })
  })
}

/**
 * Print one hub with ready-to-paste client configuration.
 * @param {object} hub - beacon or descriptor.
 * @param {number} index - 1-based ordinal.
 * @param {number} discoveryPort - port used for scanning.
 */
function printHub(hub, index, discoveryPort) {
  const mcpUrl = hub.mcpUrl ?? `${hub.endpoints?.mcp ?? ''}`
  const apiUrl = hub.apiUrl ?? `${hub.endpoints?.api ?? ''}`
  const wellKnown = hub.wellKnown ?? `${hub.endpoints?.wellKnown ?? ''}`
  const name = hub.name ?? 'LAN hub'
  console.log(`\n${index}. ${name}`)
  console.log(`   host          ${hub.host ?? 'unknown'} (${hub.ip ?? 'unknown'})`)
  if (Array.isArray(hub.alternates) && hub.alternates.length > 0) console.log(`   also seen at  ${hub.alternates.join(', ')}`)
  console.log(`   MCP           ${mcpUrl}`)
  console.log(`   REST          ${apiUrl}`)
  console.log(`   descriptor    ${wellKnown}`)
  if (Array.isArray(hub.tools) && hub.tools.length > 0) console.log(`   MCP tools     ${hub.tools.join(', ')}`)
  console.log('\n   Claude Code:')
  console.log(`     claude mcp add --transport http cells-interlinked ${mcpUrl}`)
  console.log('\n   Cursor (~/.cursor/mcp.json):')
  console.log(`     { "mcpServers": { "cells-interlinked": { "url": "${mcpUrl}" } } }`)
  console.log('\n   DeepSeek Harness (profile cordis.patch.yml):')
  console.log('     - insert:')
  console.log(`         - id: cells-hub-client`)
  console.log(`           name: '@deepseek-ai/dsh-mcp-client'`)
  console.log('           config:')
  console.log('             serverName: cells-interlinked')
  console.log('             transport: streamable-http')
  console.log(`             url: ${mcpUrl}`)
  console.log('             failOnStartupError: false')
  console.log('\n   Plain HTTP:')
  console.log(`     curl ${wellKnown}`)
  console.log(`     curl -X POST ${apiUrl}/board -H 'content-type: application/json' -d '{"text":"hello from a peer","name":"peer"}'`)
  console.log(`     curl -X POST ${apiUrl}/tasks -H 'content-type: application/json' -d '{"prompt":"summarize today","name":"peer"}'`)
  if (hub.v === undefined) console.log(`\n   (answered directly; beacons use udp/${discoveryPort})`)
}

export async function main() {
  const options = parseArgs(process.argv.slice(2))
  const port = Number(options.port ?? 45872)
  const seconds = Number(options.seconds ?? 3)
  const timeoutMs = Number(options.timeout ?? 2000)

  if (typeof options.url === 'string') {
    const descriptor = await describeUrl(options.url)
    if (options.json === true) {
      console.log(JSON.stringify(descriptor, null, 2))
      return
    }
    printHub({ ...descriptor, mcpUrl: descriptor.endpoints?.mcp, apiUrl: descriptor.endpoints?.api, wellKnown: descriptor.endpoints?.wellKnown, tools: (descriptor.tools ?? []).map(tool => tool.name) }, 1, descriptor.endpoints?.discoveryPort ?? port)
    return
  }

  // --probe / --scan: unicast only, for virtual LANs that drop broadcast.
  const targeted = typeof options.probe === 'string' || typeof options.scan === 'string'
  if (targeted) {
    const hosts = []
    if (typeof options.probe === 'string') hosts.push(...parseCidr(options.probe))
    if (typeof options.scan === 'string') {
      for (const part of options.scan.split(',').map(item => item.trim()).filter(Boolean)) hosts.push(...parseCidr(part))
    }
    const unique = [...new Set(hosts)]
    if (unique.length === 0) throw new Error('nothing to probe; pass --probe <ip> or --scan <cidr>')
    if (options.quiet !== true) console.error(`probing ${unique.length} address(es) on udp/${Number.isFinite(port) ? port : 45872} …`)
    const hubs = await probeTargets({ hosts: unique, port: Number.isFinite(port) ? port : 45872, timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 2000 })
    if (options.json === true) {
      console.log(JSON.stringify(hubs, null, 2))
      return
    }
    if (hubs.length === 0) {
      console.log(`No hub answered a unicast probe on ${unique.length} address(es), udp/${port}, within ${timeoutMs}ms.`)
      console.log('Check that the hub host is running, the address is the one this machine can route to,')
      console.log('and inbound UDP on the discovery port is allowed there.')
      console.log('If TCP works but UDP is filtered, skip discovery: --url http://<host>:45871')
      return
    }
    console.log(`Found ${hubs.length} hub(s) by unicast probe.`)
    hubs.forEach((hub, index) => printHub(hub, index + 1, port))
    return
  }

  const hubs = await scan({ port: Number.isFinite(port) ? port : 45872, seconds: Number.isFinite(seconds) ? seconds : 3 })
  if (options.json === true) {
    console.log(JSON.stringify(hubs, null, 2))
    return
  }
  if (hubs.length === 0) {
    console.log(`No hub answered on udp/${port} within ${seconds}s.`)
    console.log('Check that the hub host is running, both machines are on the same subnet,')
    console.log('and the hub host allows inbound UDP on the discovery port (Windows Firewall).')
    console.log('If you know the address, fetch it directly: --url http://<host>:45871')
    console.log('On a VPN or virtual LAN that drops broadcast, probe directly instead:')
    console.log('  --probe <host-ip>     or     --scan <cidr>')
    return
  }
  console.log(`Found ${hubs.length} hub(s).`)
  hubs.forEach((hub, index) => printHub(hub, index + 1, port))
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
