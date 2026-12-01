/**
 * Hub settings. The bundle's Cordis row carries no configuration keys, so the
 * plugin owns one JSON document and creates it with defaults on first start.
 * Every value is normalized on read: an unparsable or out-of-range field falls
 * back to its default instead of failing plugin activation.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { clampInt, clampText } from './util.js'

/** Defaults for every supported setting. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  displayName: 'DeepSeek Harness LAN hub',
  bindAddress: '0.0.0.0',
  httpPort: 45871,
  discoveryPort: 45872,
  discoveryEnabled: true,
  beaconIntervalMs: 2000,
  wakeOnTask: true,
  wakeOnBoardPost: false,
  wakeOnDispatchResult: true,
  taskTimeoutMs: 1800000,
  dispatchTimeoutMs: 15000,
  dispatchWaitSeconds: 60,
  dispatchSecret: '',
  dispatchAutoApply: true,
  maxBoardMessages: 500,
  maxPendingTasks: 100,
  maxMessageChars: 8000,
  maxPromptChars: 8000,
  maxAnswerChars: 20000,
  requestLimitPerMinute: 240,
  maxBodyBytes: 262144,
  filesEnabled: true,
  allowPeerUploads: true,
  maxFileBytes: 26214400,
  maxStoreBytes: 524288000,
  maxFiles: 200,
  fileRetentionMs: 604800000,
  maxInlineBytes: 1048576,
  maxEventStreams: 8,
  maxEventsBuffered: 500,
  maxOpenDispatchesPerPeer: 1,
  inboxLeaseMs: 60000,
  peerStaleAfterMs: 180000,
})

/** Settings that a reader may present as facts about the hub. */
const BOOLEAN_KEYS = ['enabled', 'discoveryEnabled', 'wakeOnTask', 'wakeOnBoardPost', 'wakeOnDispatchResult', 'filesEnabled', 'allowPeerUploads', 'dispatchAutoApply']

/**
 * The Harness home directory, matching the CLI's own resolution.
 * @returns {string} absolute directory.
 */
export function resolveDshHome() {
  const configured = process.env.DSH_HOME
  return typeof configured === 'string' && configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/**
 * Normalize one stored value against its default's type and bounds.
 * @param {string} key - setting name.
 * @param {unknown} value - candidate.
 * @returns {unknown} the normalized value.
 */
function normalizeOne(key, value) {
  const fallback = DEFAULTS[key]
  if (BOOLEAN_KEYS.includes(key)) return typeof value === 'boolean' ? value : fallback
  if (typeof fallback === 'number') {
    // Port 0 is meaningful: it asks the OS for a free port, which the hub then
    // reports back through its descriptor and beacon.
    if (key.endsWith('Port')) return clampInt(value, 0, 65535, fallback)
    // Files need room: 1 KiB up to 10 GiB for a single body or the whole store.
    if (key.endsWith('Bytes')) return clampInt(value, 1024, 10737418240, fallback)
    // Retention windows reach well past an hour: 200 ms up to 30 days.
    if (key.endsWith('Ms')) return clampInt(value, 200, 2592000000, fallback)
    if (key === 'requestLimitPerMinute') return clampInt(value, 10, 100000, fallback)
    // A dispatch wait may be switched off entirely, so 0 is a valid value here.
    if (key === 'dispatchWaitSeconds') return clampInt(value, 0, 300, fallback)
    if (key === 'maxOpenDispatchesPerPeer') return clampInt(value, 1, 10, fallback)
    return clampInt(value, 1, 1000000, fallback)
  }
  return clampText(value, 200) || fallback
}

/**
 * Merge stored and row-level overrides over the defaults.
 * @param {Record<string, unknown>} stored - parsed config document.
 * @param {Record<string, unknown>} overrides - the Cordis row's config, when present.
 * @returns {typeof DEFAULTS} normalized settings.
 */
function normalize(stored, overrides) {
  const merged = {}
  for (const key of Object.keys(DEFAULTS)) {
    const candidate = overrides[key] !== undefined ? overrides[key] : stored[key]
    merged[key] = candidate === undefined ? DEFAULTS[key] : normalizeOne(key, candidate)
  }
  return merged
}

/**
 * Load the hub settings, creating the document with defaults when absent.
 * @param {Record<string, unknown>} [overrides] - row config from the Loader.
 * @returns {{ config: typeof DEFAULTS, configPath: string, statePath: string, created: boolean }} settings and paths.
 */
export function loadConfig(overrides = {}) {
  const directory = join(resolveDshHome(), 'dsh-cells-interlinked')
  const configPath = join(directory, 'config.json')
  let stored = {}
  let created = false
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed
    } catch {
      stored = {}
    }
  } else {
    created = true
    try {
      mkdirSync(directory, { recursive: true })
      writeFileSync(configPath, JSON.stringify(DEFAULTS, null, 2) + '\n', 'utf8')
    } catch {
      // A read-only home only costs persistence; activation still proceeds.
    }
  }
  return {
    config: normalize(stored, overrides ?? {}),
    configPath,
    statePath: join(directory, 'state.json'),
    filesPath: join(directory, 'files'),
    created,
  }
}
