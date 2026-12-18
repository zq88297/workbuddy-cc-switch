/**
 * Low-overhead WorkBuddy direct channel.
 *
 * Inference goes straight to copilot.tencent.com/v2/chat/completions instead of
 * spawning the official agent CLI for every request. Login and model discovery
 * remain on the official SDK.
 *
 * The protocol details are adapted from abbcreat-cyber/workbuddy-direct (MIT)
 * plus this project's gateway neutral-head / namespace-tool fixes.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sdkConfigDir } from './config.mjs'
import { collectCodexTools, resolveCodexTool } from './tools.mjs'

const DIRECT_UPSTREAM = process.env.WB_UPSTREAM || 'https://copilot.tencent.com/v2/chat/completions'
const MIN_INTERVAL_MS = Number(process.env.WB_MIN_INTERVAL_MS ?? 1200)
const MAX_RETRIES = Number(process.env.WB_MAX_RETRIES ?? 3)
const TIMEOUT_MS = Number(process.env.WB_TIMEOUT_MS ?? 120000)
const DEFAULT_HEAD = 'You are a helpful assistant.'

let lastStartAt = 0
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function readApiKey() {
  if (process.env.CODEBUDDY_API_KEY?.trim()) return process.env.CODEBUDDY_API_KEY.trim()
  const candidates = [process.env.WB_KEY_FILE, join(sdkConfigDir(), 'wb-api-key.txt')].filter(Boolean)
  for (const file of candidates) {
    try {
      const raw = readFileSync(file, 'utf8').trim()
      const match = /CODEBUDDY_API_KEY\s*=\s*(.+)/.exec(raw)
      const value = (match ? match[1] : raw).trim().replace(/^["']|["']$/g, '')
      if (value) return value
    } catch { /* try next */ }
  }
  return ''
}

export function getDirectAuth() {
  const apiKey = readApiKey()
  if (apiKey) return { token: apiKey, uid: undefined, product: 'SaaS', source: 'api-key' }

  const candidates = [
    process.env.WORKBUDDY_DIRECT_AUTH_FILE,
    process.env.WB_AUTH_FILE,
    join(sdkConfigDir(), 'auth', 'coding-copilot.info'),
    join(homedir(), '.workbuddy', 'auth', 'workbuddy-desktop.info'),
  ].filter(Boolean)
  for (const file of candidates) {
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      const token = doc?.auth?.accessToken
      if (typeof token !== 'string' || token === '') continue
      return {
        token,
        uid: doc.account?.uid ? String(doc.account.uid) : undefined,
        product: doc.account?.type ? String(doc.account.type) : 'personal',
        source: `desktop-auth (${file})`,
      }
    } catch { /* try next */ }
  }
  throw new Error('未找到 WorkBuddy 直连凭据。请先运行 workbuddy-connect login 完成登录。')
}

function normalizeRoles(messages) {
  return messages.map(message => {
    if (message && typeof message === 'object' && typeof message.role === 'string' && message.role.toLowerCase() === 'developer') {
      return { ...message, role: 'system' }
    }
    return message
  })
}

function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') { parts.push(part); continue }
    if (!part || typeof part !== 'object') continue
    if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') parts.push(part.text || '')
  }
  return parts.join('')
}

function appendAssistantContent(target, content) {
  if (content === undefined || content === null || content === '') return
  if (target.content === undefined || target.content === null || target.content === '') {
    target.content = content
    return
  }
  if (typeof target.content === 'string' && typeof content === 'string') {
    target.content = `${target.content}\n\n${content}`
    return
  }
  if (Array.isArray(target.content) && Array.isArray(content)) {
    target.content = [...target.content, ...content]
    return
  }
  target.content = `${messageText(target.content)}\n\n${messageText(content)}`
}

function hasMessageContent(content) {
  if (typeof content === 'string') return content !== ''
  if (Array.isArray(content)) return content.length > 0
  return content !== undefined && content !== null
}

function sanitizeToolMessages(messages) {
  const clean = []
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    if (!message || typeof message !== 'object') continue
    if (message.role === 'tool') continue
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) {
      clean.push(message)
      continue
    }

    const outputs = new Map()
    let next = i + 1
    while (next < messages.length && messages[next]?.role === 'tool') {
      const output = messages[next]
      const id = output.tool_call_id
      if (typeof id === 'string' && id !== '' && !outputs.has(id)) outputs.set(id, output)
      next += 1
    }

    const calls = []
    const matchedOutputs = []
    const seen = new Set()
    for (const call of message.tool_calls) {
      const id = call?.id
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      const output = outputs.get(id)
      if (!output) continue
      seen.add(id)
      calls.push(call)
      matchedOutputs.push(output)
    }

    if (calls.length > 0) {
      clean.push({
        ...message,
        content: hasMessageContent(message.content) ? message.content : null,
        tool_calls: calls,
      })
      clean.push(...matchedOutputs)
    } else if (hasMessageContent(message.content)) {
      const { tool_calls: _dropped, ...rest } = message
      clean.push(rest)
    }
    i = next - 1
  }
  return clean
}

function responsesToMessages(body) {
  const messages = []
  if (typeof body.instructions === 'string' && body.instructions.trim() !== '') {
    messages.push({ role: 'system', content: body.instructions })
  }

  let input = body.input
  if (typeof input === 'string') input = [{ type: 'message', role: 'user', content: input }]
  if (!Array.isArray(input)) input = []

  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const type = item.type || (item.role ? 'message' : undefined)
    if (type === 'message' || item.role) {
      const role = item.role || 'user'
      const content = item.content
      let normalizedContent
      if (typeof content === 'string') {
        normalizedContent = content
      } else if (Array.isArray(content)) {
        const parts = []
        for (const part of content) {
          if (!part || typeof part !== 'object') continue
          if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
            parts.push({ type: 'text', text: part.text || '' })
          } else if (part.type === 'input_image' || part.type === 'image_url') {
            const url = part.image_url || part.url || part.image
            const value = typeof url === 'string' ? url : url?.url
            if (value) parts.push({ type: 'image_url', image_url: { url: value } })
          }
        }
        const hasImage = parts.some(part => part.type === 'image_url')
        normalizedContent = hasImage ? parts : parts.map(part => part.text || '').join('')
      } else {
        normalizedContent = ''
      }
      const last = messages[messages.length - 1]
      if (role === 'assistant' && last?.role === 'assistant' && Array.isArray(last.tool_calls)) {
        appendAssistantContent(last, normalizedContent)
      } else {
        messages.push({ role, content: normalizedContent })
      }
      continue
    }
    if (type === 'function_call' || type === 'custom_tool_call') {
      const args = type === 'custom_tool_call'
        ? JSON.stringify({ input: item.input ?? '' })
        : (typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}))
      const originalName = typeof item.name === 'string' ? item.name : ''
      const namespace = typeof item.namespace === 'string' && item.namespace !== '' ? item.namespace : ''
      const functionName = type === 'function_call' && namespace && !originalName.startsWith(`${namespace}__`)
        ? `${namespace}__${originalName}`
        : originalName
      const toolCall = {
        id: item.call_id || item.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function',
        function: { name: functionName, arguments: args },
      }
      const last = messages[messages.length - 1]
      if (last && last.role === 'assistant') {
        if (!Array.isArray(last.tool_calls)) last.tool_calls = []
        last.tool_calls.push(toolCall)
      } else messages.push({ role: 'assistant', content: null, tool_calls: [toolCall] })
      continue
    }
    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id || item.id || '',
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
      })
      continue
    }
    // reasoning items (opaque encrypted summaries) are not forwarded.
  }
  return sanitizeToolMessages(messages)
}

/**
 * Build the upstream chat-completions body from a Codex Responses request.
 * Also returns the MCP-name → original-tool map used for the reply.
 */
export function buildDirectChatBody(body) {
  const messages = normalizeRoles(responsesToMessages(body))
  for (const message of messages) {
    if (message.role === 'system' && typeof message.content === 'string') {
      if (!message.content.replace(/^\s+/u, '').toLowerCase().startsWith('you are a helpful assistant.')) {
        message.content = `${DEFAULT_HEAD}\n\n${message.content}`
      }
      break
    }
  }
  if (messages.length === 0) throw new Error('input/instructions 为空，无法构造请求')

  const { defs, byMcpName } = collectCodexTools(body.tools)
  const out = { model: body.model, messages, stream: true }
  if (defs.length > 0) {
    out.tools = defs.map(def => ({
      type: 'function',
      function: {
        name: def.mcpName,
        description: def.description || '',
        parameters: def.parameters || { type: 'object', properties: {} },
      },
    }))
  }
  if (typeof body.tool_choice === 'string') out.tool_choice = body.tool_choice
  else if (body.tool_choice && typeof body.tool_choice === 'object') out.tool_choice = 'auto'
  if (typeof body.parallel_tool_calls === 'boolean') out.parallel_tool_calls = body.parallel_tool_calls
  for (const key of ['temperature', 'top_p']) {
    if (typeof body[key] === 'number') out[key] = body[key]
  }
  if (typeof body.max_output_tokens === 'number') out.max_tokens = body.max_output_tokens
  const effort = body.reasoning && typeof body.reasoning.effort === 'string' ? body.reasoning.effort : undefined
  if (effort) out.reasoning_effort = effort
  return { body: out, byMcpName }
}

function toResponsesUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  return {
    input_tokens: usage.prompt_tokens || 0,
    input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0 },
    output_tokens: usage.completion_tokens || 0,
    output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens || 0 },
    total_tokens: usage.total_tokens || 0,
    ...(typeof usage.credit === 'number' ? { credit: usage.credit } : {}),
  }
}

function directHeaders(auth) {
  const headers = {
    'Authorization': `Bearer ${auth.token}`,
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream',
    'X-Request-ID': Math.random().toString(16).slice(2).padEnd(16, '0').slice(0, 16),
    'X-Trace-ID': Math.random().toString(16).slice(2).padEnd(16, '0').slice(0, 16),
  }
  if (auth.product) headers['X-Product'] = auth.product
  if (auth.uid) headers['X-User-Id'] = auth.uid
  if (process.env.WB_USER_AGENT) headers['User-Agent'] = process.env.WB_USER_AGENT
  return headers
}

async function throttle() {
  if (!(MIN_INTERVAL_MS > 0)) return
  const wait = lastStartAt + MIN_INTERVAL_MS + Math.floor(Math.random() * 301) - Date.now()
  if (wait > 0) await sleep(wait)
  lastStartAt = Date.now()
}

async function* readDirectSse(stream) {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') return
      if (payload === '') continue
      let json
      try { json = JSON.parse(payload) } catch { continue }
      if (json.usage) yield { usage: json.usage }
      const choice = (json.choices || [])[0]
      if (!choice) continue
      if (choice.finish_reason) yield { finish_reason: choice.finish_reason }
      const delta = choice.delta
      if (!delta) continue
      if (delta.content) yield { content: delta.content }
      if (delta.reasoning_content) yield { reasoning_content: delta.reasoning_content }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) yield { tool_calls: delta.tool_calls }
    }
  }
  buffer += decoder.decode()
  if (buffer.trim().startsWith('data:')) {
    const payload = buffer.trim().slice(5).trim()
    if (payload !== '' && payload !== '[DONE]') {
      try {
        const json = JSON.parse(payload)
        if (json.usage) yield { usage: json.usage }
      } catch { /* ignore trailing fragment */ }
    }
  }
}

function mergeToolCall(acc, tc) {
  const index = tc.index ?? 0
  if (!acc[index]) acc[index] = { id: '', type: 'function', function: { name: '', arguments: '' } }
  if (tc.id) acc[index].id = tc.id
  if (tc.function?.name) acc[index].function.name += tc.function.name
  if (tc.function?.arguments) acc[index].function.arguments += tc.function.arguments
}

/**
 * Run one Responses API request through the direct WorkBuddy channel and feed
 * the responses SSE writer.
 */
export async function runDirectResponses({ request, writer, abortController }) {
  writer.start()
  let auth
  let prepared
  try {
    auth = getDirectAuth()
    prepared = buildDirectChatBody(request)
  } catch (error) {
    writer.fail(error?.message ?? String(error), 'invalid_request_error')
    return false
  }

  let response
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    await throttle()
    const timeoutSignal = AbortSignal.timeout(TIMEOUT_MS)
    const signal = abortController?.signal
      ? AbortSignal.any([abortController.signal, timeoutSignal])
      : timeoutSignal
    try {
      response = await fetch(DIRECT_UPSTREAM, {
        method: 'POST',
        headers: directHeaders(auth),
        body: JSON.stringify(prepared.body),
        signal,
      })
    } catch (error) {
      if (abortController?.signal?.aborted) return false
      if (attempt >= MAX_RETRIES) {
        writer.fail(`WorkBuddy 直连请求失败: ${error?.message ?? error}`)
        return false
      }
      await sleep(Math.min(30000, 1000 * 2 ** attempt))
      continue
    }
    if (response.ok) break
    const text = (await response.text()).slice(0, 2000)
    if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
      await sleep(Math.min(30000, 1000 * 2 ** attempt))
      continue
    }
    writer.fail(`WorkBuddy 上游 HTTP ${response.status}: ${text}`, 'workbuddy_upstream_error')
    return false
  }
  if (!response?.ok) {
    writer.fail('WorkBuddy 直连请求失败')
    return false
  }

  const toolAcc = []
  let usage
  let finishReason
  try {
    for await (const event of readDirectSse(response.body)) {
      if (event.usage) usage = event.usage
      if (event.finish_reason) finishReason = event.finish_reason
      if (event.content) writer.textDelta(event.content)
      if (event.tool_calls) {
        for (const toolCall of event.tool_calls) mergeToolCall(toolAcc, toolCall)
      }
    }
  } catch (error) {
    if (abortController?.signal?.aborted) return false
    writer.fail(`WorkBuddy 直连流中断: ${error?.message ?? error}`)
    return false
  }

  for (const toolCall of toolAcc.filter(Boolean)) {
    const name = toolCall.function?.name || ''
    const args = toolCall.function?.arguments || '{}'
    const def = resolveCodexTool(prepared.byMcpName, name)
    if (def?.kind === 'custom') {
      let input = args
      try {
        const parsed = JSON.parse(args)
        if (parsed && typeof parsed === 'object' && typeof parsed.input === 'string') input = parsed.input
      } catch { /* use raw args */ }
      writer.customToolCall({ callId: toolCall.id, name: def.originalName, input })
    } else {
      writer.functionCall({
        callId: toolCall.id,
        name: def?.originalName ?? name,
        namespace: def?.namespace,
        arguments: args,
      })
    }
  }
  writer.finish({ usage: toResponsesUsage(usage) })
  return true
}
