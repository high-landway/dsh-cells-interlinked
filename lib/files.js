/**
 * Content-addressed blob storage for files peers exchange with the hub.
 *
 * Blobs live under `<stateDir>/files/<ab>/<sha256>` and are addressed only by
 * hash: nothing in this module ever opens a path supplied by a peer, so an
 * upload cannot read or overwrite an arbitrary file. Identical content collapses
 * onto one blob while each upload keeps its own metadata record.
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Create the blob store.
 * @param {{ directory: string, log?: object }} options - blob root.
 * @returns {object} the store.
 */
export function createBlobStore({ directory, log }) {
  /**
   * @param {string} sha256 - content hash.
   * @returns {string} absolute blob path.
   */
  function pathOf(sha256) {
    return join(directory, sha256.slice(0, 2), sha256)
  }

  /**
   * Store one buffer, reusing an existing identical blob.
   * @param {Buffer} buffer - bytes.
   * @returns {Promise<{ sha256: string, size: number, path: string, deduped: boolean }>} the blob.
   */
  async function put(buffer) {
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const target = pathOf(sha256)
    try {
      const existing = await stat(target)
      if (existing.size === buffer.length) return { sha256, size: buffer.length, path: target, deduped: true }
    } catch {
      // Not stored yet.
    }
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temporary, buffer)
    await rename(temporary, target)
    return { sha256, size: buffer.length, path: target, deduped: false }
  }

  /**
   * Read one blob fully.
   * @param {string} sha256 - content hash.
   * @returns {Promise<Buffer>} bytes.
   */
  async function read(sha256) {
    return readFile(pathOf(sha256))
  }

  /**
   * Open one blob for streaming.
   * @param {string} sha256 - content hash.
   * @returns {import('node:fs').ReadStream} the stream.
   */
  function stream(sha256) {
    return createReadStream(pathOf(sha256))
  }

  /**
   * Remove one blob, ignoring a missing file.
   * @param {string} sha256 - content hash.
   * @returns {Promise<void>} when removed.
   */
  async function remove(sha256) {
    try {
      await unlink(pathOf(sha256))
    } catch (error) {
      if (error?.code !== 'ENOENT') log?.warn?.(`cannot remove blob ${sha256}: ${error.message}`)
    }
  }

  /** @returns {Promise<boolean>} whether the blob exists. */
  async function exists(sha256) {
    try {
      await stat(pathOf(sha256))
      return true
    } catch {
      return false
    }
  }

  return { put, read, stream, remove, exists, pathOf }
}
