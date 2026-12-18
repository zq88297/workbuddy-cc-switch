import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createServer } from './server.mjs'
import { getModels, getAccountInfo, login, logout } from './sdk.mjs'
import { buildCodexDeepLink, toCcSwitchModelCatalog, openDeepLink } from './ccswitch.mjs'
import { VERSION, DEFAULT_HOST, DEFAULT_PORT, DEFAULT_TOKEN } from './config.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

const HELP = `workbuddy-connect ${VERSION}

用腾讯官方 CodeBuddy Agent SDK 登录 WorkBuddy 账号，并为 CC Switch 的 Codex
供应商提供本地 OpenAI Responses API。

用法:
  workbuddy-connect login [--environment internal] [--timeout 1800000] [--no-open]
      打开浏览器登录 WorkBuddy / CodeBuddy 账号（默认中国版 internal）
  workbuddy-connect logout
      退出当前 SDK 登录
  workbuddy-connect models [--json | --ccswitch-json] [--force]
      查看官方模型目录、积分倍率和推理档位
  workbuddy-connect serve [--port 18766] [--host 127.0.0.1]
      启动本地适配服务: /v1/models、/v1/responses、/health
  workbuddy-connect cc-switch-link [--model <id>] [--port 18766] [--name WorkBuddy] [--open]
      生成 CC Switch 的 Codex 供应商导入链接；--open 会尝试唤起 CC Switch 确认框
  workbuddy-connect doctor
      检查 SDK、模型目录和本地服务前置条件

环境变量:
  CODEBUDDY_CONFIG_DIR     覆盖 CodeBuddy CLI/SDK 的配置目录（默认 ~/.codebuddy）
  WORKBUDDY_CONNECT_PORT   覆盖默认服务端口
`

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[arg.slice(2)] = argv[i + 1]
        i += 1
      } else {
        flags[arg.slice(2)] = true
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

function sdkVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(HERE, '..', 'node_modules', '@tencent-ai', 'agent-sdk', 'package.json'), 'utf8'))
    return pkg.version
  } catch {
    return 'unknown'
  }
}

async function cmdLogin(flags) {
  const environment = typeof flags.environment === 'string' ? flags.environment : 'internal'
  const openBrowser = flags['no-open'] !== true
  const timeout = flags.timeout !== undefined ? Number(flags.timeout) : undefined
  console.log(`正在登录 WorkBuddy / CodeBuddy（环境: ${environment}）...`)
  const userinfo = await login({ environment, timeout, openBrowser })
  const name = userinfo?.userName || userinfo?.userNickname || userinfo?.userId || '未知账号'
  console.log(`登录成功: ${name}`)
}

async function cmdLogout(flags) {
  const environment = typeof flags.environment === 'string' ? flags.environment : 'internal'
  await logout({ environment })
  console.log(`已退出登录（环境: ${environment}）`)
}

async function cmdModels(flags) {
  const models = await getModels({ force: flags.force === true })
  if (flags.json === true) {
    console.log(JSON.stringify(models, null, 2))
    return
  }
  if (flags['ccswitch-json'] === true) {
    console.log(JSON.stringify(toCcSwitchModelCatalog(models), null, 2))
    return
  }
  console.log(`WorkBuddy 模型共 ${models.length} 个:`)
  console.log('id'.padEnd(26), '名称'.padEnd(24), '积分倍率'.padEnd(12), '上下文'.padEnd(10), '输出'.padEnd(9), '推理档位')
  for (const model of models) {
    const credits = model.creditMultiplier === undefined ? '-' : `x${model.creditMultiplier.toFixed(2)}`
    const levels = model.reasoningLevels.length > 0
      ? model.reasoningLevels.join(',')
      : (model.reasoning?.effort ?? '-')
    console.log(
      model.id.padEnd(26),
      model.name.padEnd(24),
      credits.padEnd(12),
      String(model.contextWindow).padEnd(10),
      String(model.maxOutputTokens).padEnd(9),
      levels,
    )
  }
}

async function cmdDoctor() {
  console.log(`workbuddy-connect ${VERSION}`)
  console.log(`Node: ${process.version}`)
  console.log(`Tencent Agent SDK: ${sdkVersion()}`)
  try {
    const models = await getModels({ force: true })
    console.log(`模型目录: ${models.length} 个模型`)
    for (const model of models.slice(0, 6)) {
      console.log(`  - ${model.id} | ${model.name} | ${model.credits || '无倍率字段'} | 上下文 ${model.contextWindow}`)
    }
    if (models.length > 6) console.log(`  … 其余 ${models.length - 6} 个`)
  } catch (error) {
    console.log(`模型目录读取失败: ${error?.message ?? error}`)
    return 1
  }
  try {
    const account = await getAccountInfo()
    const hasAccount = account && typeof account === 'object' && Object.keys(account).length > 0
    if (hasAccount) {
      const safe = { ...account }
      if (safe.token) safe.token = '[redacted]'
      console.log(`登录信息: ${JSON.stringify(safe).slice(0, 500)}`)
    } else {
      console.log('登录信息: 尚未登录（运行 workbuddy-connect login）')
    }
  } catch (error) {
    console.log(`登录信息查询失败: ${error?.message ?? error}`)
  }
  console.log('推理通道: workbuddy-direct (copilot.tencent.com/v2/chat/completions)')
  console.log(`本地服务默认地址: http://${DEFAULT_HOST}:${DEFAULT_PORT}/v1`)
  return 0
}

async function cmdServe(flags) {
  const port = flags.port !== undefined ? Number(flags.port) : DEFAULT_PORT
  const host = flags.host ?? DEFAULT_HOST
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error('无效的端口号')
    return 2
  }
  const server = createServer({ logger: message => console.log(`[${new Date().toISOString()}] ${message}`) })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  console.log(`workbuddy-connect ${VERSION} 已启动: http://${host}:${port}/v1`)
  console.log('请另开终端运行 workbuddy-connect cc-switch-link --open，在 CC Switch 中确认导入供应商。')
  console.log('按 Ctrl+C 停止')
  getModels().then(models => console.log(`WorkBuddy 模型可用: ${models.length} 个`)).catch(error => console.error(`模型预取失败: ${error?.message ?? error}`))
  await new Promise(resolve => {
    const stop = () => server.close(() => resolve())
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return 0
}

async function cmdLink(flags) {
  const port = flags.port !== undefined ? Number(flags.port) : DEFAULT_PORT
  const host = flags.host ?? '127.0.0.1'
  const token = flags.token ?? DEFAULT_TOKEN
  let model = typeof flags.model === 'string' ? flags.model : undefined
  if (model === undefined) {
    try {
      const models = await getModels()
      model = (models.find(m => m.id === 'deepseek-v4.1-flash')
        ?? models.find(m => m.id !== 'default-model')
        ?? models[0])?.id
    } catch { /* fall back below */ }
  }
  model = model ?? 'deepseek-v4.1-flash'
  const link = buildCodexDeepLink({ host, port, token, model, name: typeof flags.name === 'string' ? flags.name : 'WorkBuddy' })
  console.log(link)
  if (typeof flags.write === 'string') {
    writeFileSync(flags.write, link + '\n', 'utf8')
  }
  if (flags.open === true) {
    console.log(openDeepLink(link) ? '已尝试打开 CC Switch 的导入确认框。' : '无法自动打开链接，请手动复制上面的地址。')
  }
  console.error(`\n默认模型: ${model}。在 CC Switch 确认导入后，可在供应商卡片里点击“获取模型列表”从本地服务读取全部模型。`)
  console.error(`服务地址: http://${host}:${port}/v1；请先运行 workbuddy-connect serve 保持适配服务在线。`)
  return 0
}

export async function main(argv) {
  const { positional, flags } = parseArgs(argv)
  const command = positional[0] ?? 'help'
  if (flags.help || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP)
    return 0
  }
  try {
    switch (command) {
      case 'login': await cmdLogin(flags); return 0
      case 'logout': await cmdLogout(flags); return 0
      case 'models': await cmdModels(flags); return 0
      case 'doctor': return await cmdDoctor()
      case 'serve': return await cmdServe(flags)
      case 'cc-switch-link':
      case 'install-ccswitch': return await cmdLink(flags)
      default:
        console.error(`未知命令: ${command}\n`)
        console.log(HELP)
        return 2
    }
  } catch (error) {
    console.error(error?.message ?? error)
    return 1
  }
}
