import path from 'node:path'
import { loadHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import { ManagerShareStore, type ShareRecordPublic } from './manager-share-store.js'
import { managerRendererGatewayPaths } from './manager-renderer-gateway.js'
import { readSupervisorState } from './supervisor-state.js'

const TTL_PRESETS: Readonly<Record<string, number | null>> = {
  '24h': 24 * 60 * 60,
  '7d': 7 * 24 * 60 * 60,
  '30d': 30 * 24 * 60 * 60,
  none: null,
}

export function parseShareTtlSeconds(raw: string | undefined): number | null {
  if (raw === undefined || raw === '7d') return 7 * 24 * 60 * 60
  const lower = raw.trim().toLowerCase()
  if (Object.hasOwn(TTL_PRESETS, lower)) return TTL_PRESETS[lower]!
  const match = /^(\d+)([smhd])$/u.exec(lower)
  if (!match) {
    throw new Error(`Invalid --ttl value: ${raw}. Use 24h, 7d, 30d, none, or <number>(s|m|h|d).`)
  }
  const amount = Number(match[1])
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(`Invalid --ttl value: ${raw}`)
  }
  const unit = match[2]
  const multiplier = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400
  return amount * multiplier
}

export function parseShareTarget(raw: string): { readonly providerId: string; readonly remoteSessionId: string } {
  const idx = raw.indexOf('::')
  if (idx <= 0 || idx === raw.length - 2) {
    throw new Error(`Invalid session target "${raw}". Expected <providerId::sessionId>.`)
  }
  const providerId = raw.slice(0, idx).trim()
  const remoteSessionId = raw.slice(idx + 2).trim()
  if (!providerId || !remoteSessionId) {
    throw new Error(`Invalid session target "${raw}". Expected <providerId::sessionId>.`)
  }
  return { providerId, remoteSessionId }
}

async function resolveShareOrigin(homeDir: string, profileId: string, env: NodeJS.ProcessEnv): Promise<string> {
  const config = await loadHomeConfig({ env: { ...env, CORDISX_HOME: homeDir } }).catch(() => undefined)
  if (config?.webAccess?.publicOrigin) return config.webAccess.publicOrigin
  if (config?.webAccess?.enabled && config.webAccess.port) {
    const host = config.webAccess.bindHost && config.webAccess.bindHost !== '0.0.0.0'
      ? config.webAccess.bindHost
      : '127.0.0.1'
    return `http://${host}:${config.webAccess.port}`
  }
  const state = await readSupervisorState(managerRendererGatewayPaths(homeDir, profileId)).catch(() => undefined)
  if (state?.managerPublicOrigin) return state.managerPublicOrigin
  return 'http://127.0.0.1:19646'
}

export interface ShareCommandResult {
  readonly output: string
}

/** Run `cordisx share create|list|revoke` against the local profile store (and running service origin). */
export async function executeShareCommand(
  argv: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly homeDir?: string
  } = {},
): Promise<ShareCommandResult> {
  const env = options.env ?? process.env
  const subcommand = argv[0]
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    return {
      output: [
        'Usage:',
        '  cordisx share create <providerId::sessionId> [--ttl 24h|7d|30d|none] [--live|--no-live] [--title <text>] [--profile <id>] [--json]',
        '  cordisx share list [--provider <providerId>] [--session <sessionId>] [--profile <id>] [--json]',
        '  cordisx share revoke <shareId> [--profile <id>] [--json]',
      ].join('\n'),
    }
  }

  let jsonOut = false
  let profileId = 'default'
  let ttlRaw: string | undefined
  let allowLiveStream = true
  let title: string | undefined
  let filterProviderId: string | undefined
  let filterSessionId: string | undefined
  const positional: string[] = []

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--json') {
      jsonOut = true
    } else if (arg === '--live') {
      allowLiveStream = true
    } else if (arg === '--no-live') {
      allowLiveStream = false
    } else if (arg === '--ttl') {
      ttlRaw = argv[++i]
    } else if (arg === '--title') {
      title = argv[++i]
    } else if (arg === '--profile') {
      profileId = argv[++i] ?? 'default'
    } else if (arg === '--provider') {
      filterProviderId = argv[++i]
    } else if (arg === '--session') {
      filterSessionId = argv[++i]
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }

  const homeDir = options.homeDir ?? path.dirname(resolveHomeConfigPath({ env }))
  const store = new ManagerShareStore(homeDir)

  if (subcommand === 'create') {
    const targetRaw = positional[0]
    if (!targetRaw) throw new Error('Missing required target <providerId::sessionId>.')
    const { providerId, remoteSessionId } = parseShareTarget(targetRaw)
    const ttlSeconds = parseShareTtlSeconds(ttlRaw)
    const origin = await resolveShareOrigin(homeDir, profileId, env)
    const created = await store.createShare({
      providerId,
      remoteSessionId,
      ...(title ? { title } : {}),
      ttlSeconds,
      allowLiveStream,
      createdByAccountId: 'cli-owner',
    })
    const url = `${origin.replace(/\/+$/u, '')}/s/${created.token}`
    if (jsonOut) {
      return { output: JSON.stringify({ share: created.share, url }) }
    }
    return {
      output: [
        `Share created: ${created.share.shareId}`,
        `URL: ${url}`,
        `Target: ${providerId}::${remoteSessionId}`,
        `Live stream: ${created.share.allowLiveStream ? 'enabled' : 'disabled'}`,
        `Expires: ${created.share.expiresAt ?? 'never'}`,
      ].join('\n'),
    }
  }

  if (subcommand === 'list') {
    const shares = await store.listShares({
      ...(filterProviderId ? { providerId: filterProviderId } : {}),
      ...(filterSessionId ? { remoteSessionId: filterSessionId } : {}),
    })
    const origin = await resolveShareOrigin(homeDir, profileId, env)
    if (jsonOut) {
      return { output: JSON.stringify({ shares, publicOrigin: origin }) }
    }
    if (shares.length === 0) {
      return { output: 'No active share links.' }
    }
    const formatRow = (share: ShareRecordPublic) =>
      `${share.shareId}  ${share.providerId}::${share.remoteSessionId}  ${
        share.allowLiveStream ? 'live' : 'static'
      }  expires=${share.expiresAt ?? 'never'}${share.title ? `  "${share.title}"` : ''}`
    return { output: shares.map(formatRow).join('\n') }
  }

  if (subcommand === 'revoke') {
    const shareId = positional[0]
    if (!shareId) throw new Error('Missing required <shareId>.')
    const result = await store.revokeShare(shareId)
    if (!result.revoked) {
      throw new Error(`Share not found: ${shareId}`)
    }
    if (jsonOut) {
      return { output: JSON.stringify({ revoked: true, shareId }) }
    }
    return { output: `Revoked share: ${shareId}` }
  }

  throw new Error(`Unknown share subcommand: ${subcommand}. Expected create, list, or revoke.`)
}

export async function runShareCommand(argv: readonly string[]): Promise<void> {
  const result = await executeShareCommand(argv)
  console.log(result.output)
}
