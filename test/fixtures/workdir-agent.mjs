/**
 * Bridge fixture for `--workdir`: it reads whatever the hub put in its inbox,
 * including nested paths, and writes two files back — one at the outbox root and
 * one in a subdirectory — so path preservation is exercised end to end.
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const inbox = process.env.CELLS_INBOX_DIR
const outbox = process.env.CELLS_OUTBOX_DIR
const prompt = process.env.CELLS_PROMPT ?? ''

if (inbox === undefined || outbox === undefined) {
  process.stderr.write('workdir fixture: CELLS_INBOX_DIR and CELLS_OUTBOX_DIR must be set\n')
  process.exit(1)
}

/** @param {string} root - directory. @param {string} [prefix] - accumulated prefix. @returns {string[]} relative paths. */
function walk(root, prefix = '') {
  const found = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) found.push(...walk(join(root, entry.name), relative))
    else found.push(relative)
  }
  return found
}

const received = walk(inbox)
const contents = received.map(relative => readFileSync(join(inbox, ...relative.split('/')), 'utf8')).join('\n')

writeFileSync(join(outbox, 'answer.txt'), `prompt was: ${prompt}\nreceived: ${received.join(', ')}\n`)
mkdirSync(join(outbox, 'src'), { recursive: true })
writeFileSync(join(outbox, 'src', 'summary.txt'), contents.toUpperCase())

process.stdout.write(`handled ${received.length} file(s)`)
