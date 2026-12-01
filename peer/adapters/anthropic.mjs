#!/usr/bin/env node
/**
 * Anthropic Messages adapter for peer/bridge.mjs.
 *
 *   ANTHROPIC_API_KEY=sk-ant-...     (or CELLS_API_KEY)
 *   CELLS_MODEL=...                   required; use a model your account can call
 *   CELLS_BASE_URL=https://api.anthropic.com      optional
 *   CELLS_MAX_TOKENS=1024                          optional
 *   CELLS_SYSTEM="you are terse"                   optional
 *
 * The prompt arrives in CELLS_PROMPT; the answer goes to stdout.
 */

function fail(message) {
  process.stderr.write(`anthropic adapter: ${message}\n`)
  process.exitCode = 1
  throw new Error(message)
}

const prompt = process.env.CELLS_PROMPT ?? ''
if (prompt.trim().length === 0) fail('CELLS_PROMPT is empty')

const apiKey = process.env.ANTHROPIC_API_KEY ?? process.env.CELLS_API_KEY ?? ''
if (apiKey.length === 0) fail('set ANTHROPIC_API_KEY (or CELLS_API_KEY)')

const model = process.env.CELLS_MODEL ?? ''
if (model.length === 0) fail('set CELLS_MODEL to a model your account can call, for example claude-sonnet-4-5')

const baseUrl = (process.env.CELLS_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '')
const system = process.env.CELLS_SYSTEM
const maxTokens = Number(process.env.CELLS_MAX_TOKENS ?? 1024)

const body = {
  model,
  max_tokens: maxTokens,
  messages: [{ role: 'user', content: prompt }],
}
if (typeof system === 'string' && system.trim().length > 0) body.system = system

let response
try {
  response = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Number(process.env.CELLS_TIMEOUT_MS ?? 120000)),
  })
} catch (error) {
  fail(`request failed: ${error instanceof Error ? error.message : String(error)}`)
}

if (!response.ok) {
  const detail = await response.text().catch(() => '')
  fail(`${response.status} from ${baseUrl}: ${detail.slice(0, 300)}`)
}

const data = await response.json()
const answer = Array.isArray(data?.content)
  ? data.content.filter(block => block?.type === 'text').map(block => block.text).join('')
  : ''
if (answer.trim().length === 0) fail('the response contained no text content')

process.stdout.write(answer)
