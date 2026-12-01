/**
 * Attribution and optimistic application of the files a peer sends back.
 *
 * The hub never trusts a peer to describe its own change: it compares the
 * returned bytes with the baseline it handed out, computes the diff itself, and
 * records one change record per file naming the peer and the dispatch. Applying
 * is optimistic — the workspace file is written only when it still matches the
 * baseline — because a silent overwrite of somebody else's work is worse than a
 * reported conflict.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { resolveForWriteInside } from './util.js'
import { unifiedDiff } from './diff.js'

/** Longest accepted workspace-relative path. */
const MAX_PATH = 300

/**
 * Normalize a peer-supplied path to a workspace-relative one, or reject it.
 * @param {unknown} value - candidate path.
 * @returns {string | null} the relative path, or null when unsafe.
 */
export function normalizeRelativePath(value) {
  const raw = String(value ?? '').replace(/\\/g, '/').trim()
  if (raw.length === 0 || raw.length > MAX_PATH) return null
  const parts = raw.split('/').filter(part => part.length > 0 && part !== '.')
  if (parts.length === 0) return null
  if (parts.some(part => part === '..')) return null
  return parts.join('/')
}

/**
 * @param {string} text - content.
 * @returns {string} sha256 hex digest.
 */
function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Read a file as text, or null when it does not exist.
 * @param {string} path - absolute path.
 * @returns {string | null} the content.
 */
function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * Create the change recorder.
 * @param {{ store: object, blobs: object, config: object, log?: object, workspaceRoot: () => string | null }} options - wiring.
 * @returns {{ record: (input: { dispatch: object, fileIds: string[] }) => Promise<object | null> }} the recorder.
 */
export function createChanges({ store, blobs, config, log, workspaceRoot }) {
  /**
   * Record (and maybe apply) the files one peer returned for one dispatch.
   * @param {{ dispatch: object, fileIds: string[] }} input - settled dispatch and its new files.
   * @returns {Promise<object | null>} the change record, or null when nothing was returned.
   */
  async function record({ dispatch, fileIds }) {
    if (!Array.isArray(fileIds) || fileIds.length === 0) return null
    const root = typeof workspaceRoot === 'function' ? workspaceRoot() : null
    const files = []

    for (const id of fileIds) {
      const file = store.file(id)
      if (file === undefined) continue
      const relative = normalizeRelativePath(file.path ?? file.name)
      if (relative === null) {
        files.push({ path: String(file.name ?? id), action: 'unknown', status: 'rejected', reason: 'unsafe path', added: 0, removed: 0, diff: '', fileId: id })
        continue
      }

      const headBuffer = await blobs.read(file.sha256).catch(() => null)
      if (headBuffer === null) {
        files.push({ path: relative, action: 'unknown', status: 'rejected', reason: 'the stored bytes are gone', added: 0, removed: 0, diff: '', fileId: id })
        continue
      }
      const headText = headBuffer.toString('utf8')

      // The baseline is whatever the hub handed out for this exact path.
      const baseline = (dispatch.baseFiles ?? [])
        .map(baseId => store.file(baseId))
        .find(candidate => candidate !== undefined && normalizeRelativePath(candidate.path ?? candidate.name) === relative)
      const baseText = baseline === undefined
        ? ''
        : (await blobs.read(baseline.sha256).catch(() => null))?.toString('utf8') ?? ''
      const comparison = unifiedDiff(baseText, headText, relative)

      let status = 'recorded'
      let reason = null
      if (config.dispatchAutoApply !== false) {
        if (root === null) {
          status = 'skipped'
          reason = 'no workspace is known, so nothing was written'
        } else {
          const target = resolveForWriteInside(root, relative)
          if (target === null) {
            status = 'conflict'
            reason = 'the path resolves outside the workspace'
          } else {
            const current = readText(target)
            const unchanged = baseline === undefined
              ? current === null
              : current !== null && digest(current) === baseline.sha256
            if (!unchanged) {
              status = 'conflict'
              reason = baseline === undefined
                ? 'the file appeared in the workspace since this dispatch'
                : 'the file changed in the workspace since this dispatch'
            } else {
              try {
                mkdirSync(dirname(target), { recursive: true })
                writeFileSync(target, headBuffer)
                status = 'applied'
              } catch (error) {
                status = 'conflict'
                reason = `cannot write: ${error instanceof Error ? error.message : String(error)}`
              }
            }
          }
        }
      }

      files.push({
        path: relative,
        action: baseline === undefined ? 'create' : 'modify',
        status,
        reason,
        added: comparison.added,
        removed: comparison.removed,
        diff: comparison.diff,
        fileId: id,
      })
    }

    if (files.length === 0) return null
    const change = store.addChange({
      dispatchId: dispatch.id,
      peerId: dispatch.peerId ?? null,
      peerName: dispatch.peerName,
      files,
    })
    log?.info?.(`change ${change.id} from ${dispatch.peerName}: ${files.map(file => `${file.path} ${file.status}`).join(', ')}`)
    return change
  }

  return { record }
}
