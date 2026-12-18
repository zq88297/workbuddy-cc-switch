// Work around an SDK 0.3.315 issue: unstable_v2_authenticate ignores its
// `timeout` option for the CLI control request, leaving a 60s hard limit.
// Raise the CLI's control-request timeout so a human can complete browser login.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(root, 'node_modules', '@tencent-ai', 'agent-sdk', 'cli', 'dist', 'codebuddy-headless.js')
if (!existsSync(target)) {
  console.error('patch-sdk-timeout: SDK CLI file not found:', target)
  process.exit(1)
}
const before = readFileSync(target, 'utf8')
const after = before.replace('requestTimeoutMs:6e4', 'requestTimeoutMs:36e5')
if (after !== before) {
  writeFileSync(target, after)
  console.log('patch-sdk-timeout: raised WorkBuddy SDK auth control timeout to 1 hour')
} else {
  console.log('patch-sdk-timeout: already applied or pattern not found')
}
