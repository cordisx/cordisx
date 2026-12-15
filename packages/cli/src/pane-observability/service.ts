import {
  type ConfigLayerName,
  DEFAULT_PANE_OBSERVABILITY_CONFIG,
  flattenPaneObservabilityPatch,
  HOST_PANE_OBSERVABILITY_NAMESPACE,
  type LayeredConfigEngine,
  type LayeredConfigResolution,
  PANE_OBSERVABILITY_KEYS,
  type PaneObservabilityConfig,
  unflattenPaneObservabilityConfig,
  validatePlatformLayerMutation,
  validateUserLayerMutation,
} from '../config/layered-config.js'
import {
  createHostLayeredConfigSystem,
  isValidUserConfigAccountId,
  type PlatformConfigLayerStore,
  type UserConfigLayerStore,
} from '../config/layered-config-store.js'
import { PaneActivityStore } from './activity-store.js'
import { PaneRecordingStore, type PaneRecordingStoreOptions } from './recording-store.js'
import { computeDirectoryUsage, resolvePaneObservabilityPaths } from './storage-paths.js'
import type {
  AppendPaneRecordingFrameInput,
  PaneActivityEvent,
  PaneActivityEventInput,
  PaneActivityQuery,
  PaneActivityQueryResult,
  PaneActivitySummary,
  PaneObservabilityStoragePaths,
  PaneObservabilityStorageStats,
  PaneRecordingDetail,
  PaneRecordingManifest,
  StartPaneRecordingInput,
} from './types.js'

export interface PaneObservabilityServiceOptions {
  readonly homeDir: string
  readonly engine?: LayeredConfigEngine | undefined
  readonly platformStore?: PlatformConfigLayerStore | undefined
  readonly userStore?: UserConfigLayerStore | undefined
  readonly activityStore?: PaneActivityStore | undefined
  readonly recordingStore?: PaneRecordingStore | undefined
  readonly recordingStoreOptions?: PaneRecordingStoreOptions | undefined
}

export interface ResolvedPaneObservabilityConfigSnapshot {
  readonly namespace: typeof HOST_PANE_OBSERVABILITY_NAMESPACE
  readonly config: PaneObservabilityConfig
  readonly resolvedStorage: PaneObservabilityStoragePaths
  readonly layers: {
    readonly default: PaneObservabilityConfig
    readonly platform: Readonly<Record<string, unknown>>
    readonly team: Readonly<Record<string, unknown>>
    readonly user: Readonly<Record<string, unknown>>
  }
  readonly provenance: Readonly<Record<string, ConfigLayerName>>
  readonly locked: Readonly<Record<string, boolean>>
  readonly lockedKeys: readonly string[]
}

export interface BrowserCdpObservabilityHooksLike {
  onActivity(event: {
    readonly sessionId: string
    readonly accountId?: string | undefined
    readonly conversationId?: string | undefined
    readonly paneId: string
    readonly paneType: string
    readonly targetNodeId?: string | undefined
    readonly action: string
    readonly summary: string
    readonly url?: string | undefined
    readonly targetLabel?: string | undefined
    readonly selector?: string | undefined
    readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    readonly metadata?: Readonly<Record<string, unknown>> | undefined
  }): Promise<void>
  onFrame(input: {
    readonly sessionId: string
    readonly accountId?: string | undefined
    readonly paneId: string
    readonly paneType: string
    readonly frame: {
      readonly data?: string | undefined
      readonly dataBase64?: string | undefined
      readonly format?: 'jpeg' | 'webp' | 'png' | undefined
    }
  }): Promise<void>
}

/**
 * Unified server-side service for layered `host.pane-observability` configuration,
 * AI-queryable UI/sidebar activity journaling, and configurable screen recording sessions.
 */
export class PaneObservabilityService {
  readonly homeDir: string
  readonly engine: LayeredConfigEngine
  readonly platformStore: PlatformConfigLayerStore
  readonly userStore: UserConfigLayerStore
  readonly activityStore: PaneActivityStore
  readonly recordingStore: PaneRecordingStore
  private readonly lastFrameRecordedAtByPane = new Map<string, number>()

  constructor(options: PaneObservabilityServiceOptions) {
    this.homeDir = options.homeDir
    if (options.engine && options.platformStore && options.userStore) {
      this.engine = options.engine
      this.platformStore = options.platformStore
      this.userStore = options.userStore
    } else {
      const system = createHostLayeredConfigSystem({ homeDir: options.homeDir })
      this.engine = options.engine ?? system.engine
      this.platformStore = options.platformStore ?? system.platformStore
      this.userStore = options.userStore ?? system.userStore
    }
    this.activityStore = options.activityStore ?? new PaneActivityStore()
    this.recordingStore = options.recordingStore ?? new PaneRecordingStore(options.recordingStoreOptions)
  }

  async resolveRawConfig(accountId?: string): Promise<LayeredConfigResolution> {
    const resolved = await this.engine.resolve({
      namespace: HOST_PANE_OBSERVABILITY_NAMESPACE,
      ...(accountId && isValidUserConfigAccountId(accountId) ? { accountId } : {}),
    })
    if (!resolved) {
      throw new Error(`Layered config namespace "${HOST_PANE_OBSERVABILITY_NAMESPACE}" is not registered`)
    }
    return resolved
  }

  async resolveConfig(accountId?: string): Promise<ResolvedPaneObservabilityConfigSnapshot> {
    const raw = await this.resolveRawConfig(accountId)
    const config = unflattenPaneObservabilityConfig(raw.effective)
    const resolvedStorage = resolvePaneObservabilityPaths(this.homeDir, config.storage)
    return Object.freeze({
      namespace: HOST_PANE_OBSERVABILITY_NAMESPACE,
      config,
      resolvedStorage,
      layers: Object.freeze({
        default: DEFAULT_PANE_OBSERVABILITY_CONFIG,
        platform: raw.layers.platform,
        team: raw.layers.team,
        user: raw.layers.user,
      }),
      provenance: raw.provenance,
      locked: raw.locked,
      lockedKeys: raw.lockedKeys,
    })
  }

  async updateUserConfig(
    accountId: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<
    | { readonly ok: true; readonly snapshot: ResolvedPaneObservabilityConfigSnapshot }
    | {
      readonly ok: false
      readonly status: 400 | 403
      readonly error: string
      readonly key?: string
      readonly message: string
    }
  > {
    if (!isValidUserConfigAccountId(accountId)) {
      return { ok: false, status: 400, error: 'INVALID_ACCOUNT_ID', message: 'Invalid account identifier' }
    }
    const spec = this.engine.getNamespaceSpec(HOST_PANE_OBSERVABILITY_NAMESPACE)!
    const current = await this.resolveRawConfig(accountId)
    const flattened = flattenPaneObservabilityPatch(patch)
    const validation = validateUserLayerMutation({ spec, currentResolution: current, values: flattened })
    if (!validation.ok) return validation
    await this.userStore.setUserValues(accountId, HOST_PANE_OBSERVABILITY_NAMESPACE, validation.normalized)
    return { ok: true, snapshot: await this.resolveConfig(accountId) }
  }

  async resetUserConfigKey(accountId: string, key: string): Promise<ResolvedPaneObservabilityConfigSnapshot> {
    if (isValidUserConfigAccountId(accountId)) {
      await this.userStore.deleteUserKey(accountId, HOST_PANE_OBSERVABILITY_NAMESPACE, key)
    }
    return await this.resolveConfig(accountId)
  }

  async resetAllUserConfig(accountId: string): Promise<ResolvedPaneObservabilityConfigSnapshot> {
    if (isValidUserConfigAccountId(accountId)) {
      for (const key of PANE_OBSERVABILITY_KEYS) {
        await this.userStore.deleteUserKey(accountId, HOST_PANE_OBSERVABILITY_NAMESPACE, key)
      }
    }
    return await this.resolveConfig(accountId)
  }

  async updatePlatformConfig(
    input: {
      readonly values?: Readonly<Record<string, unknown>> | undefined
      readonly lockedKeys?: readonly string[] | undefined
      readonly unsetKeys?: readonly string[] | undefined
    },
    accountId?: string,
  ): Promise<
    | { readonly ok: true; readonly snapshot: ResolvedPaneObservabilityConfigSnapshot }
    | {
      readonly ok: false
      readonly status: 400 | 403
      readonly error: string
      readonly key?: string
      readonly message: string
    }
  > {
    const spec = this.engine.getNamespaceSpec(HOST_PANE_OBSERVABILITY_NAMESPACE)!
    let normalizedValues: Readonly<Record<string, unknown>> | undefined
    if (input.values !== undefined) {
      const flattened = flattenPaneObservabilityPatch(input.values)
      const validation = validatePlatformLayerMutation({ spec, values: flattened })
      if (!validation.ok) return validation
      normalizedValues = validation.normalized
    }
    const validKeySet = new Set<string>(PANE_OBSERVABILITY_KEYS)
    if (input.lockedKeys && !input.lockedKeys.every(k => validKeySet.has(k))) {
      return { ok: false, status: 400, error: 'INVALID_CONFIG_KEY', message: 'lockedKeys contains an unknown key' }
    }
    if (input.unsetKeys && !input.unsetKeys.every(k => validKeySet.has(k))) {
      return { ok: false, status: 400, error: 'INVALID_CONFIG_KEY', message: 'unsetKeys contains an unknown key' }
    }
    await this.platformStore.setNamespace(HOST_PANE_OBSERVABILITY_NAMESPACE, {
      ...(normalizedValues !== undefined ? { values: normalizedValues } : {}),
      ...(input.lockedKeys !== undefined ? { lockedKeys: input.lockedKeys } : {}),
      ...(input.unsetKeys !== undefined ? { unsetKeys: input.unsetKeys } : {}),
    })
    return { ok: true, snapshot: await this.resolveConfig(accountId) }
  }

  async recordEvent(
    input: PaneActivityEventInput,
    accountId?: string,
  ): Promise<
    { readonly recorded: true; readonly event: PaneActivityEvent } | {
      readonly recorded: false
      readonly reason: 'disabled' | 'filtered'
    }
  > {
    const effectiveAccount = accountId ?? input.accountId
    const { config, resolvedStorage } = await this.resolveConfig(effectiveAccount)
    const activeRecordingId = input.recordingId ?? this.recordingStore.getActiveRecordingIdForPane(input.paneId)
    return await this.activityStore.record(
      resolvedStorage.logsDir,
      {
        ...input,
        ...(effectiveAccount ? { accountId: effectiveAccount } : {}),
        ...(activeRecordingId ? { recordingId: activeRecordingId } : {}),
      },
      config.activityLog,
    )
  }

  async listEvents(query: PaneActivityQuery = {}, accountId?: string): Promise<PaneActivityQueryResult> {
    const { resolvedStorage } = await this.resolveConfig(accountId)
    return await this.activityStore.query(resolvedStorage.logsDir, query)
  }

  async summarizeEvents(query: PaneActivityQuery = {}, accountId?: string): Promise<PaneActivitySummary> {
    const { resolvedStorage } = await this.resolveConfig(accountId)
    return await this.activityStore.summarize(resolvedStorage.logsDir, query)
  }

  async startRecording(input: StartPaneRecordingInput, accountId?: string): Promise<PaneRecordingManifest> {
    const effectiveAccount = accountId ?? input.accountId
    const { config, resolvedStorage } = await this.resolveConfig(effectiveAccount)
    return await this.recordingStore.start(
      resolvedStorage.recordingsDir,
      { ...input, ...(effectiveAccount ? { accountId: effectiveAccount } : {}) },
      config.recording,
    )
  }

  async appendRecordingFrame(
    recordingId: string,
    input: AppendPaneRecordingFrameInput,
    accountId?: string,
  ): Promise<
    { readonly recording: PaneRecordingManifest; readonly frameIndex: number; readonly autoStopped?: boolean }
  > {
    const { resolvedStorage } = await this.resolveConfig(accountId)
    return await this.recordingStore.appendFrame(resolvedStorage.recordingsDir, recordingId, input)
  }

  async stopRecording(recordingId: string, accountId?: string): Promise<PaneRecordingManifest | undefined> {
    const { resolvedStorage } = await this.resolveConfig(accountId)
    return await this.recordingStore.stop(resolvedStorage.recordingsDir, recordingId)
  }

  async listRecordings(
    filter: {
      readonly conversationId?: string | undefined
      readonly paneId?: string | undefined
      readonly paneType?: string | undefined
      readonly limit?: number | undefined
    } = {},
    accountId?: string,
  ): Promise<readonly PaneRecordingManifest[]> {
    const { resolvedStorage } = await this.resolveConfig(accountId)
    return await this.recordingStore.list(resolvedStorage.recordingsDir, filter)
  }

  async getRecording(recordingId: string, accountId?: string): Promise<PaneRecordingDetail | undefined> {
    const { resolvedStorage } = await this.resolveConfig(accountId)
    return await this.recordingStore.get(resolvedStorage.recordingsDir, recordingId)
  }

  async deleteRecording(recordingId: string, accountId?: string): Promise<boolean> {
    const { resolvedStorage } = await this.resolveConfig(accountId)
    return await this.recordingStore.delete(resolvedStorage.recordingsDir, recordingId)
  }

  async getStorageStats(accountId?: string): Promise<PaneObservabilityStorageStats> {
    const { resolvedStorage } = await this.resolveConfig(accountId)
    const [logsUsage, recordingsUsage, recordings] = await Promise.all([
      computeDirectoryUsage(resolvedStorage.logsDir),
      computeDirectoryUsage(resolvedStorage.recordingsDir),
      this.recordingStore.list(resolvedStorage.recordingsDir, { limit: 200 }),
    ])
    return Object.freeze({
      baseDir: resolvedStorage.baseDir,
      logsDir: resolvedStorage.logsDir,
      recordingsDir: resolvedStorage.recordingsDir,
      logFileCount: logsUsage.fileCount,
      logBytes: logsUsage.totalBytes,
      recordingCount: recordings.length,
      recordingBytes: recordingsUsage.totalBytes,
      totalBytes: logsUsage.totalBytes + recordingsUsage.totalBytes,
    })
  }

  /**
   * Build automatic observability hooks for `@cordisx/plugin-browser-cdp` so user-triggered
   * navigate, click, scroll, insert-text, inspect-point, and screenshot/review actions emit
   * redacted `PaneActivityEvent` records and attach frames to active recordings when enabled.
   */
  createBrowserCdpHooks(): BrowserCdpObservabilityHooksLike {
    let activityQueue: Promise<void> = Promise.resolve()
    return {
      onActivity: event => {
        const capturedTs = new Date().toISOString()
        const task = activityQueue.then(async () => {
          const { config } = await this.resolveConfig(event.accountId).catch(() => ({
            config: DEFAULT_PANE_OBSERVABILITY_CONFIG,
          }))
          let recordingId = this.recordingStore.getActiveRecordingIdForPane(event.paneId)
          if (
            !recordingId
            && config.recording.enabled
            && config.recording.mode === 'auto-on-interact'
            && event.action !== 'session_stop'
          ) {
            const started = await this.startRecording(
              {
                paneId: event.paneId,
                paneType: event.paneType,
                conversationId: event.conversationId,
                targetNodeId: event.targetNodeId,
                accountId: event.accountId,
              },
              event.accountId,
            ).catch(() => undefined)
            recordingId = started?.id
          }
          await this.recordEvent(
            {
              ts: capturedTs,
              conversationId: event.conversationId,
              paneId: event.paneId,
              paneType: event.paneType,
              targetNodeId: event.targetNodeId,
              action: event.action,
              summary: event.summary,
              url: event.url,
              targetLabel: event.targetLabel,
              selector: event.selector,
              bounds: event.bounds,
              recordingId,
              accountId: event.accountId,
              metadata: event.metadata,
            },
            event.accountId,
          ).catch(() => undefined)
          if (event.action === 'session_stop' && recordingId) {
            await this.stopRecording(recordingId, event.accountId).catch(() => undefined)
          }
        })
        activityQueue = task.catch(() => undefined)
        return task
      },
      onFrame: async input => {
        const recordingId = this.recordingStore.getActiveRecordingIdForPane(input.paneId)
        if (!recordingId) return
        const { config } = await this.resolveConfig(input.accountId).catch(() => ({
          config: DEFAULT_PANE_OBSERVABILITY_CONFIG,
        }))
        if (!config.recording.enabled || config.recording.mode === 'off') return
        const minIntervalMs = Math.max(150, Math.floor(1000 / config.recording.fps))
        const nowMs = Date.now()
        const lastMs = this.lastFrameRecordedAtByPane.get(input.paneId) ?? 0
        if (nowMs - lastMs < minIntervalMs) return
        this.lastFrameRecordedAtByPane.set(input.paneId, nowMs)
        const base64 = input.frame.data ?? input.frame.dataBase64
        if (!base64) return
        await this.appendRecordingFrame(
          recordingId,
          {
            dataBase64: base64,
            format: input.frame.format ?? 'jpeg',
          },
          input.accountId,
        ).catch(() => undefined)
      },
    }
  }
}
