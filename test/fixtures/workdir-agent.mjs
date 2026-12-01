/**
 * Bridge test fixture for `--workdir`: it reads whatever the hub put in its inbox
 * and writes two files back into the outbox, so the whole file round trip is
 * exercised without a model.
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const inbox = process.env.CELLS_INBOX_DIR
const outbox = process.env.CELLS_OUTBOX_DIR
const prompt = process.env.CELLS_PROMPT ?? ''

if (inbox === undefined || outbox === undefined) {
  process.stderr.write('workdir fixture: CELLS_INBOX_DIR and CELLS_OUTBOX_DIR must be set\n')
  process.exit(1)
}

const received = readdirSync(inbox)
const contents = received.map(name => readFileSync(join(inbox, name), 'utf8')).join('\n')

writeFileSync(join(outbox, 'answer.txt'), `prompt was: ${prompt}\nreceived: ${received.join(', ')}\n`)
writeFileSync(join(outbox, 'summary.txt'), contents.toUpperCase())

process.stdout.write(`handled ${received.length} file(s)`)
