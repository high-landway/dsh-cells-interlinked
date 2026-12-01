/**
 * Bridge test fixture for the `--exec-module` hook: exports the `respond`
 * contract the bridge looks for, and fails on demand so the failure path is
 * covered too.
 */

/**
 * @param {{ prompt: string }} input - the dispatch prompt.
 * @returns {string} the answer.
 */
export function respond({ prompt }) {
  if (prompt.startsWith('FAIL')) throw new Error('fixture asked to fail')
  return `MODULE:${prompt}`
}
