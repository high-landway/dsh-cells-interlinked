/**
 * Unit tests for the hub's own diff and path normalization: the attribution
 * feature rests on both, so they are checked without any network or plugin.
 *
 *   node test/diff.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { splitLines, unifiedDiff } from '../lib/diff.js'
import { normalizeRelativePath } from '../lib/changes.js'

test('a modified line is reported as one removal and one addition', () => {
  const result = unifiedDiff('a\nb\nc\nd\ne\n', 'a\nB\nc\nd\ne\nf\n', 'src/app.ts')
  assert.equal(result.changed, true)
  assert.equal(result.removed, 1)
  assert.equal(result.added, 2)
  assert.match(result.diff, /^--- a\/src\/app\.ts$/m)
  assert.match(result.diff, /^\+\+\+ b\/src\/app\.ts$/m)
  assert.match(result.diff, /^@@ /m)
  assert.match(result.diff, /^\+B$/m)
  assert.match(result.diff, /^-b$/m)
  assert.match(result.diff, /^\+f$/m)
  assert.match(result.diff, /^ [ace]$/m, 'unchanged context lines are kept')
})

test('identical content produces no diff', () => {
  const result = unifiedDiff('same\nsame\n', 'same\nsame\n', 'x')
  assert.equal(result.changed, false)
  assert.equal(result.diff, '')
  assert.equal(result.added, 0)
  assert.equal(result.removed, 0)
})

test('an empty baseline means everything is an addition', () => {
  const result = unifiedDiff('', 'one\ntwo\n', 'new.txt')
  assert.equal(result.added, 2)
  assert.equal(result.removed, 0)
  assert.match(result.diff, /^\+one$/m)
})

test('a large rewrite collapses into one block instead of filling memory', () => {
  const before = Array.from({ length: 3000 }, (_, index) => `old ${index}`).join('\n')
  const after = Array.from({ length: 3000 }, (_, index) => `new ${index}`).join('\n')
  const result = unifiedDiff(before, after, 'big.txt')
  assert.equal(result.changed, true)
  assert.equal(result.added, 3000)
  assert.equal(result.removed, 3000)
})

test('splitLines ignores exactly one trailing newline', () => {
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b'])
  assert.deepEqual(splitLines('a\nb'), ['a', 'b'])
  assert.deepEqual(splitLines(''), [])
  assert.deepEqual(splitLines('a\r\nb\r\n'), ['a', 'b'])
})

test('workspace paths are normalized or refused', () => {
  assert.equal(normalizeRelativePath('src/app.ts'), 'src/app.ts')
  assert.equal(normalizeRelativePath('src\\app.ts'), 'src/app.ts')
  assert.equal(normalizeRelativePath('./src//app.ts'), 'src/app.ts')
  assert.equal(normalizeRelativePath('/etc/passwd'), 'etc/passwd', 'an absolute path is read as relative')
  assert.equal(normalizeRelativePath('../escape'), null)
  assert.equal(normalizeRelativePath('a/../../b'), null)
  assert.equal(normalizeRelativePath('   '), null)
  assert.equal(normalizeRelativePath('x'.repeat(400)), null)
})
