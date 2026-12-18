import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { query, unstable_v2_logout, unstable_v2_createSession } from '@tencent-ai/agent-sdk'
import { sdkConfigDir, sdkEnv } from './config.mjs'

export { query, unstable_v2_createSession }

const require = createRequire(import.meta.url)
const sdkEntry = require.resolve('@tencent-ai/agent-sdk')
const { createTransport } = require(join(dirname(sdkEntry), 'transport', 'index.js'))

function parseCredits(credits) {
  if (typeof credits !== 'string') return undefined
  const match = /x\s*([0-9]*\.?[0-9]+)/i.exec(credits)
  if (!match) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) ? value : undefined
}

export function normalizeModel(model) {
  const reasoning = model.reasoning && typeof model.reasoning === 'object' ? model.reasoning : undefined
  const reasoningLevels = []
  if (Array.isArray(reasoning?.supportedEfforts)) reasoningLevels.push(...reasoning.supportedEfforts)
  else if (typeof reasoning?.effort === 'string') reasoningLevels.push(reasoning.effort)
  return {
    id: model.id,
    name: model.name || model.id,
    description: model.description || model.descriptionZh || model.descriptionEn || '',
    credits: model.credits || '',
    creditMultiplier: parseCredits(model.credits),
    reasoning,
    reasoningLevels: [...new Set(reasoningLevels)],
    contextWindow: model.maxInputTokens ?? model.contextWindow?.defaultLength ?? 200000,
    maxOutputTokens: model.maxOutputTokens ?? 8192,
    supportsToolCall: model.supportsToolCall !== false,
    supportsImages: model.supportsImages === true && model.disabledMultimodal !== true,
  }
}

let modelsCache

export async function getModels({ force = false } = {}) {
  if (!force && modelsCache && Date.now() - modelsCache.at < 5 * 60 * 1000) return modelsCache.models
  mkdirSync(join(sdkConfigDir(), 'auth'), { recursive: true })
  const session = unstable_v2_createSession({ model: 'default-model', env: sdkEnv() })
  try {
    const raw = await session.getAvailableModelsRaw()
    const models = raw.map(normalizeModel)
    modelsCache = { at: Date.now(), models }
    return models
  } finally {
    try { session.close() } catch { /* ignore */ }
  }
}

export async function getAccountInfo() {
  mkdirSync(join(sdkConfigDir(), 'auth'), { recursive: true })
  const q = query({ prompt: undefined, options: { settingSources: [], persistSession: false, env: sdkEnv() } })
  try {
    return await q.accountInfo()
  } finally {
    try { q.abortController?.abort?.() } catch { /* ignore */ }
    try { await Promise.resolve(q.transport?.close?.()) } catch { /* ignore */ }
  }
}

function openUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return
  let child
  try {
    if (process.platform === 'win32') {
      // `cmd.exe /c start` treats `&` in the query string as a command separator.
      // Use PowerShell's Start-Process so the whole URL arrives as one argument.
      const script = `Start-Process -FilePath '${url.replaceAll("'", "''")}'`
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { detached: true, stdio: 'ignore', windowsHide: true })
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' })
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    }
    child.on('error', () => {})
    child.unref()
  } catch { /* the URL is printed below regardless */ }
}

export async function login({ environment = 'internal', timeout = 1800000, openBrowser = true } = {}) {
  mkdirSync(join(sdkConfigDir(), 'auth'), { recursive: true })
  // The high-level unstable_v2_authenticate does not forward its `timeout` to
  // the transport, leaving the CLI's control-request timeout at 60 seconds.
  // Use the same protocol through createTransport and raise requestTimeoutMs.
  const transport = createTransport({
    env: sdkEnv(),
  })
  transport.start()
  try {
    const initResponse = await transport.sendControlRequest({ subtype: 'initialize', environment })
    if (initResponse.account?.userId && initResponse.account?.token) {
      return {
        userId: initResponse.account.userId,
        userName: initResponse.account.userName ?? '',
        userNickname: initResponse.account.userNickname ?? '',
        token: initResponse.account.token,
        enterpriseId: initResponse.account.enterpriseId,
        enterprise: initResponse.account.enterprise,
      }
    }
    return await new Promise((resolve, reject) => {
      let settled = false
      const timeoutId = setTimeout(() => {
        if (settled) return
        settled = true
        transport.close()
        const error = new Error('Authentication timed out')
        error.type = 'timeout'
        reject(error)
      }, timeout)
      const finish = () => {
        clearTimeout(timeoutId)
        transport.close()
      }
      transport.onControlRequest(request => {
        try {
          if (request.request.subtype === 'auth_url_callback') {
            const authState = request.request.authState
            const url = authState?.authUrl
            console.log(`\n请用浏览器打开下面的链接完成 WorkBuddy / CodeBuddy 登录:\n${url}\n`)
            if (openBrowser && url) openUrl(url)
            transport.sendControlResponse(request.request_id, { received: true })
          } else if (request.request.subtype === 'auth_result_callback') {
            const { success, userinfo, error } = request.request
            transport.sendControlResponse(request.request_id, { handled: true })
            if (settled) return
            settled = true
            finish()
            if (success && userinfo) resolve(userinfo)
            else {
              const authError = new Error(error?.message ?? 'Authentication failed')
              authError.type = error?.type ?? 'auth_failed'
              reject(authError)
            }
          }
        } catch (handlerError) {
          if (!settled) {
            settled = true
            finish()
            reject(handlerError)
          }
        }
      })
      transport.sendControlRequestNoWait({ subtype: 'authenticate', methodId: 'external', environment })
    })
  } catch (error) {
    transport.close()
    throw error
  }
}

export async function logout({ environment = 'internal' } = {}) {
  await unstable_v2_logout({ environment, env: sdkEnv() })
}
