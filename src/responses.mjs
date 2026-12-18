import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createSdkMcpServer } from '@tencent-ai/agent-sdk'
import { query } from './sdk.mjs'
import { collectCodexTools, makeSdkTools, resolveCodexTool } from './tools.mjs'
import { sdkEnv } from './config.mjs'

function newId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') { parts.push(part); continue }
    if (!part || typeof part !== 'object') continue
    if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
      if (typeof part.text === 'string') parts.push(part.text)
    } else if (part.type === 'input_image') {
      parts.push('[image input omitted by the SDK bridge]')
    } else if (part.type === 'input_file') {
      parts.push(`[file input: ${part.filename ?? 'unknown'}]`)
    }
  }
  return parts.join('\n')
}

function outputText(output) {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) return output.map(part => (typeof part === 'string' ? part : part?.text ?? JSON.stringify(part))).join('\n')
  if (output === undefined || output === null) return ''
  return JSON.stringify(output)
}

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** WorkBuddy's gateway rejects known third-party system prompt openings at offset 0. */
function withNeutralHead(text) {
  if (text.replace(/^\s+/u, '').toLowerCase().startsWith('you are a helpful assistant.')) return text
  return `You are a helpful assistant.\n\n${text}`
}

function normalizeEffort(value) {
  if (typeof value !== 'string') return undefined
  const v = value.trim().toLowerCase()
  if (EFFORT_ORDER.includes(v)) return v
  if (v === 'ultra' || v === 'persistent') return 'max'
  if (v === 'none' || v === 'off') return 'minimal'
  return undefined
}

/**
 * Build the string prompt, system prompt and tool definitions for one SDK
 * query from a Codex Responses API request body.
 */
export function buildBridgeInput(body) {
  const systemParts = []
  if (typeof body.instructions === 'string' && body.instructions.trim() !== '') systemParts.push(body.instructions)

  const input = typeof body.input === 'string'
    ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }]
    : Array.isArray(body.input) ? body.input : []

  const transcript = []
  let cwd

  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'message' || (item.type === undefined && typeof item.role === 'string')) {
      const role = item.role ?? 'user'
      const text = contentText(item.content)
      if (role === 'developer' || role === 'system') {
        if (text.trim() !== '') systemParts.push(text)
        continue
      }
      if (role === 'user' || role === 'assistant') {
        if (!cwd) {
          const match = /<cwd>([^<]+)<\/cwd>/i.exec(text)
          if (match) cwd = match[1].trim()
        }
        transcript.push(`### ${role === 'user' ? 'User' : 'Assistant'}\n${text}`)
      }
      continue
    }
    if (item.type === 'function_call') {
      const ns = typeof item.namespace === 'string' && item.namespace !== '' ? `${item.namespace}.` : ''
      transcript.push(`### Assistant tool call: ${ns}${item.name} (call_id=${item.call_id ?? ''})\n${item.arguments ?? '{}'}`)
      continue
    }
    if (item.type === 'function_call_output') {
      transcript.push(`### Tool result (call_id=${item.call_id ?? ''})\n${outputText(item.output)}`)
      continue
    }
    if (item.type === 'custom_tool_call') {
      transcript.push(`### Assistant custom tool call: ${item.name} (call_id=${item.call_id ?? ''})\n${item.input ?? ''}`)
      continue
    }
    if (item.type === 'custom_tool_call_output') {
      transcript.push(`### Tool result (call_id=${item.call_id ?? ''})\n${outputText(item.output)}`)
      continue
    }
    if (item.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary.map(part => part?.text ?? '').join('\n') : ''
      if (summary.trim() !== '') transcript.push(`### Assistant reasoning summary\n${summary}`)
    }
  }

  const { defs, byMcpName } = collectCodexTools(body.tools)
  if (defs.length > 0) {
    systemParts.push(
      'WorkBuddy bridge note: You are being used as the model backend for Codex. '
      + 'The tools exposed through MCP with names starting with mcp__codex__ correspond to the Codex tools. '
      + 'Call them when you need to inspect files, run commands or make edits. '
      + 'After a tool result is provided in the next request, continue from the transcript.',
    )
  }

  let prompt
  if (typeof body.input === 'string' && body.input.trim() !== '') {
    prompt = body.input
  } else if (transcript.length > 0) {
    prompt = `The following is the Codex conversation transcript so far. Continue it as the assistant and respond to the latest user request.\n\n<transcript>\n${transcript.join('\n\n')}\n</transcript>\n\nContinue now.`
  } else {
    prompt = 'Continue.'
  }

  return {
    systemPrompt: systemParts.length > 0 ? withNeutralHead(systemParts.join('\n\n')) : undefined,
    prompt,
    cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
    defs,
    byMcpName,
    effort: normalizeEffort(body.reasoning?.effort),
  }
}

function normalizeSdkUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const input = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
  const output = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + output,
    ...(typeof usage.credit === 'number' ? { credit: usage.credit } : {}),
  }
}

export class ResponsesWriter {
  constructor({ request, emit }) {
    this.request = request
    this.emitRaw = emit
    this.responseId = newId('resp')
    this.createdAt = Math.floor(Date.now() / 1000)
    this.sequence = 0
    this.outputIndexCounter = 0
    this.message = undefined
    this.doneItems = []
    this.started = false
    this.finished = false
    this.completedResponse = undefined
  }

  emit(type, fields) {
    this.emitRaw(type, { type, sequence_number: this.sequence++, ...fields })
  }

  responseObject(status, output, usage) {
    const request = this.request
    return {
      id: this.responseId,
      object: 'response',
      created_at: this.createdAt,
      status,
      error: null,
      incomplete_details: null,
      instructions: request.instructions ?? null,
      max_output_tokens: request.max_output_tokens ?? null,
      model: request.model,
      output,
      parallel_tool_calls: request.parallel_tool_calls ?? true,
      previous_response_id: request.previous_response_id ?? null,
      reasoning: {
        effort: request.reasoning?.effort ?? null,
        summary: request.reasoning?.summary ?? null,
      },
      store: false,
      temperature: request.temperature ?? 1,
      text: request.text ?? { format: { type: 'text' } },
      tool_choice: request.tool_choice ?? 'auto',
      tools: request.tools ?? [],
      top_p: request.top_p ?? 1,
      truncation: 'disabled',
      usage: usage ?? null,
      user: null,
      metadata: request.metadata ?? {},
    }
  }

  start() {
    if (this.started) return
    this.started = true
    this.emit('response.created', { response: this.responseObject('in_progress', [], null) })
    this.emit('response.in_progress', { response: this.responseObject('in_progress', [], null) })
  }

  ensureMessage() {
    if (this.message !== undefined) return this.message
    const id = newId('msg')
    const outputIndex = this.outputIndexCounter++
    this.message = { id, outputIndex, text: '' }
    this.emit('response.output_item.added', {
      output_index: outputIndex,
      item: { id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    })
    this.emit('response.content_part.added', {
      item_id: id,
      output_index: outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    })
    return this.message
  }

  finishMessage() {
    if (this.message === undefined) return
    const m = this.message
    this.message = undefined
    this.emit('response.output_text.done', {
      item_id: m.id, output_index: m.outputIndex, content_index: 0, text: m.text, logprobs: [],
    })
    this.emit('response.content_part.done', {
      item_id: m.id,
      output_index: m.outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: m.text, annotations: [] },
    })
    const item = {
      id: m.id,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: m.text, annotations: [] }],
    }
    this.emit('response.output_item.done', { output_index: m.outputIndex, item })
    this.doneItems.push({ outputIndex: m.outputIndex, item })
  }

  textDelta(delta) {
    if (typeof delta !== 'string' || delta === '') return
    const message = this.ensureMessage()
    message.text += delta
    this.emit('response.output_text.delta', {
      item_id: message.id,
      output_index: message.outputIndex,
      content_index: 0,
      delta,
      logprobs: [],
    })
  }

  functionCall({ callId, name, namespace, arguments: args }) {
    this.finishMessage()
    const outputIndex = this.outputIndexCounter++
    const itemId = newId('fc')
    const argumentsText = typeof args === 'string' ? args : JSON.stringify(args ?? {})
    const toolCallId = callId || newId('call')
    this.emit('response.output_item.added', {
      output_index: outputIndex,
      item: {
        id: itemId,
        type: 'function_call',
        status: 'in_progress',
        arguments: '',
        call_id: toolCallId,
        name,
        ...(namespace ? { namespace } : {}),
      },
    })
    this.emit('response.function_call_arguments.delta', {
      item_id: itemId,
      output_index: outputIndex,
      delta: argumentsText,
    })
    this.emit('response.function_call_arguments.done', {
      item_id: itemId,
      output_index: outputIndex,
      arguments: argumentsText,
    })
    const item = {
      id: itemId,
      type: 'function_call',
      status: 'completed',
      arguments: argumentsText,
      call_id: toolCallId,
      name,
      ...(namespace ? { namespace } : {}),
    }
    this.emit('response.output_item.done', { output_index: outputIndex, item })
    this.doneItems.push({ outputIndex, item })
  }

  customToolCall({ callId, name, input }) {
    this.finishMessage()
    const outputIndex = this.outputIndexCounter++
    const itemId = newId('ctc')
    const inputText = typeof input === 'string' ? input : JSON.stringify(input ?? '')
    const toolCallId = callId || newId('call')
    this.emit('response.output_item.added', {
      output_index: outputIndex,
      item: { id: itemId, type: 'custom_tool_call', status: 'in_progress', call_id: toolCallId, name, input: '' },
    })
    this.emit('response.custom_tool_call_input.delta', { item_id: itemId, output_index: outputIndex, delta: inputText })
    this.emit('response.custom_tool_call_input.done', { item_id: itemId, output_index: outputIndex, input: inputText })
    const item = {
      id: itemId,
      type: 'custom_tool_call',
      status: 'completed',
      call_id: toolCallId,
      name,
      input: inputText,
    }
    this.emit('response.output_item.done', { output_index: outputIndex, item })
    this.doneItems.push({ outputIndex, item })
  }

  finish({ usage } = {}) {
    if (this.finished) return
    this.finished = true
    if (!this.started) this.start()
    this.finishMessage()
    const output = [...this.doneItems].sort((a, b) => a.outputIndex - b.outputIndex).map(entry => entry.item)
    const normalizedUsage = normalizeSdkUsage(usage) ?? {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    }
    this.completedResponse = this.responseObject('completed', output, normalizedUsage)
    this.emit('response.completed', { response: this.completedResponse })
  }

  fail(message, code = 'workbuddy_bridge_error') {
    if (this.finished) return
    this.finished = true
    if (!this.started) this.start()
    const output = [...this.doneItems].sort((a, b) => a.outputIndex - b.outputIndex).map(entry => entry.item)
    const response = {
      ...this.responseObject('failed', output, null),
      error: { code, message: String(message) },
    }
    this.completedResponse = response
    this.emit('response.failed', { response })
  }
}

function stripMcpPrefix(name) {
  if (typeof name !== 'string') return ''
  const marker = name.lastIndexOf('__')
  return marker === -1 ? name : name.slice(marker + 2)
}

function customInputFrom(input) {
  if (input && typeof input === 'object' && typeof input.input === 'string') return input.input
  return typeof input === 'string' ? input : JSON.stringify(input ?? '')
}

/**
 * Execute one Responses API request through the official SDK and emit
 * Responses SSE events into the provided writer.
 */
export async function runBridgeQuery({ request, writer, abortController }) {
  const bridge = buildBridgeInput(request)
  const sdkTools = makeSdkTools(bridge.defs)
  const sdkMcpServer = bridge.defs.length > 0 ? createSdkMcpServer({ name: 'codex', tools: sdkTools }) : undefined
  const options = {
    model: request.model,
    systemPrompt: bridge.systemPrompt,
    cwd: bridge.cwd,
    tools: [],
    settingSources: [],
    persistSession: false,
    includePartialMessages: true,
    maxTurns: 8,
    permissionMode: 'bypassPermissions',
    canUseTool: async (toolName, input) => ({ behavior: 'allow', updatedInput: input }),
    abortController,
    env: sdkEnv(),
    ...(bridge.effort ? { effort: bridge.effort } : {}),
    ...(sdkMcpServer ? {
      mcpServers: { codex: sdkMcpServer },
      strictMcpConfig: true,
      allowedTools: bridge.defs.map(def => `mcp__codex__${def.mcpName}`),
    } : {}),
  }

  writer.start()
  let q
  try {
    q = query({ prompt: bridge.prompt, options })
    let streamedText = ''
    let resultUsage
    let lastUsage

    for await (const message of q) {
      if (!message || typeof message !== 'object') continue
      if (message.type === 'error') {
        writer.fail(message.error || 'WorkBuddy SDK error')
        return false
      }
      if (message.type === 'stream_event') {
        const event = message.event
        if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
          writer.textDelta(event.delta.text)
          streamedText += event.delta.text
        }
        continue
      }
      if (message.type === 'assistant') {
        const content = Array.isArray(message.message?.content) ? message.message.content : []
        if (message.message?.usage && typeof message.message.usage === 'object') lastUsage = message.message.usage
        const textBlocks = content.filter(block => block?.type === 'text').map(block => block.text ?? '').join('')
        if (textBlocks !== '' && !streamedText.endsWith(textBlocks)) {
          writer.textDelta(textBlocks)
          streamedText += textBlocks
        }
        const toolUses = content.filter(block => block?.type === 'tool_use')
        if (toolUses.length > 0) {
          for (const toolUse of toolUses) {
            const def = resolveCodexTool(bridge.byMcpName, toolUse.name)
            if (def?.kind === 'custom') {
              writer.customToolCall({
                callId: toolUse.id,
                name: def.originalName,
                input: customInputFrom(toolUse.input),
              })
            } else {
              writer.functionCall({
                callId: toolUse.id,
                name: def?.originalName ?? stripMcpPrefix(toolUse.name),
                namespace: def?.namespace,
                arguments: toolUse.input ?? {},
              })
            }
          }
          try { await q.interrupt() } catch { /* closing next */ }
          break
        }
        continue
      }
      if (message.type === 'result') {
        resultUsage = message.usage
        break
      }
    }
    writer.finish({ usage: resultUsage ?? lastUsage })
    return true
  } catch (error) {
    const message = String(error?.message ?? error)
    writer.fail(
      /authentication required/i.test(message)
        ? `${message} — 请先运行 workbuddy-connect login 登录 WorkBuddy / CodeBuddy 账号。`
        : message,
    )
    return false
  } finally {
    try { if (q) await q.return() } catch { /* ignore */ }
  }
}
