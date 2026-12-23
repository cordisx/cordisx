import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import {
  HOST_EXECUTION_CONFIG_NAMESPACE,
  type HostExecutionConfig,
  resolveLayeredConfig,
} from '../config/layered-config.js'
import { PlatformConfigLayerStore } from '../config/layered-config-store.js'
import {
  type ControlPlaneRuntimeIdV1,
  type ControlPlaneTaskDetailV1,
  type ControlPlaneTaskSummaryV1,
  isControlPlaneRuntimeId,
} from '../control-plane/contracts.js'
import type { ControlPlaneService } from '../control-plane/service.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'

const SAFE_PROFILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const DEFAULT_SETTLE_DELAY_MS = 3500
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2500
const DEFAULT_LIST_LIMIT = 200
const DEFAULT_RECENT_PROBE_LIMIT = 15
const DEFAULT_RECENT_PROBE_WINDOW_MS = 6 * 60 * 60 * 1000
const PROBE_CONCURRENCY = 4
const SYNTHETIC_CODEX_OFFSET_TURN_PATTERN = /^turn-\d+$/u
const CHECKPOINT_REASON = 'host-restart' as const

function isRemoteMeshProviderId(providerId: string): boolean {
  return providerId.startsWith('mesh:')
}

export interface RestartResumeCheckpointEntryV1 {
  readonly providerId: string
  readonly sessionId: string
  readonly runtime: ControlPlaneRuntimeIdV1
  readonly interruptedTurnId: string
  readonly interruptedAt: string
  readonly expiresAt: string
  readonly attemptCount: number
  readonly reason: typeof CHECKPOINT_REASON
  readonly sourceGeneration: string
}

export interface RestartResumeAttemptHistoryEntryV1 {
  readonly providerId: string
  readonly sessionId: string
  readonly attemptCount: number
  readonly expiresAt: string
  readonly lastAttemptAt: string
}

export interface RestartResumeCheckpointFileV1 {
  readonly version: 1
  readonly createdAt: string
  readonly sourceGeneration: string
  readonly entries: readonly RestartResumeCheckpointEntryV1[]
  readonly attemptHistory: readonly RestartResumeAttemptHistoryEntryV1[]
}

export type RestartAutoResumeControlPlane = Pick<ControlPlaneService, 'listTasks' | 'getTask' | 'sendTask'>

export interface RestartAutoResumeControllerOptions {
  readonly homeDir: string
  readonly profileId: string
  readonly generation: string
  readonly controlPlane: RestartAutoResumeControlPlane
  readonly getRealtimeHub?: (() => Pick<SessionRealtimeHub, 'subscribeStatus'> | undefined) | undefined
  readonly getLocalProviderIds?: (() => readonly string[] | undefined) | undefined
  readonly recentProbeLimit?: number | undefined
  readonly recentProbeWindowMs?: number | undefined
  readonly readPendingQuestions?:
    | (
      (ref: { readonly providerId: string; readonly sessionId: string }) => Promise<boolean>
    )
    | undefined
  readonly settleDelayMs?: number | undefined
  readonly shutdownTimeoutMs?: number | undefined
  readonly now?: (() => number) | undefined
  readonly diagnostic?: ((event: Record<string, unknown>) => void) | undefined
}

export interface RestartAutoResumeController {
  readonly checkpointPath: string
  captureBeforeShutdown(): Promise<void>
  schedulePostRestartResume(): void
  cancelScheduledResume(): void
}

function sessionKey(providerId: string, sessionId: string): string {
  return `${providerId}\u0000${sessionId}`
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function asValidIsoTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function asNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

/** Validate `profileId` and resolve `<homeDir>/state/restart-resume/<safeProfileId>.json`. */
export function resolveRestartResumeCheckpointPath(homeDir: string, profileId: string): string {
  if (
    !SAFE_PROFILE_ID_PATTERN.test(profileId)
    || profileId === '.'
    || profileId === '..'
    || profileId.includes('..')
  ) {
    throw new Error(`Invalid profileId for restart auto-resume checkpoint: ${profileId}`)
  }
  const rootDir = path.resolve(homeDir, 'state', 'restart-resume')
  const filePath = path.resolve(rootDir, `${profileId}.json`)
  const rootWithSep = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`
  if (!filePath.startsWith(rootWithSep)) {
    throw new Error(`Path traversal rejected for profileId: ${profileId}`)
  }
  return filePath
}

async function assertNoSymlinkSegments(
  homeDir: string,
  segments: readonly string[],
  options: { readonly createDirs?: boolean } = {},
): Promise<string> {
  let current = path.resolve(homeDir)
  for (const segment of segments) {
    current = path.join(current, segment)
    try {
      const stats = await lstat(current)
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(`Refusing non-directory or symlink path for restart auto-resume: ${current}`)
      }
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) throw error
      if (!options.createDirs) return current
      await mkdir(current, { mode: 0o700 })
      const created = await lstat(current)
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(`Refusing non-directory or symlink path for restart auto-resume: ${current}`)
      }
    }
  }
  return current
}

async function assertFileNotSymlink(filePath: string): Promise<boolean> {
  try {
    const stats = await lstat(filePath)
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Refusing symlink or non-file restart auto-resume checkpoint: ${filePath}`)
    }
    return true
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false
    throw error
  }
}

async function removeCheckpointSafely(homeDir: string, filePath: string): Promise<void> {
  await assertNoSymlinkSegments(homeDir, ['state', 'restart-resume'])
  const exists = await assertFileNotSymlink(filePath)
  if (!exists) return
  try {
    await unlink(filePath)
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) throw error
  }
}

async function writeCheckpointAtomic(
  homeDir: string,
  filePath: string,
  payload: RestartResumeCheckpointFileV1,
): Promise<void> {
  await assertNoSymlinkSegments(homeDir, ['state', 'restart-resume'], { createDirs: true })
  await assertFileNotSymlink(filePath)
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  const openFlags = fsConstants.O_WRONLY
    | fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  const serialized = `${JSON.stringify(payload, null, 2)}\n`
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(tmpPath, openFlags, 0o600)
    await handle.writeFile(serialized, 'utf8')
    await handle.chmod(0o600)
    await handle.close()
    handle = undefined
    await chmod(tmpPath, 0o600)
    await assertFileNotSymlink(filePath)
    await rename(tmpPath, filePath)
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

function parseEntry(raw: unknown): RestartResumeCheckpointEntryV1 | undefined {
  const obj = asObject(raw)
  if (!obj) return undefined
  const providerId = asNonEmptyString(obj.providerId)
  const sessionId = asNonEmptyString(obj.sessionId)
  const runtime = obj.runtime
  const interruptedTurnId = asNonEmptyString(obj.interruptedTurnId)
  const interruptedAt = asNonEmptyString(obj.interruptedAt)
  const expiresAt = asNonEmptyString(obj.expiresAt)
  const attemptCount = asNonNegativeInteger(obj.attemptCount)
  const sourceGeneration = asNonEmptyString(obj.sourceGeneration)
  if (
    !providerId
    || !sessionId
    || typeof runtime !== 'string'
    || !isControlPlaneRuntimeId(runtime)
    || !interruptedTurnId
    || !interruptedAt
    || asValidIsoTimestamp(interruptedAt) === undefined
    || !expiresAt
    || asValidIsoTimestamp(expiresAt) === undefined
    || attemptCount === undefined
    || obj.reason !== CHECKPOINT_REASON
    || !sourceGeneration
  ) {
    return undefined
  }
  return {
    providerId,
    sessionId,
    runtime,
    interruptedTurnId,
    interruptedAt,
    expiresAt,
    attemptCount,
    reason: CHECKPOINT_REASON,
    sourceGeneration,
  }
}

function parseAttemptHistoryEntry(raw: unknown): RestartResumeAttemptHistoryEntryV1 | undefined {
  const obj = asObject(raw)
  if (!obj) return undefined
  const providerId = asNonEmptyString(obj.providerId)
  const sessionId = asNonEmptyString(obj.sessionId)
  const attemptCount = asNonNegativeInteger(obj.attemptCount)
  const expiresAt = asNonEmptyString(obj.expiresAt)
  const lastAttemptAt = asNonEmptyString(obj.lastAttemptAt)
  if (
    !providerId
    || !sessionId
    || attemptCount === undefined
    || !expiresAt
    || asValidIsoTimestamp(expiresAt) === undefined
    || !lastAttemptAt
    || asValidIsoTimestamp(lastAttemptAt) === undefined
  ) {
    return undefined
  }
  return {
    providerId,
    sessionId,
    attemptCount,
    expiresAt,
    lastAttemptAt,
  }
}

async function readCheckpointFile(
  homeDir: string,
  filePath: string,
): Promise<RestartResumeCheckpointFileV1 | undefined> {
  await assertNoSymlinkSegments(homeDir, ['state', 'restart-resume'])
  const exists = await assertFileNotSymlink(filePath)
  if (!exists) return undefined
  const raw = await readFile(filePath, 'utf8')
  const parsed = asObject(JSON.parse(raw) as unknown)
  if (!parsed || parsed.version !== 1) return undefined
  const createdAt = asNonEmptyString(parsed.createdAt)
  const sourceGeneration = asNonEmptyString(parsed.sourceGeneration)
  if (!createdAt || !sourceGeneration) return undefined
  const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : []
  const rawHistory = Array.isArray(parsed.attemptHistory) ? parsed.attemptHistory : []
  const entries: RestartResumeCheckpointEntryV1[] = []
  for (const item of rawEntries) {
    const entry = parseEntry(item)
    if (entry) entries.push(entry)
  }
  const attemptHistory: RestartResumeAttemptHistoryEntryV1[] = []
  for (const item of rawHistory) {
    const historyEntry = parseAttemptHistoryEntry(item)
    if (historyEntry) attemptHistory.push(historyEntry)
  }
  return {
    version: 1,
    createdAt,
    sourceGeneration,
    entries,
    attemptHistory,
  }
}

async function readHostExecutionConfig(
  homeDir: string,
  diagnostic: ((event: Record<string, unknown>) => void) | undefined,
): Promise<HostExecutionConfig> {
  try {
    const platformStore = new PlatformConfigLayerStore(homeDir)
    const platform = await platformStore.read({ namespace: HOST_EXECUTION_CONFIG_NAMESPACE.namespace })
    const resolved = resolveLayeredConfig<HostExecutionConfig>({
      spec: HOST_EXECUTION_CONFIG_NAMESPACE,
      ...(platform ? { platform } : {}),
    })
    return resolved.effective
  } catch (error) {
    diagnostic?.({
      event: 'restart-auto-resume-config-error',
      message: error instanceof Error ? error.message : String(error),
    })
    return resolveLayeredConfig<HostExecutionConfig>({ spec: HOST_EXECUTION_CONFIG_NAMESPACE }).effective
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const bounded = Math.max(1, Math.floor(timeoutMs))
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${bounded}ms`))
        }, bounded)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

interface RealtimeStatusSnapshot {
  readonly providerId: string
  readonly sessionId: string
  readonly status: string
}

function snapshotRealtimeStatuses(
  hub: Pick<SessionRealtimeHub, 'subscribeStatus'> | undefined,
): Map<string, RealtimeStatusSnapshot> {
  const statuses = new Map<string, RealtimeStatusSnapshot>()
  if (!hub) return statuses
  let handle: ReturnType<SessionRealtimeHub['subscribeStatus']> | undefined
  try {
    handle = hub.subscribeStatus(() => {})
    for (const item of handle.replay) {
      if (item.event.kind === 'session-status') {
        statuses.set(sessionKey(item.event.providerId, item.event.sessionId), {
          providerId: item.event.providerId,
          sessionId: item.event.sessionId,
          status: item.event.status,
        })
      }
    }
  } finally {
    handle?.unsubscribe()
  }
  return statuses
}

function pruneAttemptHistory(
  history: readonly RestartResumeAttemptHistoryEntryV1[],
  nowMs: number,
): Map<string, RestartResumeAttemptHistoryEntryV1> {
  const map = new Map<string, RestartResumeAttemptHistoryEntryV1>()
  for (const item of history) {
    const expiresAtMs = asValidIsoTimestamp(item.expiresAt)
    if (expiresAtMs === undefined || expiresAtMs <= nowMs) continue
    const key = sessionKey(item.providerId, item.sessionId)
    const existing = map.get(key)
    if (!existing || item.attemptCount >= existing.attemptCount) {
      map.set(key, item)
    }
  }
  return map
}

function isIgnorableTrailingCodexOffsetTurn(
  task: ControlPlaneTaskDetailV1,
  entry: RestartResumeCheckpointEntryV1,
  turn: ControlPlaneTaskDetailV1['turns'][number],
): boolean {
  if (task.runtimeId !== 'codex') return false
  if (SYNTHETIC_CODEX_OFFSET_TURN_PATTERN.test(entry.interruptedTurnId)) return false
  if (!SYNTHETIC_CODEX_OFFSET_TURN_PATTERN.test(turn.id)) return false
  if (turn.state !== 'completed') return false
  const interruptedAtMs = asValidIsoTimestamp(entry.interruptedAt)
  const turnStartedAtMs = asValidIsoTimestamp((turn as { readonly startedAt?: unknown }).startedAt)
  if (interruptedAtMs !== undefined && turnStartedAtMs !== undefined && turnStartedAtMs > interruptedAtMs) {
    return false
  }
  return true
}

function isTaskEligibleForResume(
  task: ControlPlaneTaskDetailV1,
  entry: RestartResumeCheckpointEntryV1,
  realtimeStatus: string | undefined,
): { readonly eligible: true } | { readonly eligible: false; readonly reason: string } {
  if (task.state !== 'active') {
    return { eligible: false, reason: `state-${task.state}` }
  }
  if (realtimeStatus === 'awaiting-approval') {
    return { eligible: false, reason: 'awaiting-approval' }
  }
  if (realtimeStatus === 'running') {
    return { eligible: false, reason: 'realtime-running' }
  }
  if (task.turnState === 'in-progress' || task.turns.some(turn => turn.state === 'in-progress')) {
    return { eligible: false, reason: 'turn-in-progress' }
  }
  if (task.turns.length > 0) {
    const interruptedIndex = task.turns.findIndex(turn => turn.id === entry.interruptedTurnId)
    if (interruptedIndex === -1) {
      return task.turns[task.turns.length - 1]!.state === 'completed'
        ? { eligible: false, reason: 'latest-turn-completed' }
        : { eligible: false, reason: 'interrupted-turn-missing' }
    }
    if (task.turns[interruptedIndex]!.state === 'completed') {
      return { eligible: false, reason: 'latest-turn-completed' }
    }
    const trailingTurns = task.turns
      .slice(interruptedIndex + 1)
      .filter(turn => !isIgnorableTrailingCodexOffsetTurn(task, entry, turn))
    if (trailingTurns.length > 0) {
      return trailingTurns[trailingTurns.length - 1]!.state === 'completed'
        ? { eligible: false, reason: 'latest-turn-completed' }
        : { eligible: false, reason: 'newer-turn-exists' }
    }
  }
  return { eligible: true }
}

function buildRestartResumeMessage(entry: RestartResumeCheckpointEntryV1): string {
  return [
    `[host-restart] This task was interrupted by a Host restart at ${entry.interruptedAt} (turn ${entry.interruptedTurnId}).`,
    'Check the current workspace state and prior progress, then continue without repeating completed work or expanding permissions.',
  ].join(' ')
}

function hasSummaryActiveTurn(summary: ControlPlaneTaskSummaryV1): string | undefined {
  if (summary.turnState !== 'in-progress') return undefined
  return asNonEmptyString(summary.activeTurnId)
}

export function createRestartAutoResumeController(
  options: RestartAutoResumeControllerOptions,
): RestartAutoResumeController {
  const checkpointPath = resolveRestartResumeCheckpointPath(options.homeDir, options.profileId)
  const settleDelayMs = options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
  const recentProbeLimit = Math.max(0, options.recentProbeLimit ?? DEFAULT_RECENT_PROBE_LIMIT)
  const recentProbeWindowMs = Math.max(0, options.recentProbeWindowMs ?? DEFAULT_RECENT_PROBE_WINDOW_MS)
  const now = options.now ?? Date.now
  const diagnostic = options.diagnostic
  let scheduledTimer: ReturnType<typeof setTimeout> | undefined
  let cancelled = false

  function remainingMs(deadlineMs: number): number {
    return Math.max(0, deadlineMs - now())
  }

  async function captureBeforeShutdown(): Promise<void> {
    const config = await readHostExecutionConfig(options.homeDir, diagnostic)
    if (config.restartAutoResumeEnabled !== true) {
      await removeCheckpointSafely(options.homeDir, checkpointPath).catch(error => {
        diagnostic?.({
          event: 'restart-auto-resume-clear-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      })
      return
    }

    const nowMs = now()
    const nowIso = new Date(nowMs).toISOString()
    const ttlMs = config.restartAutoResumeTtlMinutes * 60_000
    const expiresAt = new Date(nowMs + ttlMs).toISOString()
    const deadlineMs = nowMs + shutdownTimeoutMs

    let existingHistory = new Map<string, RestartResumeAttemptHistoryEntryV1>()
    try {
      const prior = await readCheckpointFile(options.homeDir, checkpointPath)
      if (prior) {
        existingHistory = pruneAttemptHistory(prior.attemptHistory, nowMs)
      }
    } catch (error) {
      diagnostic?.({
        event: 'restart-auto-resume-read-failed',
        message: error instanceof Error ? error.message : String(error),
      })
      return
    }

    const rawLocalIds = options.getLocalProviderIds?.()
    const uniqueLocalIds = rawLocalIds
      ? [...new Set(rawLocalIds.map(id => id.trim()).filter(id => id.length > 0 && !isRemoteMeshProviderId(id)))]
      : []

    let listTasksResult: Awaited<ReturnType<RestartAutoResumeControlPlane['listTasks']>>
    let aidenTasksResult: Awaited<ReturnType<RestartAutoResumeControlPlane['listTasks']>> | undefined
    try {
      const budget = remainingMs(deadlineMs)
      if (budget <= 0) throw new Error('shutdown capture budget exhausted')
      if (uniqueLocalIds.length > 0) {
        const primaryPromise = withTimeout(
          options.controlPlane.listTasks({ providerIds: uniqueLocalIds, limit: DEFAULT_LIST_LIMIT }),
          budget,
          'restart-auto-resume listTasks',
        )
        const aidenPromise = uniqueLocalIds.includes('aiden')
          ? Promise.resolve(undefined)
          : withTimeout(
            options.controlPlane.listTasks({ runtimeId: 'aiden', providerIds: ['aiden'], limit: 50 }),
            budget,
            'restart-auto-resume listTasks aiden',
          ).catch(() => undefined)
        ;[listTasksResult, aidenTasksResult] = await Promise.all([primaryPromise, aidenPromise])
      } else {
        listTasksResult = await withTimeout(
          options.controlPlane.listTasks({ limit: DEFAULT_LIST_LIMIT }),
          budget,
          'restart-auto-resume listTasks',
        )
      }
    } catch (error) {
      diagnostic?.({
        event: 'restart-auto-resume-capture-failed',
        message: error instanceof Error ? error.message : String(error),
      })
      return
    }
    if (!listTasksResult.ok) {
      diagnostic?.({
        event: 'restart-auto-resume-capture-failed',
        code: listTasksResult.error.code,
        message: listTasksResult.error.message,
      })
      return
    }

    const mergedSummaries: ControlPlaneTaskSummaryV1[] = [...listTasksResult.tasks]
    if (aidenTasksResult?.ok) mergedSummaries.push(...aidenTasksResult.tasks)

    const realtimeStatuses = snapshotRealtimeStatuses(options.getRealtimeHub?.())
    const entries: RestartResumeCheckpointEntryV1[] = []
    const seen = new Set<string>()
    const highPriorityProbes: { providerId: string; sessionId: string; priorAttemptCount: number }[] = []
    const recentFallbackProbes: { providerId: string; sessionId: string; priorAttemptCount: number }[] = []

    for (const summary of mergedSummaries) {
      if (summary.state !== 'active' || isRemoteMeshProviderId(summary.providerId)) continue
      const key = sessionKey(summary.providerId, summary.sessionId)
      if (seen.has(key)) continue
      seen.add(key)

      const realtimeStatus = realtimeStatuses.get(key)?.status
      if (realtimeStatus === 'awaiting-approval') continue

      const priorAttemptCount = existingHistory.get(key)?.attemptCount ?? 0
      if (priorAttemptCount >= config.restartAutoResumeMaxAttempts) continue

      const interruptedTurnId = hasSummaryActiveTurn(summary)
      if (interruptedTurnId) {
        if (options.readPendingQuestions && summary.runtimeId !== 'aiden') {
          const budget = remainingMs(deadlineMs)
          if (budget <= 0) break
          try {
            const hasPendingQuestions = await withTimeout(
              options.readPendingQuestions({
                providerId: summary.providerId,
                sessionId: summary.sessionId,
              }),
              budget,
              'restart-auto-resume readPendingQuestions',
            )
            if (hasPendingQuestions) continue
          } catch {
            continue
          }
        }
        entries.push({
          providerId: summary.providerId,
          sessionId: summary.sessionId,
          runtime: summary.runtimeId,
          interruptedTurnId,
          interruptedAt: nowIso,
          expiresAt,
          attemptCount: priorAttemptCount,
          reason: CHECKPOINT_REASON,
          sourceGeneration: options.generation,
        })
        continue
      }

      if (summary.turnState !== undefined) continue

      if (realtimeStatus === 'running') {
        highPriorityProbes.push({
          providerId: summary.providerId,
          sessionId: summary.sessionId,
          priorAttemptCount,
        })
        continue
      }

      if (realtimeStatus === undefined && recentFallbackProbes.length < recentProbeLimit) {
        const updatedAtMs = asValidIsoTimestamp(summary.updatedAt)
        if (updatedAtMs === undefined || nowMs - updatedAtMs <= recentProbeWindowMs) {
          recentFallbackProbes.push({
            providerId: summary.providerId,
            sessionId: summary.sessionId,
            priorAttemptCount,
          })
        }
      }
    }

    for (const [key, rt] of realtimeStatuses) {
      if (rt.status !== 'running' || isRemoteMeshProviderId(rt.providerId) || seen.has(key)) continue
      seen.add(key)
      const priorAttemptCount = existingHistory.get(key)?.attemptCount ?? 0
      if (priorAttemptCount >= config.restartAutoResumeMaxAttempts) continue
      highPriorityProbes.push({
        providerId: rt.providerId,
        sessionId: rt.sessionId,
        priorAttemptCount,
      })
    }

    const allProbes = [...highPriorityProbes, ...recentFallbackProbes]
    for (let offset = 0; offset < allProbes.length; offset += PROBE_CONCURRENCY) {
      if (remainingMs(deadlineMs) <= 0) break
      const chunk = allProbes.slice(offset, offset + PROBE_CONCURRENCY)
      const probed = await Promise.all(chunk.map(async candidate => {
        const budget = remainingMs(deadlineMs)
        if (budget <= 0) return undefined
        try {
          const detail = await withTimeout(
            options.controlPlane.getTask({
              providerId: candidate.providerId,
              sessionId: candidate.sessionId,
            }),
            budget,
            'restart-auto-resume getTask',
          )
          if (!detail.ok || detail.task.state !== 'active' || detail.task.turnState !== 'in-progress') {
            return undefined
          }
          const interruptedTurnId = asNonEmptyString(detail.task.activeTurnId)
          if (!interruptedTurnId) return undefined
          if (options.readPendingQuestions && detail.task.runtimeId !== 'aiden') {
            const qBudget = remainingMs(deadlineMs)
            if (qBudget <= 0) return undefined
            const hasPendingQuestions = await withTimeout(
              options.readPendingQuestions({
                providerId: candidate.providerId,
                sessionId: candidate.sessionId,
              }),
              qBudget,
              'restart-auto-resume readPendingQuestions',
            )
            if (hasPendingQuestions) return undefined
          }
          return {
            providerId: candidate.providerId,
            sessionId: candidate.sessionId,
            runtime: detail.task.runtimeId,
            interruptedTurnId,
            interruptedAt: nowIso,
            expiresAt,
            attemptCount: candidate.priorAttemptCount,
            reason: CHECKPOINT_REASON,
            sourceGeneration: options.generation,
          } satisfies RestartResumeCheckpointEntryV1
        } catch {
          return undefined
        }
      }))
      for (const entry of probed) {
        if (entry) entries.push(entry)
      }
    }

    const attemptHistory = [...existingHistory.values()]
    try {
      if (entries.length === 0 && attemptHistory.length === 0) {
        await removeCheckpointSafely(options.homeDir, checkpointPath)
        return
      }
      await writeCheckpointAtomic(options.homeDir, checkpointPath, {
        version: 1,
        createdAt: nowIso,
        sourceGeneration: options.generation,
        entries,
        attemptHistory,
      })
      diagnostic?.({
        event: 'restart-auto-resume-captured',
        count: entries.length,
        historyCount: attemptHistory.length,
      })
    } catch (error) {
      diagnostic?.({
        event: 'restart-auto-resume-write-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function runScheduledResume(): Promise<void> {
    if (cancelled) return
    const config = await readHostExecutionConfig(options.homeDir, diagnostic)
    if (cancelled) return
    if (config.restartAutoResumeEnabled !== true) {
      await removeCheckpointSafely(options.homeDir, checkpointPath).catch(() => undefined)
      return
    }

    const nowMs = now()
    const nowIso = new Date(nowMs).toISOString()
    const ttlMs = config.restartAutoResumeTtlMinutes * 60_000

    let checkpoint: RestartResumeCheckpointFileV1 | undefined
    try {
      checkpoint = await readCheckpointFile(options.homeDir, checkpointPath)
    } catch (error) {
      diagnostic?.({
        event: 'restart-auto-resume-read-failed',
        message: error instanceof Error ? error.message : String(error),
      })
      return
    }
    if (!checkpoint || cancelled) return

    const historyMap = pruneAttemptHistory(checkpoint.attemptHistory, nowMs)
    const eligibleEntries: RestartResumeCheckpointEntryV1[] = []
    const seen = new Set<string>()

    for (const entry of checkpoint.entries) {
      if (isRemoteMeshProviderId(entry.providerId)) {
        diagnostic?.({
          event: 'restart-auto-resume-skipped',
          sessionId: entry.sessionId,
          reason: 'remote-mesh-provider',
        })
        continue
      }
      const expiresAtMs = asValidIsoTimestamp(entry.expiresAt)
      if (expiresAtMs === undefined || expiresAtMs <= nowMs) continue
      const key = sessionKey(entry.providerId, entry.sessionId)
      if (seen.has(key)) continue
      seen.add(key)

      const priorHistoryCount = historyMap.get(key)?.attemptCount ?? 0
      const effectiveAttempts = Math.max(priorHistoryCount, entry.attemptCount)
      if (effectiveAttempts >= config.restartAutoResumeMaxAttempts) continue

      const nextAttemptCount = effectiveAttempts + 1
      historyMap.set(key, {
        providerId: entry.providerId,
        sessionId: entry.sessionId,
        attemptCount: nextAttemptCount,
        expiresAt: new Date(nowMs + ttlMs).toISOString(),
        lastAttemptAt: nowIso,
      })
      eligibleEntries.push({ ...entry, attemptCount: effectiveAttempts })
    }

    // Consume and clear the checkpoint entries BEFORE dispatching any turns.
    const nextHistory = [...historyMap.values()]
    try {
      if (nextHistory.length === 0) {
        await removeCheckpointSafely(options.homeDir, checkpointPath)
      } else {
        await writeCheckpointAtomic(options.homeDir, checkpointPath, {
          version: 1,
          createdAt: nowIso,
          sourceGeneration: options.generation,
          entries: [],
          attemptHistory: nextHistory,
        })
      }
    } catch (error) {
      diagnostic?.({
        event: 'restart-auto-resume-consume-failed',
        message: error instanceof Error ? error.message : String(error),
      })
      return
    }

    if (eligibleEntries.length === 0 || cancelled) return

    const realtimeStatuses = snapshotRealtimeStatuses(options.getRealtimeHub?.())
    for (const entry of eligibleEntries) {
      if (cancelled) return
      let detail: Awaited<ReturnType<RestartAutoResumeControlPlane['getTask']>>
      try {
        detail = await options.controlPlane.getTask({
          providerId: entry.providerId,
          sessionId: entry.sessionId,
        })
      } catch (error) {
        diagnostic?.({
          event: 'restart-auto-resume-skipped',
          sessionId: entry.sessionId,
          reason: 'get-task-error',
          message: error instanceof Error ? error.message : String(error),
        })
        continue
      }
      if (!detail.ok) {
        diagnostic?.({
          event: 'restart-auto-resume-skipped',
          sessionId: entry.sessionId,
          reason: detail.error.code,
        })
        continue
      }

      const key = sessionKey(entry.providerId, entry.sessionId)
      const check = isTaskEligibleForResume(detail.task, entry, realtimeStatuses.get(key)?.status)
      if (!check.eligible) {
        diagnostic?.({
          event: 'restart-auto-resume-skipped',
          sessionId: entry.sessionId,
          reason: check.reason,
        })
        continue
      }

      if (options.readPendingQuestions && entry.runtime !== 'aiden') {
        try {
          const hasPendingQuestions = await options.readPendingQuestions({
            providerId: entry.providerId,
            sessionId: entry.sessionId,
          })
          if (hasPendingQuestions) {
            diagnostic?.({
              event: 'restart-auto-resume-skipped',
              sessionId: entry.sessionId,
              reason: 'pending-questions',
            })
            continue
          }
        } catch {
          diagnostic?.({
            event: 'restart-auto-resume-skipped',
            sessionId: entry.sessionId,
            reason: 'pending-questions-check-failed',
          })
          continue
        }
      }

      if (cancelled) return
      const operationId = `cordisx-restart-resume-${options.generation}-${entry.sessionId}`
      try {
        const sent = await options.controlPlane.sendTask({
          providerId: entry.providerId,
          sessionId: entry.sessionId,
          operationId,
          message: buildRestartResumeMessage(entry),
        })
        diagnostic?.({
          event: sent.ok ? 'restart-auto-resume-dispatched' : 'restart-auto-resume-dispatch-failed',
          sessionId: entry.sessionId,
          operationId,
          ...(sent.ok ? { turnId: sent.turnId } : { code: sent.error.code }),
        })
      } catch (error) {
        diagnostic?.({
          event: 'restart-auto-resume-dispatch-failed',
          sessionId: entry.sessionId,
          operationId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  function cancelScheduledResume(): void {
    cancelled = true
    if (scheduledTimer !== undefined) {
      clearTimeout(scheduledTimer)
      scheduledTimer = undefined
    }
  }

  function schedulePostRestartResume(): void {
    if (scheduledTimer !== undefined) {
      clearTimeout(scheduledTimer)
      scheduledTimer = undefined
    }
    cancelled = false
    scheduledTimer = setTimeout(() => {
      scheduledTimer = undefined
      void runScheduledResume().catch(error => {
        diagnostic?.({
          event: 'restart-auto-resume-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      })
    }, Math.max(0, settleDelayMs))
    scheduledTimer.unref?.()
  }

  return {
    checkpointPath,
    captureBeforeShutdown,
    schedulePostRestartResume,
    cancelScheduledResume,
  }
}
