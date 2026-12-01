#!/usr/bin/env node
/**
 * Google Gemini adapter for peer/bridge.mjs.
 *
 *   GEMINI_API_KEY=...               (or CELLS_API_KEY)
 *   CELLS_MODEL=gemini-2.0-flash     optional
 *   CELLS_BASE_URL=https://generativelanguage.googleapis.com   optional
 *   CELLS_SYSTEM="you are terse"     optional
 *
 * The prompt arrives in CELLS_PROMPT; the answer goes to stdout.
 */

function fail(message) {
  process.stderr.write(`gemini adapter: ${message}\n`)
  process.exitCode = 1
  throw new Error(message)
}

const prompt = process.env.CELLS_PROMPT ?? ''
if (prompt.trim().length === 0) fail('CELLS_PROMPT is empty')

const apiKey = process.env.GEMINI_API_KEY ?? process.env.CELLS_API_KEY ?? ''
if (apiKey.length === 0) fail('set GEMINI_API_KEY (or CELLS_API_KEY)')

const baseUrl = (process.env.CELLS_BASE_URL ?? 'https://generativelanguage.googleapis.com').replace(/\/+$/, '')
const model = process.env.CELLS_MODEL ?? 'gemini-2.0-flash'
const system = process.env.CELLS_SYSTEM

const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }] }
if (typeof system === 'string' && system.trim().length > 0) {
  body.systemInstruction = { parts: [{ text: system }] }
}

let response
try {
  response = await fetch(`${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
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
const parts = data?.candidates?.[0]?.content?.parts
const answer = Array.isArray(parts) ? parts.map(part => part?.text ?? '').join('') : ''
if (answer.trim().length === 0) fail('the response contained no text part')

process.stdout.write(answer)
