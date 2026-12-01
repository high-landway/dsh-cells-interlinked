/**
 * Small shared helpers for the LAN collaboration hub: identifiers, bounded
 * input coercion, and crash-safe JSON persistence.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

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

/**
 * Reduce a peer-supplied name to a safe display name: one path segment, no
 * control characters, no leading dots, bounded length.
 * @param {unknown} value - candidate name.
 * @param {string} [fallback] - name used when nothing usable remains.
 * @returns {string} the safe name.
 */
export function safeName(value, fallback = 'file') {
  const raw = clampText(value, 200)
  const segments = raw.split(/[\\/]/)
  const last = segments[segments.length - 1] ?? ''
  const cleaned = last
    .replace(/[\u0000-\u001f<>:"|?*]+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, 120)
  return cleaned.length > 0 ? cleaned : fallback
}

/**
 * Accept only a plausible `type/subtype` media type.
 * @param {unknown} value - candidate.
 * @returns {string} the media type, or `application/octet-stream`.
 */
export function safeMediaType(value) {
  const text = clampText(value, 120).toLowerCase()
  return /^[\w.+-]+\/[\w.+-]+$/.test(text) ? text : 'application/octet-stream'
}

/**
 * The real path of the nearest ancestor that exists, so a not-yet-created
 * destination can still be checked against a root without creating anything.
 * @param {string} target - absolute path.
 * @returns {string} a real absolute path.
 */
function realAncestor(target) {
  let current = target
  for (;;) {
    try {
      return realpathSync(current)
    } catch {
      const parent = dirname(current)
      if (parent === current) return current
      current = parent
    }
  }
}

/**
 * @param {string} root - absolute root.
 * @returns {string} the root with a trailing separator.
 */
function withSeparator(root) {
  return root.endsWith(sep) ? root : root + sep
}

/**
 * Resolve a path that must already exist inside a root, following symlinks, so a
 * link cannot point outside the root.
 * @param {string} root - absolute root directory.
 * @param {string} candidate - path relative to the root, or absolute.
 * @returns {string | null} the real path, or null when it escapes the root.
 */
export function resolveExistingInside(root, candidate) {
  let rootReal
  let targetReal
  try {
    rootReal = realpathSync(root)
    targetReal = realpathSync(resolve(rootReal, candidate))
  } catch {
    return null
  }
  if (targetReal === rootReal) return rootReal
  return targetReal.startsWith(withSeparator(rootReal)) ? targetReal : null
}

/**
 * Resolve a destination that may not exist yet, requiring the nearest existing
 * ancestor to resolve inside the root. Nothing is created here.
 * @param {string} root - absolute root directory.
 * @param {string} candidate - path relative to the root, or absolute.
 * @returns {string | null} the absolute target path, or null when it escapes.
 */
export function resolveForWriteInside(root, candidate) {
  let rootReal
  try {
    rootReal = realpathSync(root)
  } catch {
    return null
  }
  const target = resolve(rootReal, candidate)
  if (target !== rootReal && !target.startsWith(withSeparator(rootReal))) return null
  const ancestor = realAncestor(target)
  if (ancestor !== rootReal && !ancestor.startsWith(withSeparator(rootReal))) return null
  return target
}

/**
 * Join a safe relative destination onto a root for callers that already resolved
 * the root; exported so tools can build `dir/file` paths consistently.
 * @param {string} root - absolute root.
 * @param {string} relative - relative path with forward slashes.
 * @returns {string} absolute path.
 */
export function joinInside(root, relative) {
  return join(root, ...String(relative).split('/').filter(part => part.length > 0 && part !== '.' && part !== '..'))
}
