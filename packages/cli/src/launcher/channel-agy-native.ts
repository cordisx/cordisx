import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { checkTerminalClient } from '../cli/terminal-client-check.js'
import { AcpTransport } from './acp-transport.js'
import { channelAcpEnvironment } from './channel-acp-environment.js'

// The colon keeps the native account distinct from configurable model-service IDs.
export const AGY_NATIVE_PROVIDER = 'native:agy'

export function agyNativeEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = channelAcpEnvironment(source, 'agy')
  // Native AGY uses its own existing login, not gateway or API-key settings.
  delete env.GEMINI_HOME
  for (const name of Object.keys(env)) if (name.startsWith('AGY_LLM_GATEWAY_')) delete env[name]
  return env
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Only use the model identities advertised by the actual ACP session. */
export function agyNativeModels(response: unknown) {
  const session = object(response)
  if (typeof session.sessionId !== 'string' || !session.sessionId || session.sessionId.length > 512) {
    throw new Error('AGY_NATIVE_MODELS_UNAVAILABLE')
  }
  const options = session.configOptions
  if (!Array.isArray(options)) throw new Error('AGY_NATIVE_MODELS_UNAVAILABLE')
  const selector = options.map(object).find(option => option.id === 'model' && option.type === 'select')
  if (
    !selector || !Array.isArray(selector.options) || selector.options.length > 512
    || typeof selector.currentValue !== 'string'
  ) {
    throw new Error('AGY_NATIVE_MODELS_UNAVAILABLE')
  }
  const seen = new Set<string>()
  const models = selector.options.map(object).map(option => {
    if (
      typeof option.value !== 'string' || !option.value || option.value.length > 512
      || /[\0\r\n]/u.test(option.value) || seen.has(option.value)
    ) {
      throw new Error('AGY_NATIVE_MODELS_INVALID')
    }
    seen.add(option.value)
    return {
      id: option.value,
      label: typeof option.name === 'string' && option.name && option.name.length <= 512
          && !/[\0\r\n]/u.test(option.name)
        ? option.name
        : option.value,
    }
  })
  if (!models.length || !seen.has(selector.currentValue)) throw new Error('AGY_NATIVE_MODELS_UNAVAILABLE')
  return { models, defaultModelId: selector.currentValue }
}

/** Probe without a prompt or MCP servers; no gateway credentials are forwarded. */
export async function probeAgyNativeModels(input: {
  env: NodeJS.ProcessEnv
  beforeEffect?: () => Promise<boolean>
  platformEfforts?: boolean
}) {
  const allowed = async () => {
    if (input.beforeEffect && !await input.beforeEffect()) throw new Error('AGY_NATIVE_DISCOVERY_CANCELLED')
  }
  const env = agyNativeEnvironment(input.env)
  const deadline = Date.now() + 25_000
  const remaining = () => {
    const time = deadline - Date.now()
    if (time <= 0) throw new Error('AGY_NATIVE_DISCOVERY_TIMEOUT')
    return time
  }
  await allowed()
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'cordisx-agy-catalog-'))
  let transport: AcpTransport | undefined
  try {
    const executable = await checkTerminalClient('agy', {
      cwd,
      env,
      client: 'agy',
      signal: AbortSignal.timeout(remaining()),
    })
    await allowed()
    ;({ transport } = await AcpTransport.start({
      executable,
      args: [
        'acp',
        '--stdio',
        ...(input.platformEfforts
          ? ['--sandbox', '--include-default-customizations=false', '--disable-telemetry']
          : []),
      ],
      cwd,
      env,
      handlers: { update: () => {} },
      initializationTimeoutMs: remaining(),
    }))
    await allowed()
    const response = await transport.request('session/new', { cwd, mcpServers: [] }, remaining())
    await allowed()
    const catalog = agyNativeModels(response)
    const efforts: Record<string, string[]> = Object.create(null)
    if (input.platformEfforts) {
      const id = object(response).sessionId
      for (const model of catalog.models) {
        await allowed()
        let current: unknown
        if (model.id === catalog.defaultModelId) {
          current = response
        } else {
          const left = deadline - Date.now()
          if (left <= 1_500) break
          try {
            current = await transport.request(
              'session/set_config_option',
              { sessionId: id, configId: 'model', value: model.id },
              left,
            )
          } catch {
            // Preserve the already-discovered AGY models when a per-model effort probe times out or fails.
            break
          }
        }
        const options = object(current).configOptions
        if (!Array.isArray(options) || options.map(object).find(o => o.id === 'model')?.currentValue !== model.id) {
          continue
        }
        const selection = options.map(object).find(o => o.id === 'thought_level' && o.type === 'select')
        if (selection && Array.isArray(selection.options)) {
          efforts[model.id] = selection.options.map(object).map(o => o.value).filter((e): e is string =>
            typeof e === 'string' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(e)
          )
        }
      }
    }
    return { ...catalog, ...(input.platformEfforts ? { efforts } : {}) }
  } finally {
    await transport?.close().catch(() => {})
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

type Catalog = Awaited<ReturnType<typeof probeAgyNativeModels>>
const cache = new WeakMap<object, { key: string; expires: number; result: Promise<Catalog | undefined> }>()

/** Coalesce repeated reads while keeping account/model changes observable. */
export async function cachedAgyNativeModels(
  owner: object,
  env: NodeJS.ProcessEnv,
  beforeEffect?: () => Promise<boolean>,
): Promise<Catalog | undefined> {
  if (beforeEffect && !await beforeEffect()) return undefined
  const key = createHash('sha256').update(JSON.stringify(agyNativeEnvironment(env))).digest('hex')
  const previous = cache.get(owner)
  if (previous?.key === key && previous.expires > Date.now()) {
    const result = await previous.result
    return beforeEffect && !await beforeEffect() ? undefined : result
  }
  const record: { key: string; expires: number; result: Promise<Catalog | undefined> } = {
    key,
    expires: Number.POSITIVE_INFINITY,
    result: probeAgyNativeModels({ env, ...(beforeEffect ? { beforeEffect } : {}) }).catch(() => undefined),
  }
  cache.set(owner, record)
  const result = await record.result
  record.expires = Date.now() + (result ? 15_000 : 2_000)
  return beforeEffect && !await beforeEffect() ? undefined : result
}
