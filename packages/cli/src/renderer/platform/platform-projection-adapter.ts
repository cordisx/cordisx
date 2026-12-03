import type {
  CordisXModelDescriptor,
  CordisXModelPage,
  CordisXModelsListInput,
  CordisXPlatformAdapterStatus,
  CordisXPlatformCapability,
  CordisXPlatformDiagnostic,
  CordisXPlatformResult,
  CordisXSessionPage,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskReadInput,
  CordisXTasksListInput,
} from '../../contracts.js'
import type { CordisXPlatformAdapter } from './platform-service.js'
import { copy, failure } from './platform-manifest.js'
import { normalizedPath } from './platform-permission-types.js'
const CURRENT_CONNECTION_UNAVAILABLE: CordisXPlatformDiagnostic = Object.freeze({
  code: 'current-connection-client-unavailable',
  message: 'The Desktop current-connection request client is not safely available to CordisX',
})

export class UnavailablePlatformAdapter implements CordisXPlatformAdapter {
  status(): CordisXPlatformAdapterStatus {
    return {
      hostId: 'codex-desktop',
      hostName: 'Codex Desktop',
      mode: 'unavailable',
      supportedCapabilities: [],
      diagnostics: [CURRENT_CONNECTION_UNAVAILABLE],
      secondConnectionCreated: false,
      rawBridgeExposed: false,
    }
  }

  async listModels(): Promise<CordisXPlatformResult<never>> {
    return { ok: false, error: CURRENT_CONNECTION_UNAVAILABLE }
  }
  async listTasks(): Promise<CordisXPlatformResult<never>> {
    return { ok: false, error: CURRENT_CONNECTION_UNAVAILABLE }
  }
  async readTask(): Promise<CordisXPlatformResult<never>> {
    return { ok: false, error: CURRENT_CONNECTION_UNAVAILABLE }
  }
  async createTask(): Promise<CordisXPlatformResult<never>> {
    return { ok: false, error: CURRENT_CONNECTION_UNAVAILABLE }
  }
  async controlTask(): Promise<CordisXPlatformResult<never>> {
    return { ok: false, error: CURRENT_CONNECTION_UNAVAILABLE }
  }
  async submitTurn(): Promise<CordisXPlatformResult<never>> {
    return { ok: false, error: CURRENT_CONNECTION_UNAVAILABLE }
  }
  async controlTurn(): Promise<CordisXPlatformResult<never>> {
    return { ok: false, error: CURRENT_CONNECTION_UNAVAILABLE }
  }
}

export interface CordisXPlatformProjection {
  readonly hostId: string
  readonly hostName: string
  readonly snapshotId?: string
  readonly models?: readonly CordisXModelDescriptor[]
  readonly sessions?: readonly CordisXSessionSummary[]
  readonly sessionContents?: readonly CordisXSessionProjection[]
}

export interface CordisXPlatformProjectionSource {
  getSnapshot(): CordisXPlatformProjection
}

export class ProjectionPlatformAdapter implements CordisXPlatformAdapter {
  constructor(private readonly source: CordisXPlatformProjectionSource) {}

  status(): CordisXPlatformAdapterStatus {
    const snapshot = this.source.getSnapshot()
    const supported: CordisXPlatformCapability[] = []
    if (snapshot.models !== undefined) supported.push('models.read')
    if (snapshot.sessions !== undefined) supported.push('tasks.catalog.read')
    if (snapshot.sessionContents !== undefined) supported.push('tasks.content.read')
    return {
      hostId: snapshot.hostId,
      hostName: snapshot.hostName,
      mode: 'read-only',
      supportedCapabilities: supported,
      diagnostics: [],
      secondConnectionCreated: false,
      rawBridgeExposed: false,
    }
  }

  async listModels(input: CordisXModelsListInput): Promise<CordisXPlatformResult<CordisXModelPage>> {
    const models = this.source.getSnapshot().models
    if (models === undefined) return failure('adapter-unavailable', 'The current model projection is unavailable')
    const providerIds = input.providerIds ?? []
    return {
      ok: true,
      value: {
        contract: 'cordisx.platform-model-page/v1',
        schemaVersion: 1,
        providerIds: copy(providerIds),
        models: copy(models.filter(item => providerIds.length === 0 || providerIds.includes(item.ref.providerId))),
      },
    }
  }

  async listTasks(input: CordisXTasksListInput): Promise<CordisXPlatformResult<CordisXSessionPage>> {
    const snapshot = this.source.getSnapshot()
    const sessions = snapshot.sessions
    if (sessions === undefined) {
      return failure('adapter-unavailable', 'The complete session catalog projection is unavailable')
    }
    if (input.cursor !== undefined) {
      return failure('invalid-request', 'The projection adapter does not support continuation cursors')
    }
    const providerIds = input.providerIds ?? []
    const limit = input.limit ?? 100
    const filtered = sessions.filter(item => {
      return (providerIds.length === 0 || providerIds.includes(item.ref.providerId))
        && (input.cwd === undefined || normalizedPath(item.cwd) === normalizedPath(input.cwd))
        && (input.searchTerm === undefined
          || `${item.title ?? ''}\n${item.cwd}`.toLocaleLowerCase().includes(input.searchTerm.toLocaleLowerCase()))
    }).slice(0, limit)
    return {
      ok: true,
      value: {
        contract: 'cordisx.platform-session-page/v1',
        schemaVersion: 1,
        query: {
          ...(input.providerIds === undefined ? {} : { providerIds: copy(input.providerIds) }),
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.searchTerm === undefined ? {} : { searchTerm: input.searchTerm }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        },
        snapshotId: snapshot.snapshotId ?? `projection:${snapshot.hostId}`,
        sessions: copy(filtered),
      },
    }
  }

  async readTask(input: CordisXTaskReadInput): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
    const contents = this.source.getSnapshot().sessionContents
    if (contents === undefined) {
      return failure('adapter-unavailable', 'The complete session content projection is unavailable')
    }
    const session = contents.find(item => {
      return item.ref.providerId === input.session.providerId
        && item.ref.remoteSessionId === input.session.remoteSessionId
    })
    return session === undefined
      ? failure(
        'task-not-found',
        `Session ${input.session.remoteSessionId} was not found for provider ${input.session.providerId}`,
      )
      : { ok: true, value: copy(session) }
  }

  async createTask(): Promise<CordisXPlatformResult<never>> {
    return failure('adapter-read-only', 'The current Platform adapter is read-only')
  }
  async controlTask(): Promise<CordisXPlatformResult<never>> {
    return failure('adapter-read-only', 'The current Platform adapter is read-only')
  }
  async submitTurn(): Promise<CordisXPlatformResult<never>> {
    return failure('adapter-read-only', 'The current Platform adapter is read-only')
  }
  async controlTurn(): Promise<CordisXPlatformResult<never>> {
    return failure('adapter-read-only', 'The current Platform adapter is read-only')
  }
}
