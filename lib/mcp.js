/**
 * A minimal but complete MCP server over the Streamable HTTP transport: the
 * JSON-RPC method set a tools client actually uses (initialize, ping,
 * tools/list, tools/call) plus empty resource and prompt lists. Every tool maps
 * onto the shared collaboration operations, so MCP peers and plain HTTP peers
 * see one hub.
 */

import { clampText } from './util.js'
import { VERSION } from './version.js'

/** Protocol revisions this server speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

/** Server identity reported to clients. */
export const SERVER_INFO = { name: 'dsh-cells-interlinked', version: VERSION }

/** Marker for a notification, which must produce no response body. */
const NO_RESPONSE = Symbol('notification')

/** A JSON-RPC error carrying its protocol code. */
class RpcError extends Error {
  /**
   * @param {number} code - JSON-RPC code.
   * @param {string} message - human-readable message.
   */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * Compose the `from` attribution of a peer call.
 * @param {Record<string, unknown>} args - tool arguments.
 * @param {Record<string, unknown>} context - transport context.
 * @returns {object} attribution.
 */
function attribution(args, context) {
  return {
    name: clampText(args?.name, 80) || clampText(context?.peerName, 80) || 'mcp peer',
    address: clampText(context?.remoteAddress, 64) || null,
    remote: true,
  }
}

/**
 * Create the MCP endpoint behavior.
 * @param {{ collab: object }} options - wiring.
 * @returns {{ tools: object[], descriptor: () => object[], handle: (payload: unknown, context: object) => Promise<unknown> }} the endpoint.
 */
export function createMcp({ collab, config, describe }) {
  /**
   * The download URL for one file id, as the hub's API base plus the route.
   * @param {string} id - file identifier.
   * @returns {string} absolute URL.
   */
  function fileUrl(id) {
    let base = ''
    try {
      base = describe?.().endpoints?.api ?? ''
    } catch {
      base = ''
    }
    return `${base}/files/${id}`
  }

  const tools = [
    {
      name: 'cells_info',
      description: 'Describe this LAN collaboration hub: identity, endpoints, connected peers, task and board counters, and the tool names it serves.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run() {
        return collab.info()
      },
    },
    {
      name: 'cells_board_read',
      description: 'Read the shared board, oldest message first. Use `since` with the `lastSeq` of a previous page to read only new messages.',
      inputSchema: {
        type: 'object',
        properties: {
          since: { type: 'integer', description: 'Return messages with a sequence number greater than this. Omit for the oldest buffered messages.', minimum: 0 },
          limit: { type: 'integer', description: 'Maximum messages to return, 1-200. Defaults to 50.', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      async run(args) {
        return collab.boardRead({ since: args?.since, limit: args?.limit })
      },
    },
    {
      name: 'cells_board_post',
      description: 'Post one message to the shared board. Set `notify` when the hub agent should be woken to read it; otherwise the message waits for the agent\'s next check.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Message body.' },
          name: { type: 'string', description: 'Your display name for this post.' },
          replyTo: { type: 'integer', description: 'Sequence number of the message this one answers.', minimum: 0 },
          notify: { type: 'boolean', description: 'Wake the hub agent now instead of waiting for its next board read.' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      async run(args, context) {
        const outcome = collab.boardPost({
          from: attribution(args, context),
          text: args?.text,
          replyTo: args?.replyTo,
          notify: args?.notify === true,
        })
        return {
          message: outcome.message,
          agentNotified: outcome.announced.delivered === true,
          notice: outcome.announced.reason ?? null,
        }
      },
    },
    {
      name: 'cells_task_submit',
      description: 'Submit a task for the hub agent to work on and return its identifier. The task is queued and handed to the bound session; read the answer with cells_task_result.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'What the hub agent should do, stated as a complete request.' },
          name: { type: 'string', description: 'Your display name for this task.' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      async run(args, context) {
        return collab.taskSubmit({ from: attribution(args, context), prompt: args?.prompt })
      },
    },
    {
      name: 'cells_task_result',
      description: 'Read a task\'s state and answer. `waitSeconds` blocks until the task settles or the wait elapses, so one call can cover a short task end to end.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Identifier returned by cells_task_submit.' },
          waitSeconds: { type: 'integer', description: 'Seconds to wait for a terminal state, 0-30. Defaults to 0.', minimum: 0, maximum: 30 },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
      async run(args) {
        return collab.taskResult({ id: args?.taskId, waitSeconds: args?.waitSeconds })
      },
    },
    {
      name: 'cells_peers',
      description: 'List every agent registered with this hub: its declared capabilities and description, plus what the hub measured about it — dispatches taken, answered or failed, average answer latency, and how many are running right now.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'Maximum peers to return, 1-200. Defaults to 50.', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      async run(args) {
        const roster = collab.peers()
        const limit = Math.min(Math.max(Number(args?.limit) || 50, 1), 200)
        return { ...roster, peers: roster.peers.slice(0, limit) }
      },
    },
    {
      name: 'cells_peer_register',
      description: 'Register this peer and an optional callback URL, so the hub agent can dispatch work back to it. A peer may answer a dispatch synchronously or later, with an HTTP POST to the hub. Re-registering the same name updates the record, which is also how a peer refreshes its declared capabilities.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Stable display name for this peer.' },
          callbackUrl: { type: 'string', description: 'Absolute http(s) URL that accepts a POSTed dispatch from the hub.' },
          capabilities: { type: 'array', items: { type: 'string' }, description: 'Short capability labels the hub may plan against.' },
          description: { type: 'string', description: 'One or two sentences on what this peer is good at, so the hub agent can pick it for the right work.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      async run(args, context) {
        return collab.peerRegister({
          name: args?.name,
          callbackUrl: args?.callbackUrl,
          capabilities: args?.capabilities,
          description: args?.description,
          remoteAddress: context?.remoteAddress,
        })
      },
    },
    {
      name: 'cells_progress',
      description: 'Read the live progress board: every task with its current stage, percent and note, plus outbound dispatches a peer is still working on, and the file store size.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'Maximum tasks to return, 1-200. Defaults to 50.', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      async run(args) {
        return collab.progress({ limit: args?.limit })
      },
    },
    {
      name: 'cells_file_list',
      description: 'List files currently stored on the hub, newest last, with name, size, media type, and the task each belongs to.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'Maximum files to return, 1-200. Defaults to 50.', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      async run(args) {
        return collab.fileList({ limit: args?.limit })
      },
    },
    {
      name: 'cells_file_get',
      description: 'Describe one stored file and return the URL to download its bytes. Use this instead of an inline transfer for anything larger than the inline limit.',
      inputSchema: {
        type: 'object',
        properties: {
          fileId: { type: 'string', description: 'File identifier from cells_file_list, a task, or cells_results.' },
        },
        required: ['fileId'],
        additionalProperties: false,
      },
      async run(args) {
        const found = collab.fileGet({ id: args?.fileId })
        if (found.found !== true) return found
        return { ...found, url: fileUrl(found.file.id) }
      },
    },
    {
      name: 'cells_file_upload',
      description: 'Upload one small file inline as base64. Files up to maxInlineBytes are accepted here; anything larger must be POSTed as raw bytes to the hub files URL from cells_info.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Display name, including its extension.' },
          base64: { type: 'string', description: 'The file bytes, base64 encoded.' },
          mediaType: { type: 'string', description: 'Media type such as image/png. Defaults to application/octet-stream.' },
          note: { type: 'string', description: 'Short description of what the file is.' },
          taskId: { type: 'string', description: 'Attach the file to this task as a result.' },
        },
        required: ['name', 'base64'],
        additionalProperties: false,
      },
      async run(args, context) {
        const encoded = clampText(args?.base64, Math.ceil((config?.maxInlineBytes ?? 1048576) * 4 / 3) + 256)
        if (encoded.length === 0) throw new Error('base64 is required')
        const buffer = Buffer.from(encoded, 'base64')
        if (buffer.length > (config?.maxInlineBytes ?? 1048576)) {
          throw new Error(`inline upload exceeds maxInlineBytes (${config?.maxInlineBytes ?? 1048576}); POST the raw bytes to the files URL instead`)
        }
        const outcome = await collab.filePut({
          buffer,
          name: args?.name,
          mediaType: args?.mediaType,
          note: args?.note,
          taskId: args?.taskId,
          from: attribution(args, context),
        })
        return { ...outcome, url: fileUrl(outcome.file.id) }
      },
    },
  ]

  const byName = new Map(tools.map(tool => [tool.name, tool]))

  /** @returns {object[]} compact tool descriptors for the well-known document. */
  function descriptor() {
    return tools.map(tool => ({ name: tool.name, description: tool.description }))
  }

  /**
   * Wrap one tool result as MCP content.
   * @param {unknown} value - canonical value.
   * @returns {object} the tool result.
   */
  function content(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return { content: [{ type: 'text', text }], isError: false }
  }

  /**
   * Run one tool, reporting failures as tool results rather than protocol errors.
   * @param {Record<string, unknown>} params - `{ name, arguments }`.
   * @param {object} context - transport context.
   * @returns {Promise<object>} the tool result.
   */
  async function callTool(params, context) {
    const name = clampText(params?.name, 80)
    const tool = byName.get(name)
    if (tool === undefined) {
      return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
    }
    const args = params?.arguments !== null && typeof params?.arguments === 'object' ? params.arguments : {}
    try {
      return content(await tool.run(args, context))
    } catch (error) {
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true }
    }
  }

  /**
   * Dispatch one JSON-RPC method.
   * @param {string} method - method name.
   * @param {Record<string, unknown>} params - request parameters.
   * @param {object} context - transport context.
   * @returns {Promise<unknown>} the result, or the notification marker.
   */
  async function dispatch(method, params, context) {
    switch (method) {
      case 'initialize': {
        const requested = clampText(params?.protocolVersion, 40)
        return {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: 'This is a LAN collaboration hub for other agents. Use cells_peers to see who else is attached and what the hub measured about them, cells_task_submit to ask the hub agent to do work, cells_task_result to read the answer (including its progress and attached files), cells_board_read and cells_board_post to share notes, cells_progress to watch what is running, cells_file_list and cells_file_get to collect results as bytes, and cells_peer_register to let the hub dispatch work back to you.',
        }
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return NO_RESPONSE
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) }
      case 'tools/call':
        return callTool(params, context)
      case 'resources/list':
        return { resources: [] }
      case 'prompts/list':
        return { prompts: [] }
      default:
        throw new RpcError(-32601, `method not found: ${method}`)
    }
  }

  /**
   * Handle one JSON-RPC message.
   * @param {unknown} message - parsed body element.
   * @param {object} context - transport context.
   * @returns {Promise<object | null>} the response, or null for notifications.
   */
  async function handleOne(message, context) {
    const hasId = message !== null && typeof message === 'object' && Object.prototype.hasOwnProperty.call(message, 'id')
    const id = hasId ? message.id : null
    if (message === null || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return hasId ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'invalid JSON-RPC 2.0 request' } } : null
    }
    try {
      const result = await dispatch(message.method, message.params ?? {}, context)
      if (result === NO_RESPONSE) return null
      return hasId ? { jsonrpc: '2.0', id, result } : null
    } catch (error) {
      if (!hasId) return null
      return {
        jsonrpc: '2.0',
        id,
        error: { code: Number.isInteger(error?.code) ? error.code : -32603, message: error instanceof Error ? error.message : String(error) },
      }
    }
  }

  /**
   * Handle a parsed request body, including a JSON-RPC batch.
   * @param {unknown} payload - request body.
   * @param {object} [context] - transport context.
   * @returns {Promise<object | object[] | null>} the response body.
   */
  async function handle(payload, context = {}) {
    if (Array.isArray(payload)) {
      if (payload.length === 0) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'empty batch' } }
      const responses = []
      for (const item of payload) {
        const response = await handleOne(item, context)
        if (response !== null) responses.push(response)
      }
      return responses.length === 0 ? null : responses
    }
    return handleOne(payload, context)
  }

  return { tools, descriptor, handle }
}
