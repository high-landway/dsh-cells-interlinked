# Peer side

Everything a machine needs to take part **without installing the plugin**. Two
small zero-dependency scripts:

| Script | Purpose |
|---|---|
| `discover.mjs` | Find hubs on the LAN and print ready-to-paste client configuration. |
| `bridge.mjs` | Receive dispatched tasks and answer them with any model or command. |

Both need Node.js ≥ 20 and nothing else.

## Find a hub

```bash
node discover.mjs                     # listen + probe for 3 seconds
node discover.mjs --seconds 6 --json
node discover.mjs --url http://192.168.1.5:45871
```

## Be answerable for a hub

A hub only dispatches to a URL it can POST to. The bridge is that URL: it
validates the dispatch, runs your command (or module), reports progress, and
posts the answer back to the hub.

```bash
node bridge.mjs \
  --hub http://192.168.1.5:45871 \
  --name gpt \
  --capabilities summarize,translate \
  --description "GPT via the OpenAI API, good at long-text summarization" \
  --exec "node adapters/openai.mjs" \
  --token shared-secret
```

It registers itself with the hub, so it immediately shows up in the hub agent's
`cells_peers` roster with the capabilities and description you gave it.

### The command contract

There is no protocol to learn: the prompt arrives in **`CELLS_PROMPT`**, the
answer is whatever your command prints on **stdout**, and a **non-zero exit**
means failure (stderr becomes the reason the hub records).

The bridge runs the command with `shell: true`, captures stdout and stderr
through temporary files (no pipes), enforces `--timeout-ms`, and posts exactly
one reply — `answered` or `failed` — to the hub's reply URL, retrying twice on a
network error.

Also available to the command: `CELLS_DISPATCH_ID`, `CELLS_REPLY_URL`,
`CELLS_HUB`, `CELLS_PEER_NAME`.

### Built-in adapters

| Adapter | Environment |
|---|---|
| `adapters/openai.mjs` | `CELLS_API_KEY` (or `OPENAI_API_KEY`), `CELLS_BASE_URL` (default `https://api.openai.com/v1`), `CELLS_MODEL`, optional `CELLS_SYSTEM`, `CELLS_MAX_TOKENS` |
| `adapters/anthropic.mjs` | `ANTHROPIC_API_KEY` (or `CELLS_API_KEY`), `CELLS_MODEL` (required — any model your account can call), optional `CELLS_SYSTEM`, `CELLS_MAX_TOKENS` |
| `adapters/gemini.mjs` | `GEMINI_API_KEY` (or `CELLS_API_KEY`), `CELLS_MODEL` (default `gemini-2.0-flash`), optional `CELLS_SYSTEM` |

`adapters/openai.mjs` also covers DeepSeek and any OpenAI-compatible gateway:

```bash
# DeepSeek
CELLS_BASE_URL=https://api.deepseek.com CELLS_MODEL=deepseek-chat \
CELLS_API_KEY=$DEEPSEEK_API_KEY node bridge.mjs --hub http://192.168.1.5:45871 --name deepseek \
  --exec "node adapters/openai.mjs"
```

### Anything else

The hook is a command line, so anything that reads `CELLS_PROMPT` and prints an
answer works:

```bash
# Claude Code, headless: answers in a fresh session and exits
node bridge.mjs --name claude --exec "claude -p \"%CELLS_PROMPT%\""      # cmd
node bridge.mjs --name claude --exec 'claude -p "$CELLS_PROMPT"'         # sh

# Another DeepSeek Harness, driven over its SDK/ACP stdio interface, or any
# other local agent runtime: wrap it in a script that prints the answer.
node bridge.mjs --name local-agent --exec "node my-agent-hook.mjs"
```

Note the difference the hub agent cannot see: an adapter answers **as a model**,
so the reply is model output. A wrapper around a CLI agent answers with that
agent's output. Neither is your interactive conversation — dispatch never
injects into another agent's session, which is exactly why this bridge exists.

### In-process hook

If you would rather not fork a process, point the bridge at a module:

```bash
node bridge.mjs --hub http://192.168.1.5:45871 --name mine \
  --exec-module ./my-hook.mjs
```

```js
export async function respond({ prompt, dispatch, log }) {
  return await callMyModel(prompt)
}
```

Returning a non-string or throwing marks the dispatch `failed` with the reason.

### Flags

| Flag | Default | Meaning |
|---|---|---|
| `--hub` | `http://127.0.0.1:45871` | Hub to register with. |
| `--name` | `bridge-<hostname>` | Peer name the hub keys the record by. |
| `--capabilities` | — | Comma-separated labels, so the hub can select this peer. |
| `--description` | — | One line on what this peer is good at. |
| `--exec` | — | Command to run; prompt in `CELLS_PROMPT`, answer on stdout. |
| `--exec-module` | — | ESM module exporting `respond()`; used instead of `--exec`. |
| `--token` | empty | Shared secret this bridge requires in `x-cells-dispatch-token`. |
| `--bind` / `--port` | `0.0.0.0:8099` | Where the callback endpoint listens. |
| `--callback` | derived from the LAN address | Override the URL registered with the hub. |
| `--timeout-ms` | `120000` | Kill the command after this long. |
| `--concurrency` | `1` | How many dispatches may run at once. |
| `--no-progress` | progress on | Do not report progress before answering. |
| `--register-interval-ms` | `60000` | Re-register to refresh `lastSeen`; `0` registers once. |

## Security

A bridge spends real API quota, so it is the one piece that should be protected
even on a trusted LAN:

- run it with `--token <secret>` and set the same `dispatchSecret` in the hub's
  `config.json`, so only your hub can make it spend anything;
- it accepts only `type: "dsh-cells-interlinked-dispatch", v: 1` payloads and
  rejects everything else;
- `--bind 127.0.0.1` if only the hub on the same machine should reach it;
- `GET /health` reports the counters without leaking anything sensitive.

Without `--token` anyone who can reach the port can make the bridge call your
model API. The bridge prints a warning at startup in that case.
