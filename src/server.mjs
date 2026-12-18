import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { getModels } from './sdk.mjs'
import { ResponsesWriter } from './responses.mjs'
import { runDirectResponses } from './direct.mjs'
import { VERSION } from './config.mjs'

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  })
  res.end(text)
}

function sendOpenAIError(res, status, message, code = 'bridge_error') {
  sendJson(res, status, { error: { message, type: code, code, param: null } })
}

async function readJson(req, limitBytes = 32 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limitBytes) throw Object.assign(new Error('request body too large'), { statusCode: 413 })
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error('invalid JSON request body'), { statusCode: 400 })
  }
}

function writeSse(res, event, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
}

function modelToOpenAi(model) {
  return {
    id: model.id,
    object: 'model',
    created: 0,
    owned_by: 'workbuddy',
    name: model.name,
    display_name: model.name,
    context_window: model.contextWindow,
    max_output_tokens: model.maxOutputTokens,
    ...(model.creditMultiplier === undefined ? {} : { credit_multiplier: model.creditMultiplier }),
    ...(model.reasoningLevels.length > 0 ? { reasoning_levels: model.reasoningLevels } : {}),
    ...(model.supportsImages ? { supports_images: true } : {}),
  }
}

export function createServer(options = {}) {
  const logger = options.logger ?? (() => {})
  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      logger(`[error] ${req.method} ${req.url}: ${error?.stack ?? error}`)
      if (!res.headersSent) sendOpenAIError(res, error?.statusCode ?? 500, String(error?.message ?? error))
      else if (!res.writableEnded) res.end()
    })
  })

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/v1/health')) {
      sendJson(res, 200, { ok: true, service: 'workbuddy-cc-switch', version: VERSION })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      try {
        const models = await getModels()
        sendJson(res, 200, { object: 'list', data: models.map(modelToOpenAi) })
      } catch (error) {
        sendOpenAIError(res, 502, String(error?.message ?? error), 'models_error')
      }
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/responses') {
      await handleResponses(req, res)
      return
    }
    sendOpenAIError(res, 404, `Unknown route: ${req.method} ${url.pathname}`, 'not_found')
  }

  async function handleResponses(req, res) {
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      sendOpenAIError(res, error.statusCode ?? 400, String(error.message ?? error), 'invalid_request_error')
      return
    }
    if (!body || typeof body !== 'object' || typeof body.model !== 'string' || body.model === '') {
      sendOpenAIError(res, 400, 'Request body must be a JSON object with a model string', 'invalid_request_error')
      return
    }
    // CC Switch aggregation prefixes non-default providers' model ids with `ccs-`.
    if (body.model.startsWith('ccs-')) body.model = body.model.slice(4)

    const wantsStream = body.stream !== false
    logger(`POST /v1/responses model=${body.model} stream=${wantsStream}`)
    const abortController = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort()
    })

    if (!wantsStream) {
      const writer = new ResponsesWriter({ request: body, emit: () => {} })
      await runDirectResponses({ request: body, writer, abortController })
      const final = writer.completedResponse
      if (final && final.status === 'failed') {
        sendOpenAIError(res, 502, final.error?.message ?? 'WorkBuddy SDK error', final.error?.code ?? 'workbuddy_error')
      } else {
        sendJson(res, 200, final)
      }
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const writer = new ResponsesWriter({ request: body, emit: (event, payload) => writeSse(res, event, payload) })
    await runDirectResponses({ request: body, writer, abortController })
    if (!res.writableEnded) res.end()
  }

  return server
}
