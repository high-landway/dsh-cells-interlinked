#!/usr/bin/env node
/**
 * OpenAI-compatible chat adapter for peer/bridge.mjs.
 *
 * Works for OpenAI itself, DeepSeek, and any gateway that speaks the same
 * `/chat/completions` shape.
 *
 *   CELLS_API_KEY=sk-...            (or OPENAI_API_KEY)
 *   CELLS_BASE_URL=https://api.deepseek.com      optional
 *   CELLS_MODEL=deepseek-chat                     required in practice
 *   CELLS_SYSTEM="you are terse"                  optional
 *
 * The prompt arrives in CELLS_PROMPT; the answer goes to stdout. A non-zero exit
 * tells the bridge the dispatch failed, with the reason on stderr.
 */

function fail(message) {
  process.stderr.write(`openai adapter: ${message}\n`)
  process.exitCode = 1
  throw new Error(message)
}

const prompt = process.env.CELLS_PROMPT ?? ''
if (prompt.trim().length === 0) fail('CELLS_PROMPT is empty')

const apiKey = process.env.CELLS_API_KEY ?? process.env.OPENAI_API_KEY ?? ''
if (apiKey.length === 0) fail('set CELLS_API_KEY (or OPENAI_API_KEY)')

const baseUrl = (process.env.CELLS_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
const model = process.env.CELLS_MODEL ?? 'gpt-4o-mini'
const system = process.env.CELLS_SYSTEM
const maxTokens = Number(process.env.CELLS_MAX_TOKENS ?? 1024)

const messages = []
if (typeof system === 'string' && system.trim().length > 0) messages.push({ role: 'system', content: system })
messages.push({ role: 'user', content: prompt })

let response
try {
  response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens }),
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
const answer = data?.choices?.[0]?.message?.content
if (typeof answer !== 'string' || answer.trim().length === 0) fail('the response contained no message content')

process.stdout.write(answer)
