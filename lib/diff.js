/**
 * A small line-based unified diff.
 *
 * The plugin needs to say *which* lines a peer changed, not to be a full diff
 * engine: identical prefixes and suffixes are trimmed first, and only a bounded
 * middle is compared with an LCS table. A middle that is too large collapses
 * into one replaced block, which is still a truthful diff — just not a minimal
 * one. That keeps memory bounded whatever a peer sends back.
 */

/** Largest number of lines compared with the LCS table on each side. */
const LCS_LIMIT = 1500

/** Lines of context kept around a change. */
const CONTEXT = 3

/**
 * Split text into lines, ignoring one trailing newline so a file that only
 * differs by its final newline is not reported as changed twice.
 * @param {string} text - file content.
 * @returns {string[]} lines.
 */
export function splitLines(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n')
  if (normalized.length === 0) return []
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Longest common subsequence of two line arrays, as pairs of indexes.
 * @param {string[]} left - baseline lines.
 * @param {string[]} right - changed lines.
 * @returns {Array<[number, number]>} matched index pairs, ascending.
 */
function commonSubsequence(left, right) {
  const rows = left.length
  const columns = right.length
  if (rows === 0 || columns === 0) return []
  const table = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1))
  for (let row = rows - 1; row >= 0; row--) {
    for (let column = columns - 1; column >= 0; column--) {
      table[row][column] = left[row] === right[column]
        ? table[row + 1][column + 1] + 1
        : Math.max(table[row + 1][column], table[row][column + 1])
    }
  }
  const pairs = []
  let row = 0
  let column = 0
  while (row < rows && column < columns) {
    if (left[row] === right[column]) {
      pairs.push([row, column])
      row++
      column++
      continue
    }
    if (table[row + 1][column] >= table[row][column + 1]) row++
    else column++
  }
  return pairs
}

/**
 * Build the edit script between two line arrays.
 * @param {string[]} before - baseline lines.
 * @param {string[]} after - changed lines.
 * @returns {Array<{ type: 'same' | 'add' | 'remove', line: string }>} edits.
 */
function edits(before, after) {
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head++
  let tail = 0
  while (
    tail < before.length - head
    && tail < after.length - head
    && before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) tail++

  const script = []
  for (let index = 0; index < head; index++) script.push({ type: 'same', line: before[index] })

  const middleBefore = before.slice(head, before.length - tail)
  const middleAfter = after.slice(head, after.length - tail)
  if (middleBefore.length === 0) {
    for (const line of middleAfter) script.push({ type: 'add', line })
  } else if (middleAfter.length === 0) {
    for (const line of middleBefore) script.push({ type: 'remove', line })
  } else if (middleBefore.length <= LCS_LIMIT && middleAfter.length <= LCS_LIMIT) {
    const pairs = commonSubsequence(middleBefore, middleAfter)
    let left = 0
    let right = 0
    for (const [row, column] of pairs) {
      for (; left < row; left++) script.push({ type: 'remove', line: middleBefore[left] })
      for (; right < column; right++) script.push({ type: 'add', line: middleAfter[right] })
      script.push({ type: 'same', line: middleBefore[row] })
      left++
      right++
    }
    for (; left < middleBefore.length; left++) script.push({ type: 'remove', line: middleBefore[left] })
    for (; right < middleAfter.length; right++) script.push({ type: 'add', line: middleAfter[right] })
  } else {
    // Too large to align cheaply: report one replaced block instead of pretending.
    for (const line of middleBefore) script.push({ type: 'remove', line })
    for (const line of middleAfter) script.push({ type: 'add', line })
  }

  for (let index = before.length - tail; index < before.length; index++) script.push({ type: 'same', line: before[index] })
  return script
}

/**
 * Render a unified diff for one file and count the changes.
 * @param {string} before - baseline content.
 * @param {string} after - changed content.
 * @param {string} [path] - display path for the headers.
 * @param {{ context?: number }} [options] - context lines.
 * @returns {{ diff: string, added: number, removed: number, changed: boolean }} the diff.
 */
export function unifiedDiff(before, after, path = 'file', { context = CONTEXT } = {}) {
  const script = edits(splitLines(before), splitLines(after))
  let added = 0
  let removed = 0
  for (const edit of script) {
    if (edit.type === 'add') added++
    else if (edit.type === 'remove') removed++
  }
  if (added === 0 && removed === 0) return { diff: '', added: 0, removed: 0, changed: false }

  const lines = [`--- a/${path}`, `+++ b/${path}`]
  const indexOfChange = script
    .map((edit, index) => (edit.type === 'same' ? -1 : index))
    .filter(index => index >= 0)

  let cursor = 0
  while (cursor < indexOfChange.length) {
    const start = Math.max(0, indexOfChange[cursor] - context)
    let end = indexOfChange[cursor]
    // Extend the hunk while the next change is close enough to share context.
    while (cursor + 1 < indexOfChange.length && indexOfChange[cursor + 1] - end <= context * 2) {
      cursor++
      end = indexOfChange[cursor]
    }
    const stop = Math.min(script.length, end + context + 1)
    let beforeLine = 0
    let afterLine = 0
    for (let index = 0; index < start; index++) {
      if (script[index].type !== 'add') beforeLine++
      if (script[index].type !== 'remove') afterLine++
    }
    const body = []
    let beforeCount = 0
    let afterCount = 0
    for (let index = start; index < stop; index++) {
      const edit = script[index]
      if (edit.type === 'same') {
        body.push(` ${edit.line}`)
        beforeCount++
        afterCount++
      } else if (edit.type === 'remove') {
        body.push(`-${edit.line}`)
        beforeCount++
      } else {
        body.push(`+${edit.line}`)
        afterCount++
      }
    }
    lines.push(`@@ -${beforeCount === 0 ? beforeLine : beforeLine + 1},${beforeCount} +${afterCount === 0 ? afterLine : afterLine + 1},${afterCount} @@`)
    lines.push(...body)
    cursor++
  }

  return { diff: `${lines.join('\n')}\n`, added, removed, changed: true }
}

/**
 * One-line summary of a diff, for list views.
 * @param {{ added: number, removed: number }} counts - change counts.
 * @returns {string} the summary.
 */
export function diffSummary({ added, removed }) {
  const parts = []
  if (added > 0) parts.push(`+${added}`)
  if (removed > 0) parts.push(`-${removed}`)
  return parts.length === 0 ? 'no change' : parts.join(' ')
}
