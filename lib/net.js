/**
 * Network facts for the beacon and status surfaces: the IPv4 addresses other
 * machines can reach, and the per-interface broadcast addresses a datagram must
 * be sent to in order to leave this host.
 */

import { networkInterfaces, hostname } from 'node:os'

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

/**
 * @param {{ family: string | number, internal: boolean, address: string, netmask: string }} info - an interface record.
 * @returns {boolean} whether this is a LAN IPv4 record.
 */
function isLanIpv4(info) {
  const family = info.family
  return (family === 'IPv4' || family === 4) && !info.internal && typeof info.address === 'string'
}

/**
 * Rank a LAN address for advertising: RFC1918 private ranges are the ones a peer
 * is most likely to reach, link-local addresses are least useful, and anything
 * else (VPN or virtual adapters) sits between them.
 * @param {string} address - dotted IPv4 address.
 * @returns {number} lower sorts earlier.
 */
function rank(address) {
  const parts = address.split('.').map(Number)
  if (parts[0] === 10) return 0
  if (parts[0] === 192 && parts[1] === 168) return 1
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 2
  if (parts[0] === 169 && parts[1] === 254) return 9
  return 5
}

/** @returns {{ address: string, interfaceName: string }[]} reachable IPv4 addresses, best first, deduplicated. */
export function lanAddresses() {
  const seen = new Set()
  const found = []
  for (const [interfaceName, records] of Object.entries(networkInterfaces())) {
    for (const info of records ?? []) {
      if (!isLanIpv4(info) || seen.has(info.address)) continue
      seen.add(info.address)
      found.push({ address: info.address, interfaceName })
    }
  }
  return found.sort((left, right) => rank(left.address) - rank(right.address) || left.interfaceName.localeCompare(right.interfaceName))
}

/** @returns {string} this machine's host name, for banners and beacon names. */
export function hostName() {
  try {
    return hostname()
  } catch {
    return 'unknown-host'
  }
}

/**
 * Destination addresses for a broadcast datagram: the limited broadcast address
 * plus one computed broadcast address per LAN interface.
 * @returns {string[]} distinct destinations.
 */
export function broadcastTargets() {
  const targets = new Set(['255.255.255.255'])
  for (const records of Object.values(networkInterfaces())) {
    for (const info of records ?? []) {
      if (!isLanIpv4(info) || typeof info.netmask !== 'string') continue
      try {
        const address = ipToInt(info.address)
        const mask = ipToInt(info.netmask)
        targets.add(intToIp((address & mask) | (~mask >>> 0)))
      } catch {
        // A malformed netmask only costs one destination.
      }
    }
  }
  return [...targets]
}
