import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ensureHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import {
  agyActiveProviderPath,
  type AgyGatewayPublicState,
  readPersistedAgyActiveSelection,
} from '../launcher/agy-gateway-server.js'
import { createGatewayHttpMcpStateProvider, runAgyMcpStdioServer } from '../launcher/agy-mcp-app.js'
import { agyProfileRoot, readAgyProfileLease, readLiveAgyGatewayBinding } from '../launcher/agy-profile-lifecycle.js'
import {
  buildAdvertisedAgyGatewayModels,
  CORDISX_ACTIVE_GATEWAY_MODEL,
  formatFriendlyAgyModelLabel,
  loadAggregatedAgyCatalog,
  selectInitialAgyActiveProvider,
} from '../launcher/agy-provider-catalog.js'
import { CordisXCliParseError } from './parse-error.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { processIdentityStatus } from './supervisor-state.js'

const PROFILE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u

export const AGY_COMMAND_HELP = [
  'Usage:',
  '  cordisx agy provider get [--profile <id>] [--json]',
  '  cordisx agy provider set --service <id> [--model <id>] [--profile <id>] [--json]',
  '  cordisx agy provider list [--profile <id>] [--json]',
  '  cordisx agy mcp-serve [--profile <id>]',
].join('\n')

interface ParsedAgySubcommand {
  readonly kind: 'provider-get' | 'provider-set' | 'provider-list' | 'mcp-serve' | 'help'
  readonly profileId: string
  readonly serviceId?: string
  readonly modelId?: string
  readonly json: boolean
}

export function parseAgySubcommand(args: readonly string[]): ParsedAgySubcommand {
  if (args.length === 0 || args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    return { kind: 'help', profileId: 'default', json: false }
  }

  let kind: ParsedAgySubcommand['kind']
  let offset = 1
  if (args[0] === 'mcp-serve') {
    kind = 'mcp-serve'
  } else if (args[0] === 'provider') {
    const action = args[1]
    if (!action || action === 'help' || action === '--help' || action === '-h') {
      return { kind: 'help', profileId: 'default', json: false }
    }
    if (action === 'get') kind = 'provider-get'
    else if (action === 'set') kind = 'provider-set'
    else if (action === 'list') kind = 'provider-list'
    else {
      throw new CordisXCliParseError(
        'invalid-option-value',
        `cordisx agy provider requires get, set, or list (received "${action}")`,
      )
    }
    offset = 2
  } else {
    throw new CordisXCliParseError(
      'invalid-option-value',
      `unknown cordisx agy subcommand "${args[0]}"; expected provider or mcp-serve`,
    )
  }

  let profileId = 'default'
  let serviceId: string | undefined
  let modelId: string | undefined
  let json = false
  const seen = new Set<string>()

  for (let index = offset; index < args.length; index += 1) {
    const token = args[index]
    if (!token) continue
    if (token === '--help' || token === '-h') {
      return { kind: 'help', profileId: 'default', json: false }
    }
    if (token === '--json') {
      if (seen.has('json')) throw new CordisXCliParseError('duplicate-option', '--json may only be specified once')
      seen.add('json')
      json = true
      continue
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1
    const opt = eq === -1 ? token : token.slice(0, eq)
    const inlineVal = eq === -1 ? undefined : token.slice(eq + 1)
    const readVal = () => {
      const val = inlineVal ?? args[index + 1]
      if (!val || (inlineVal === undefined && val.startsWith('-'))) {
        throw new CordisXCliParseError('missing-option-value', `${opt} requires a value`)
      }
      if (inlineVal === undefined) index += 1
      return val
    }

    if (opt === '--profile' || opt === '-p') {
      if (seen.has('profile')) {
        throw new CordisXCliParseError('duplicate-option', '--profile may only be specified once')
      }
      seen.add('profile')
      const val = readVal()
      if (!PROFILE_ID.test(val)) {
        throw new CordisXCliParseError('invalid-option-value', 'profile must match [a-z0-9][a-z0-9._-]{0,63}')
      }
      profileId = val
      continue
    }
    if ((opt === '--service' || opt === '-s') && kind === 'provider-set') {
      if (seen.has('service')) {
        throw new CordisXCliParseError('duplicate-option', '--service may only be specified once')
      }
      seen.add('service')
      serviceId = readVal()
      continue
    }
    if ((opt === '--model' || opt === '-m') && kind === 'provider-set') {
      if (seen.has('model')) throw new CordisXCliParseError('duplicate-option', '--model may only be specified once')
      seen.add('model')
      modelId = readVal()
      continue
    }
    throw new CordisXCliParseError('unknown-option', `unknown cordisx agy option: ${token}`)
  }

  if (kind === 'provider-set' && (!serviceId || !serviceId.trim())) {
    throw new CordisXCliParseError('missing-option-value', 'cordisx agy provider set requires --service <id>')
  }

  return {
    kind,
    profileId,
    ...(serviceId === undefined ? {} : { serviceId: serviceId.trim() }),
    ...(modelId === undefined ? {} : { modelId: modelId.trim() }),
    json,
  }
}

async function buildOfflineGatewayState(
  configPath: string,
  cordisxHomeDir: string,
  profileId: string,
  env: NodeJS.ProcessEnv,
): Promise<AgyGatewayPublicState> {
  const profileRoot = agyProfileRoot(cordisxHomeDir, profileId)
  const services = await loadAggregatedAgyCatalog({
    configPath,
    profileId,
    environment: env,
  })
  const persisted = await readPersistedAgyActiveSelection(profileRoot)
  const selected = persisted && services.some(s => s.id === persisted.serviceId)
    ? persisted
    : selectInitialAgyActiveProvider(services)
  const activeSvc = selected ? services.find(s => s.id === selected.serviceId) : undefined
  const active = activeSvc && selected
    ? {
      serviceId: activeSvc.id,
      modelId: selected.modelId,
      serviceLabel: activeSvc.displayName,
      modelLabel: activeSvc.models.find(m => m.id === selected.modelId)?.label
        ?? formatFriendlyAgyModelLabel(activeSvc.id, selected.modelId),
      brand: activeSvc.brand,
      iconDataUrl: activeSvc.iconDataUrl,
      darkIconDataUrl: activeSvc.darkIconDataUrl,
      updatedAt: selected.updatedAt,
    }
    : null

  return {
    profileId,
    gatewayUrl: '',
    webOrigin: null,
    embedHttpOrigin: '',
    embedHttpsOrigin: '',
    active,
    advertisedModels: buildAdvertisedAgyGatewayModels(
      services,
      active ? { serviceId: active.serviceId, modelId: active.modelId } : undefined,
    ),
    services: services.map(service => ({
      id: service.id,
      displayName: service.displayName,
      brand: service.brand,
      iconDataUrl: service.iconDataUrl,
      darkIconDataUrl: service.darkIconDataUrl,
      source: service.source,
      defaultModelId: service.defaultModelId,
      models: service.models,
    })),
  }
}

async function persistOfflineSelection(
  configPath: string,
  cordisxHomeDir: string,
  profileId: string,
  env: NodeJS.ProcessEnv,
  selection: { readonly serviceId: string; readonly modelId?: string },
): Promise<AgyGatewayPublicState> {
  const services = await loadAggregatedAgyCatalog({
    configPath,
    profileId,
    environment: env,
  })
  const service = services.find(item => item.id === selection.serviceId)
  if (!service) {
    throw new Error(
      `Unknown or disabled model service "${selection.serviceId}"; available: ${
        services.map(item => item.id).join(', ') || 'none'
      }`,
    )
  }
  const modelId = selection.modelId ?? service.defaultModelId
  if (!service.models.some(item => item.id === modelId)) {
    throw new Error(`Model "${modelId}" is not available in service "${service.id}"`)
  }
  const profileRoot = agyProfileRoot(cordisxHomeDir, profileId)
  await mkdir(profileRoot, { recursive: true, mode: 0o700 })
  const record = {
    serviceId: service.id,
    modelId,
    updatedAt: new Date().toISOString(),
  }
  const target = agyActiveProviderPath(profileRoot)
  await writeFile(target, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(target, 0o600)
  return await buildOfflineGatewayState(configPath, cordisxHomeDir, profileId, env)
}

async function resolveLiveGatewayProvider(cordisxHomeDir: string, profileId: string) {
  const lease = await readAgyProfileLease(cordisxHomeDir, profileId)
  const bindingInfo = await readLiveAgyGatewayBinding(cordisxHomeDir, profileId)
  if (!bindingInfo) return undefined
  if (lease) {
    const alive = await processIdentityStatus(lease.supervisorPid, lease.supervisorStartedAt)
    if (alive !== 'alive') return undefined
  }
  return createGatewayHttpMcpStateProvider({
    gatewayUrl: bindingInfo.binding.gatewayUrl,
    controlToken: bindingInfo.controlToken,
    caCertPem: bindingInfo.caCertPem,
  })
}

export async function runAgySubcommand(args: readonly string[], runtime: CordisXCliRuntime): Promise<void> {
  const parsed = parseAgySubcommand(args)
  const stdout = runtime.stdout ?? console.log
  if (parsed.kind === 'help') {
    stdout(AGY_COMMAND_HELP)
    return
  }

  const env = runtime.env ?? process.env
  const configPath = resolveHomeConfigPath({
    env,
    ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
  })
  await ensureHomeConfig(configPath)
  const cordisxHomeDir = path.dirname(configPath)

  if (parsed.kind === 'mcp-serve') {
    const provider = {
      getState: async (force = false) => {
        const live = await resolveLiveGatewayProvider(cordisxHomeDir, parsed.profileId)
        if (live) {
          const liveState = await live.getState(force).catch(() => undefined)
          if (liveState) return liveState
        }
        return await buildOfflineGatewayState(configPath, cordisxHomeDir, parsed.profileId, env)
      },
      setActiveProvider: async (selection: { readonly serviceId: string; readonly modelId?: string }) => {
        const live = await resolveLiveGatewayProvider(cordisxHomeDir, parsed.profileId)
        if (live) {
          return await live.setActiveProvider(selection)
        }
        return await persistOfflineSelection(configPath, cordisxHomeDir, parsed.profileId, env, selection)
      },
    }
    await runAgyMcpStdioServer(provider, {
      ...(runtime.stdin === undefined ? {} : { input: runtime.stdin }),
      ...(runtime.stderr === undefined ? {} : {}),
    })
    return
  }

  const live = await resolveLiveGatewayProvider(cordisxHomeDir, parsed.profileId)

  if (parsed.kind === 'provider-get' || parsed.kind === 'provider-list') {
    let state: AgyGatewayPublicState | undefined
    let mode: 'live' | 'offline' = 'offline'
    if (live) {
      state = await live.getState(true).catch(() => undefined)
      if (state) mode = 'live'
    }
    state ??= await buildOfflineGatewayState(configPath, cordisxHomeDir, parsed.profileId, env)

    if (parsed.kind === 'provider-list') {
      const payload = {
        profile: parsed.profileId,
        mode,
        active: state.active
          ? {
            serviceId: state.active.serviceId,
            serviceLabel: state.active.serviceLabel,
            modelId: state.active.modelId,
            modelLabel: state.active.modelLabel,
            brand: state.active.brand,
          }
          : null,
        services: state.services.map(svc => ({
          id: svc.id,
          displayName: svc.displayName,
          brand: svc.brand,
          source: svc.source,
          defaultModelId: svc.defaultModelId,
          modelCount: svc.models.length,
          models: svc.models,
        })),
      }
      if (parsed.json) {
        stdout(JSON.stringify(payload))
      } else {
        for (const svc of payload.services) {
          const mark = state.active?.serviceId === svc.id ? '*' : ' '
          stdout(`${mark} ${svc.displayName} (${svc.id}) [${svc.brand}] - ${svc.modelCount} model(s)`)
        }
      }
      return
    }

    const payload = {
      profile: parsed.profileId,
      mode,
      gatewayModelRoute: CORDISX_ACTIVE_GATEWAY_MODEL,
      gatewayUrl: state.gatewayUrl || null,
      webOrigin: state.webOrigin,
      active: state.active
        ? {
          serviceId: state.active.serviceId,
          serviceLabel: state.active.serviceLabel,
          modelId: state.active.modelId,
          modelLabel: state.active.modelLabel,
          brand: state.active.brand,
          updatedAt: state.active.updatedAt,
        }
        : null,
      serviceCount: state.services.length,
    }
    if (parsed.json) {
      stdout(JSON.stringify(payload))
    } else if (payload.active) {
      stdout(
        `[cordisx] agy/${parsed.profileId} (${mode}) active route "${CORDISX_ACTIVE_GATEWAY_MODEL}" -> `
          + `${payload.active.serviceLabel} (${payload.active.serviceId}) / ${payload.active.modelLabel} (${payload.active.modelId})`,
      )
    } else {
      stdout(`[cordisx] agy/${parsed.profileId} (${mode}) has no active model service configured`)
    }
    return
  }

  // provider-set
  let state: AgyGatewayPublicState
  let applies: 'hot-switched' | 'next-launch'
  if (live) {
    state = await live.setActiveProvider({
      serviceId: parsed.serviceId!,
      ...(parsed.modelId === undefined ? {} : { modelId: parsed.modelId }),
    })
    applies = 'hot-switched'
  } else {
    state = await persistOfflineSelection(configPath, cordisxHomeDir, parsed.profileId, env, {
      serviceId: parsed.serviceId!,
      ...(parsed.modelId === undefined ? {} : { modelId: parsed.modelId }),
    })
    applies = 'next-launch'
  }

  const payload = {
    profile: parsed.profileId,
    status: 'applied',
    applies,
    gatewayModelRoute: CORDISX_ACTIVE_GATEWAY_MODEL,
    active: state.active
      ? {
        serviceId: state.active.serviceId,
        serviceLabel: state.active.serviceLabel,
        modelId: state.active.modelId,
        modelLabel: state.active.modelLabel,
        brand: state.active.brand,
        updatedAt: state.active.updatedAt,
      }
      : null,
  }
  if (parsed.json) {
    stdout(JSON.stringify(payload))
  } else if (payload.active) {
    stdout(
      `[cordisx] agy/${parsed.profileId} (${applies}) -> `
        + `${payload.active.serviceLabel} (${payload.active.serviceId}) / ${payload.active.modelLabel} (${payload.active.modelId})`,
    )
  }
}
