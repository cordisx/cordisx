import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { HomeConfigProviderProtocol } from '../config/home-config.js'

export interface DshProjectionService {
  readonly id: string
  readonly displayName: string
  readonly baseUrl: string
  readonly protocol: HomeConfigProviderProtocol
  readonly model: string
  readonly headers?: Readonly<Record<string, string>>
}

/** A launch-scoped DSH patch contains environment references, never keys. */
export async function prepareDshTerminalService(
  service: DshProjectionService,
  profile: 'headless' | 'acp' = 'headless',
  previous?: { readonly service: DshProjectionService; readonly keyEnv: string },
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-dsh-service-'))
  const file = path.join(directory, 'service.json')
  const route = `cordisx-${createHash('sha256').update(service.id).digest('hex').slice(0, 32)}`
  const previousRoute = previous
    ? `cordisx-${createHash('sha256').update(previous.service.id).digest('hex').slice(0, 32)}`
    : undefined
  if (previous && previous.service.id !== service.id && previousRoute === route) {
    throw new Error('DSH_SERVICE_ROUTE_COLLISION')
  }
  const currentModels = [service.model, ...(previousRoute === route ? [previous!.service.model] : [])]
  const providers = {
    [route]: {
      displayName: service.displayName,
      apiKeyEnv: 'CORDISX_DSH_SERVICE_KEY',
      api: service.protocol,
      baseURL: service.baseUrl,
      models: [...new Set(currentModels)].map(model => ({ id: model, name: model })),
    },
    ...(previous && previousRoute !== route
      ? {
        [previousRoute!]: {
          displayName: previous.service.displayName,
          apiKeyEnv: previous.keyEnv,
          api: previous.service.protocol,
          baseURL: previous.service.baseUrl,
          models: [{ id: previous.service.model, name: previous.service.model }],
        },
      }
      : {}),
  }
  const patch = [
    {
      id: 'llm-pi-ai',
      config: {
        providers,
      },
    },
    profile === 'acp'
      ? { id: 'acp', config: { provider: route, model: service.model } }
      : { id: 'agent-default-model', config: { provider: route, model: service.model } },
    ...(profile === 'acp'
      ? [
        { id: 'credentials', disabled: true },
        { id: 'authorization', disabled: true },
        { id: 'deepseek-account', disabled: true },
      ]
      : []),
  ]
  try {
    await writeFile(file, JSON.stringify(patch), { mode: 0o600, flag: 'wx' })
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  return { file, route, close: () => rm(directory, { recursive: true, force: true }) }
}
