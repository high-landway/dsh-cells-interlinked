/**
 * Small shared helpers for the LAN collaboration hub: identifiers, bounded
 * input coercion, and crash-safe JSON persistence.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Current wall-clock milliseconds. */
export function now() {
  return Date.now()
}

/**
 * A caller-input failure: reported to a peer as HTTP 400 rather than 500, and to
 * the model as a tool error.
 */
export class BadRequest extends Error {
  /**
   * @param {string} message - what the caller must change.
   */
  constructor(message) {
    super(message)
    this.name = 'BadRequest'
    this.status = 400
  }
}

/**
 * A short, collision-resistant identifier with a readable prefix.
 * @param {string} prefix - prefix such as `t-` or `peer-`.
 * @returns {string} the identifier.
 */
export function shortId(prefix = '') {
  return prefix + randomUUID().replace(/-/g, '').slice(0, 10)
}

/**
 * Coerce to an integer inside bounds, falling back when the value is unusable.
 * @param {unknown} value - candidate.
 * @param {number} min - inclusive lower bound.
 * @param {number} max - inclusive upper bound.
 * @param {number} fallback - value used when the candidate is not a number.
 * @returns {number} the bounded integer.
 */
export function clampInt(value, min, max, fallback) {
  // null and undefined mean "not supplied", which must reach the fallback rather
  // than coerce to 0: a missing `?wait=` query must not turn a long poll into an
  // immediate reply.
  if (value === null || value === undefined || value === '') return fallback
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/**
 * Trim a string and bound its length; every other type becomes an empty string,
 * because peer input is untrusted.
 * @param {unknown} value - candidate.
 * @param {number} max - maximum length.
 * @returns {string} the bounded text.
 */
export function clampText(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

/**
 * Read JSON, returning the fallback for a missing or unparsable file.
 * @param {string} file - absolute path.
 * @param {unknown} fallback - value on any failure.
 * @returns {unknown} parsed value or the fallback.
 */
export function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * Write JSON through a sibling temporary file and a rename, so a reader never
 * observes a half-written document.
 * @param {string} file - absolute path.
 * @param {unknown} value - JSON-serializable value.
 */
export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(temporary, file)
}

/**
 * Compact a network address for display and rate-limit keys.
 * @param {string | undefined} address - socket remote address.
 * @returns {string} address without an IPv4-mapped IPv6 prefix.
 */
export function plainAddress(address) {
  if (typeof address !== 'string') return 'unknown'
  return address.startsWith('::ffff:') ? address.slice(7) : address
}
