import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { HomeConfig } from '../config/home-config.js'

export interface ChannelToolPresentationLabelAccountQuery {
  readonly adapterId: string
  readonly accountId?: string
  readonly tenantId?: string
}

export interface ChannelToolPresentationLabelTargetQuery extends ChannelToolPresentationLabelAccountQuery {
  readonly conversationId: string
  readonly kind?: 'direct' | 'group' | 'thread'
}

export interface ChannelToolPresentationLabelResolver {
  readonly accountLabel?: (query: ChannelToolPresentationLabelAccountQuery) => string | undefined
  readonly targetLabel?: (query: ChannelToolPresentationLabelTargetQuery) => string | undefined
}

export interface LoadChannelToolPresentationLabelsInput {
  readonly homeDir: string
  readonly appId: string
  readonly profileId: string
  readonly homeConfig?: HomeConfig
  readonly operation: string
}

const ENRICHED_OPERATIONS = new Set(['send', 'send-many', 'ask'])
const MAX_CONFIG_FILE_BYTES = 1_048_576
const MAX_DISPLAY_FILE_BYTES = 8_388_608
const MAX_LABEL_LENGTH = 160
const MAX_RECORDS = 5_000
const OPAQUE_ID_PATTERN = /^(?:oc_|ou_)[A-Za-z0-9_]+$/u

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function sanitizeLabel(value: unknown, excludeId?: string): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()
  if (!cleaned) return undefined
  if (excludeId && cleaned === excludeId) return undefined
  return cleaned.length > MAX_LABEL_LENGTH ? `${cleaned.slice(0, MAX_LABEL_LENGTH - 1)}…` : cleaned
}

function sanitizeConversationLabel(value: unknown, conversationId: string): string | undefined {
  const cleaned = sanitizeLabel(value, conversationId)
  if (!cleaned || OPAQUE_ID_PATTERN.test(cleaned)) return undefined
  return cleaned
}

function cleanId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= 512 && !/[\0\r\n]/u.test(trimmed) ? trimmed : undefined
}

async function readLocalJsonFile(filePath: string, maxBytes: number): Promise<unknown> {
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return undefined
    return JSON.parse(await readFile(filePath, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

interface AccountLabelIndex {
  readonly byExact: Map<string, string>
  readonly byAccount: Map<string, string | null>
}

interface TargetLabelIndex {
  readonly byExact: Map<string, string>
  readonly byTenantConversation: Map<string, string | null>
  readonly byAccountConversation: Map<string, string | null>
  readonly byAdapterConversation: Map<string, string | null>
}

function setUnique(map: Map<string, string | null>, key: string, value: string): void {
  const existing = map.get(key)
  if (existing === undefined) {
    map.set(key, value)
  } else if (existing !== null && existing !== value) {
    map.set(key, null)
  }
}

function indexConnections(index: AccountLabelIndex, serviceConfig: unknown): void {
  const config = asRecord(serviceConfig)
  if (!config) return
  if (Array.isArray(config.connections)) {
    for (const raw of config.connections) {
      const connection = asRecord(raw)
      const ref = asRecord(connection?.ref)
      const adapterId = cleanId(ref?.adapterId)
      const accountId = cleanId(ref?.accountId)
      const tenantId = cleanId(ref?.tenantId)
      const displayName = sanitizeLabel(connection?.displayName, accountId)
      if (!adapterId || !accountId || !displayName) continue
      if (tenantId) {
        const exactKey = JSON.stringify([adapterId, accountId, tenantId])
        if (!index.byExact.has(exactKey)) index.byExact.set(exactKey, displayName)
      }
      setUnique(index.byAccount, JSON.stringify([adapterId, accountId]), displayName)
    }
  }
  if (Array.isArray(config.pendingConnections)) {
    for (const raw of config.pendingConnections) {
      const pending = asRecord(raw)
      const account = asRecord(pending?.account)
      const adapterId = cleanId(account?.adapterId)
      const accountId = cleanId(account?.accountId)
      const displayName = sanitizeLabel(pending?.displayName, accountId)
      if (!adapterId || !accountId || !displayName) continue
      setUnique(index.byAccount, JSON.stringify([adapterId, accountId]), displayName)
    }
  }
}

function indexDisplayDocument(document: unknown): TargetLabelIndex {
  const index: TargetLabelIndex = {
    byExact: new Map(),
    byTenantConversation: new Map(),
    byAccountConversation: new Map(),
    byAdapterConversation: new Map(),
  }
  const root = asRecord(document)
  if (!root || root.schemaVersion !== 1 || !Array.isArray(root.records) || root.records.length > MAX_RECORDS) {
    return index
  }
  for (const raw of root.records) {
    const entry = asRecord(raw)
    const ref = asRecord(entry?.ref)
    if (!ref) continue
    const adapterId = cleanId(ref.adapterId)
    const accountId = cleanId(ref.accountId)
    const tenantId = cleanId(ref.tenantId)
    const conversationId = cleanId(ref.conversationId)
    const kind = ref.kind === 'direct' || ref.kind === 'group' || ref.kind === 'broadcast' ? ref.kind : undefined
    if (!adapterId || !accountId || !tenantId || !conversationId || !kind) continue
    const name = sanitizeConversationLabel(entry?.name, conversationId)
    if (!name) continue
    index.byExact.set(JSON.stringify([adapterId, accountId, tenantId, conversationId, kind]), name)
    setUnique(index.byTenantConversation, JSON.stringify([adapterId, accountId, tenantId, conversationId]), name)
    setUnique(index.byAccountConversation, JSON.stringify([adapterId, accountId, conversationId]), name)
    setUnique(index.byAdapterConversation, JSON.stringify([adapterId, conversationId]), name)
  }
  return index
}

function lookupTargetInIndex(
  index: TargetLabelIndex,
  query: ChannelToolPresentationLabelTargetQuery,
): string | undefined {
  const { adapterId, accountId, tenantId, conversationId, kind } = query
  if (accountId && tenantId) {
    if (kind === 'direct' || kind === 'group') {
      const exact = index.byExact.get(JSON.stringify([adapterId, accountId, tenantId, conversationId, kind]))
      if (exact) return exact
    }
    return index.byTenantConversation.get(JSON.stringify([adapterId, accountId, tenantId, conversationId])) ?? undefined
  }
  if (accountId) {
    return index.byAccountConversation.get(JSON.stringify([adapterId, accountId, conversationId])) ?? undefined
  }
  return index.byAdapterConversation.get(JSON.stringify([adapterId, conversationId])) ?? undefined
}

/**
 * Best-effort, strictly read-only local display-name enrichment for outbound Channel
 * `$cordisx` presentations. Reads only non-secret display names from local profile
 * config and display caches; never touches network, credentials, or avatar bytes.
 */
export async function loadChannelToolPresentationLabels(
  input: LoadChannelToolPresentationLabelsInput,
): Promise<ChannelToolPresentationLabelResolver | undefined> {
  if (!ENRICHED_OPERATIONS.has(input.operation)) return undefined
  try {
    const accounts: AccountLabelIndex = {
      byExact: new Map(),
      byAccount: new Map(),
    }

    const homePlugins = Array.isArray(input.homeConfig?.plugins) ? input.homeConfig.plugins : []
    const channelPlugin = homePlugins.find(plugin => plugin?.id === 'channel')
    const homeChannelService = channelPlugin?.services?.runtime?.profiles?.[input.profileId]?.config
    indexConnections(accounts, homeChannelService)

    const packageServiceConfigPath = path.join(
      input.homeDir,
      'state',
      'profiles',
      input.profileId,
      'plugins',
      'services',
      'channel',
      'runtime.json',
    )
    const runtimeDir = path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId, 'channel-runtime')
    const conversationDisplayPath = path.join(runtimeDir, 'conversation-display.json')
    const senderDisplayPath = path.join(runtimeDir, 'sender-display.json')

    const [packageServiceDoc, conversationDoc, senderDoc] = await Promise.all([
      readLocalJsonFile(packageServiceConfigPath, MAX_CONFIG_FILE_BYTES),
      readLocalJsonFile(conversationDisplayPath, MAX_DISPLAY_FILE_BYTES),
      readLocalJsonFile(senderDisplayPath, MAX_DISPLAY_FILE_BYTES),
    ])

    const packageState = asRecord(asRecord(packageServiceDoc)?.state)
    indexConnections(accounts, packageState?.config)

    const conversations = indexDisplayDocument(conversationDoc)
    const senders = indexDisplayDocument(senderDoc)

    const hasAccountLabels = accounts.byExact.size > 0 || accounts.byAccount.size > 0
    const hasTargetLabels = conversations.byExact.size > 0 || senders.byExact.size > 0
    if (!hasAccountLabels && !hasTargetLabels) return undefined

    return {
      ...(hasAccountLabels
        ? {
          accountLabel: query => {
            if (!query.adapterId || !query.accountId) return undefined
            if (query.tenantId) {
              const exact = accounts.byExact.get(JSON.stringify([query.adapterId, query.accountId, query.tenantId]))
              if (exact) return exact
            }
            const byAccount = accounts.byAccount.get(JSON.stringify([query.adapterId, query.accountId]))
            return byAccount ?? undefined
          },
        }
        : {}),
      ...(hasTargetLabels
        ? {
          targetLabel: query => {
            if (!query.adapterId || !query.conversationId) return undefined
            return lookupTargetInIndex(conversations, query) ?? lookupTargetInIndex(senders, query)
          },
        }
        : {}),
    }
  } catch {
    return undefined
  }
}
