/**
 * A minimal but complete MCP server over the Streamable HTTP transport: the
 * JSON-RPC method set a tools client actually uses (initialize, ping,
 * tools/list, tools/call) plus empty resource and prompt lists. Every tool maps
 * onto the shared collaboration operations, so MCP peers and plain HTTP peers
 * see one hub.
 */

import { clampText } from './util.js'

/** Protocol revisions this server speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

/** Server identity reported to clients. */
export const SERVER_INFO = { name: 'dsh-cells-interlinked', version: '1.0.0' }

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
export function createMcp({ collab }) {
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
      name: 'cells_peer_register',
      description: 'Register this peer and an optional callback URL, so the hub agent can dispatch work back to it. A peer may answer a dispatch synchronously or later, with an HTTP POST to the hub.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Stable display name for this peer.' },
          callbackUrl: { type: 'string', description: 'Absolute http(s) URL that accepts a POSTed dispatch from the hub.' },
          capabilities: { type: 'array', items: { type: 'string' }, description: 'Short capability labels the hub may plan against.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      async run(args, context) {
        return collab.peerRegister({
          name: args?.name,
          callbackUrl: args?.callbackUrl,
          capabilities: args?.capabilities,
          remoteAddress: context?.remoteAddress,
        })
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
          instructions: 'This is a LAN collaboration hub for other agents. Use cells_task_submit to ask the hub agent to do work, cells_task_result to read the answer, cells_board_read and cells_board_post to share notes, and cells_peer_register to let the hub dispatch work back to you.',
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
