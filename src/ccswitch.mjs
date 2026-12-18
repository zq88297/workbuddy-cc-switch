import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_PORT, DEFAULT_TOKEN } from './config.mjs'

export function buildCodexDeepLink(options = {}) {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? DEFAULT_PORT
  const token = options.token ?? DEFAULT_TOKEN
  const model = options.model ?? 'deepseek-v4.1-flash'
  const name = options.name ?? 'WorkBuddy'
  const params = new URLSearchParams({
    resource: 'provider',
    app: 'codex',
    name,
    endpoint: `http://${host}:${port}/v1`,
    apiKey: token,
    apiFormat: 'openai_responses',
    model,
    homepage: 'https://www.workbuddy.cn',
    notes: 'WorkBuddy 官方 SDK 本地适配服务，使用当前登录账号积分',
  })
  return `ccswitch://v1/import?${params.toString()}`
}

export function toCcSwitchModelCatalog(models) {
  return {
    models: models.map(model => ({
      model: model.id,
      displayName: model.name,
      contextWindow: model.contextWindow,
      inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
      ...(model.reasoningLevels.length > 0 ? { reasoningLevels: model.reasoningLevels } : {}),
    })),
  }
}

export function openDeepLink(link) {
  let child
  try {
    if (process.platform === 'win32') {
      // CC Switch's single-instance handler accepts a ccswitch:// URL as a
      // command-line argument on Windows, which works even without a protocol
      // registration. Prefer that direct route.
      const candidates = [
        process.env.CCSWITCH_EXE,
        ...['C', 'D', 'E', 'F', 'G'].map(drive => `${drive}:\\Program Files\\CC-Switch\\cc-switch.exe`),
      ].filter(Boolean)
      const exe = candidates.find(candidate => existsSync(candidate))
      if (exe) child = spawn(exe, [link], { detached: true, stdio: 'ignore', windowsHide: true })
      else {
        const script = `Start-Process -FilePath '${link.replaceAll("'", "''")}'`
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { detached: true, stdio: 'ignore', windowsHide: true })
      }
    } else if (process.platform === 'darwin') {
      child = spawn('open', [link], { detached: true, stdio: 'ignore' })
    } else {
      child = spawn('xdg-open', [link], { detached: true, stdio: 'ignore' })
    }
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}
