import type { CordisXSessionSummary } from '../platform-contracts.js'
import type { LocalCodexProviderConfig } from './contracts.js'
import type { CodexAppServerRpc } from './codex-app-server.js'
import type { SessionModelIndex } from './session-model-index.js'
import type { SessionMcpPolicies } from './local-session-mcp-policy.js'

export interface AppServerThread {
  readonly id?: unknown
  readonly reasoningEffort?: unknown
  readonly threadSource?: unknown
  readonly preview?: unknown
  readonly modelProvider?: unknown
  readonly model?: unknown
  readonly createdAt?: unknown
  readonly updatedAt?: unknown
  readonly status?: unknown
  readonly cwd?: unknown
  readonly name?: unknown
  readonly turns?: unknown
}

function iso(seconds: unknown): string | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? new Date(seconds * 1_000).toISOString()
    : undefined
}
const string = (value: unknown) => typeof value === 'string' && value.length ? value : undefined

export async function localSessionSummary(
  thread: AppServerThread,
  config: LocalCodexProviderConfig,
  rpc: CodexAppServerRpc,
  modelIndex: SessionModelIndex,
  policies: SessionMcpPolicies,
  sourceProviderId: string,
  publicModelId: (native: string) => string,
): Promise<CordisXSessionSummary | undefined> {
  const id = string(thread?.id)
  const cwd = string(thread?.cwd)
  if (id === undefined || cwd === undefined || thread.modelProvider !== sourceProviderId) return undefined
  const nativeModel = string(thread.model)
  const modelId = nativeModel === undefined
    ? await modelIndex.get(id) ?? 'unknown'
    : publicModelId(nativeModel)
  const title = string(thread.name) ?? string(thread.preview)
  const createdAt = iso(thread.createdAt)
  const updatedAt = iso(thread.updatedAt)
  const advertised = rpc.sessionActions ?? []
  const derived = advertised.some(action => action === 'fork' || action === 'restore')
    && await policies.permitsDerivedSession(thread)
  const supportedControlActions = advertised.filter(action => derived || action !== 'fork' && action !== 'restore')
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ...(typeof thread.reasoningEffort === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(thread.reasoningEffort)
      ? { reasoningEffort: thread.reasoningEffort }
      : {}),
    ...(supportedControlActions.length ? { supportedControlActions } : {}),
    ref: { providerId: config.id, remoteSessionId: id },
    hostId: config.remoteWorkspace ? config.id : `codex-local:${config.id}`,
    runtimeId: 'codex',
    runtimeLabel: 'Codex',
    model: { providerId: config.id, modelId },
    cwd,
    ...(title === undefined ? {} : { title }),
    state: 'active',
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  }
}

/** A native thread remains readable after archival. Its content is not a lifecycle observation. */
export async function readNativeArchiveState(rpc: CodexAppServerRpc, session: CordisXSessionSummary) {
  if (!rpc.exactArchiveLookup) return session.state
  const page = await rpc.request<{ data?: AppServerThread[]; nextCursor?: unknown }>('thread/list', {
    includedThreadIds: [session.ref.remoteSessionId],
    archived: true,
    limit: 1,
  }).catch(() => undefined)
  if (!page || !Array.isArray(page.data) || page.nextCursor !== null) return 'unknown'
  if (!page.data.length) return 'active'
  const [row] = page.data
  return page.data.length === 1 && row?.id === session.ref.remoteSessionId && row.cwd === session.cwd
    ? 'archived'
    : 'unknown'
}

/** Older catalogs can still positively identify an active session by its exact id in a bounded active list. */
export async function nativeActiveSession(
  rpc: CodexAppServerRpc,
  session: CordisXSessionSummary,
  sourceProvider: string,
) {
  const page = await rpc.request<{ data?: AppServerThread[] }>('thread/list', {
    archived: false,
    includedThreadIds: [session.ref.remoteSessionId],
    cwd: session.cwd,
    modelProviders: [sourceProvider],
    limit: 100,
  }).catch(() => undefined)
  return Array.isArray(page?.data)
    && page.data.some(thread =>
      thread?.id === session.ref.remoteSessionId && thread.cwd === session.cwd
      && thread.modelProvider === sourceProvider
    )
}
