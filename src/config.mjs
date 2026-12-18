import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

export const VERSION = '0.1.0'
export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 18766
export const DEFAULT_TOKEN = 'workbuddy-local'

export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Keep the official SDK's config/credential directory inside our writable project. */
export function sdkConfigDir(env = process.env) {
  const override = (env.WORKBUDDY_CONNECT_CONFIG_DIR ?? '').trim()
  return override === '' ? join(PROJECT_ROOT, '.workbuddy-connect') : override
}

export function sdkEnv(env = process.env) {
  const dir = sdkConfigDir(env)
  return {
    CODEBUDDY_CONFIG_DIR: dir,
    CODEBUDDY_DATA_ROOT: dir,
    CODEBUDDY_AUTH_FILE_PATH: join(dir, 'auth', 'coding-copilot.info'),
  }
}

export function envPort(env = process.env) {
  const n = Number.parseInt(env.WORKBUDDY_CONNECT_PORT ?? '', 10)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT
}
