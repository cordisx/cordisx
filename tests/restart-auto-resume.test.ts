import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRestartAutoResumeController,
  resolveRestartResumeCheckpointPath,
  type RestartAutoResumeControlPlane,
  type RestartResumeCheckpointFileV1,
} from '../packages/cli/src/cli/restart-auto-resume.js'
import {
  HOST_EXECUTION_CONFIG_NAMESPACE,
  resolveLayeredConfig,
  validateUserLayerMutation,
} from '../packages/cli/src/config/layered-config.js'
import { PlatformConfigLayerStore } from '../packages/cli/src/config/layered-config-store.js'
import type {
  ControlPlaneTaskDetailV1,
  ControlPlaneTaskSummaryV1,
} from '../packages/cli/src/control-plane/contracts.js'

const tempDirs: string[] = []

async function createTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-restart-resume-'))
  tempDirs.push(dir)
  return dir
}

async function configureHostExecution(
  homeDir: string,
  values: Readonly<Record<string, unknown>>,
): Promise<void> {
  const store = new PlatformConfigLayerStore(homeDir)
  await store.setNamespace(HOST_EXECUTION_CONFIG_NAMESPACE.namespace, { values })
}

function makeSummary(overrides: Partial<ControlPlaneTaskSummaryV1> = {}): ControlPlaneTaskSummaryV1 {
  return {
    taskId: 'codex:sess-1',
    runtimeId: 'codex',
    providerId: 'codex',
    sessionId: 'sess-1',
    modelId: 'gpt-5',
    cwd: '/workspace',
    workspace: { kind: 'local', cwd: '/workspace' },
    state: 'active',
    turnState: 'in-progress',
    activeTurnId: 'turn-1',
    ...overrides,
  }
}

function makeDetail(overrides: Partial<ControlPlaneTaskDetailV1> = {}): ControlPlaneTaskDetailV1 {
  return {
    ...makeSummary({ turnState: 'idle', activeTurnId: undefined }),
    connectionState: 'resume-required',
    turns: [{ id: 'turn-1', state: 'interrupted', items: [] }],
    ...overrides,
  }
}

function makeRealtimeHub(statuses: Record<string, 'running' | 'awaiting-approval' | 'idle' | 'error'>) {
  return {
    subscribeStatus: () => ({
      seq: 1,
      replay: Object.entries(statuses).map(([key, status]) => {
        const [providerId, sessionId] = key.split(':')
        return {
          seq: 1,
          event: {
            kind: 'session-status' as const,
            providerId: providerId!,
            sessionId: sessionId!,
            status,
            updatedAt: Date.now(),
          },
        }
      }),
      unsubscribe: vi.fn(),
    }),
  }
}

async function readCheckpointJson(filePath: string): Promise<RestartResumeCheckpointFileV1 | undefined> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as RestartResumeCheckpointFileV1
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw error
  }
}

async function writeRawCheckpoint(filePath: string, data: RestartResumeCheckpointFileV1): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
}

function makeControlPlane(
  overrides: Partial<RestartAutoResumeControlPlane> = {},
): RestartAutoResumeControlPlane {
  return {
    listTasks: vi.fn(async () => ({
      contract: 'cordisx.control-plane.tasks-list/v1' as const,
      schemaVersion: 1 as const,
      ok: true as const,
      tasks: [],
    })),
    getTask: vi.fn(async () => ({
      contract: 'cordisx.control-plane.task-detail/v1' as const,
      schemaVersion: 1 as const,
      ok: true as const,
      task: makeDetail(),
    })),
    sendTask: vi.fn(async input => ({
      contract: 'cordisx.control-plane.task-send/v1' as const,
      schemaVersion: 1 as const,
      ok: true as const,
      operationId: input.operationId,
      status: 'accepted' as const,
      taskId: `${input.providerId ?? 'codex'}:${input.sessionId ?? 'sess-1'}`,
      runtimeId: 'codex' as const,
      providerId: input.providerId ?? 'codex',
      sessionId: input.sessionId ?? 'sess-1',
      turnId: 'turn-resume-1',
    })),
    ...overrides,
  }
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('host.execution layered config namespace', () => {
  it('defaults to disabled with platform-only scope and integer bounds', () => {
    const resolved = resolveLayeredConfig({ spec: HOST_EXECUTION_CONFIG_NAMESPACE })
    expect(resolved.effective).toEqual({
      restartAutoResumeEnabled: false,
      restartAutoResumeTtlMinutes: 15,
      restartAutoResumeMaxAttempts: 2,
    })

    const userOverride = validateUserLayerMutation({
      spec: HOST_EXECUTION_CONFIG_NAMESPACE,
      currentResolution: resolved,
      values: { restartAutoResumeEnabled: true },
    })
    expect(userOverride.ok).toBe(false)
    if (!userOverride.ok) expect(userOverride.error).toBe('PLATFORM_ONLY_KEY')

    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeTtlMinutes!.validate!(1)).toBe(true)
    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeTtlMinutes!.validate!(120)).toBe(true)
    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeTtlMinutes!.validate!(0)).toBe(false)
    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeTtlMinutes!.validate!(121)).toBe(false)
    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeTtlMinutes!.validate!(1.5)).toBe(false)

    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeMaxAttempts!.validate!(1)).toBe(true)
    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeMaxAttempts!.validate!(5)).toBe(true)
    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeMaxAttempts!.validate!(0)).toBe(false)
    expect(HOST_EXECUTION_CONFIG_NAMESPACE.keys.restartAutoResumeMaxAttempts!.validate!(6)).toBe(false)
  })
})

describe('restart auto-resume controller', () => {
  it('is disabled by default and removes stale checkpoint files on shutdown', async () => {
    const homeDir = await createTempHome()
    const checkpointPath = resolveRestartResumeCheckpointPath(homeDir, 'default')
    await writeRawCheckpoint(checkpointPath, {
      version: 1,
      createdAt: new Date(1000).toISOString(),
      sourceGeneration: 'gen-old',
      entries: [
        {
          providerId: 'codex',
          sessionId: 'sess-stale',
          runtime: 'codex',
          interruptedTurnId: 'turn-1',
          interruptedAt: new Date(1000).toISOString(),
          expiresAt: new Date(600_000).toISOString(),
          attemptCount: 0,
          reason: 'host-restart',
          sourceGeneration: 'gen-old',
        },
      ],
      attemptHistory: [],
    })

    const controlPlane = makeControlPlane({
      listTasks: vi.fn(async () => ({
        contract: 'cordisx.control-plane.tasks-list/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        tasks: [makeSummary()],
      })),
    })
    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-1',
      controlPlane,
      now: () => 2000,
    })

    await controller.captureBeforeShutdown()
    expect(await readCheckpointJson(checkpointPath)).toBeUndefined()
    expect(controlPlane.listTasks).not.toHaveBeenCalled()
  })

  it('captures only active in-progress non-approval tasks with non-empty activeTurnId', async () => {
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, {
      restartAutoResumeEnabled: true,
      restartAutoResumeTtlMinutes: 10,
      restartAutoResumeMaxAttempts: 2,
    })

    const controlPlane = makeControlPlane({
      listTasks: vi.fn(async () => ({
        contract: 'cordisx.control-plane.tasks-list/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        tasks: [
          makeSummary({ sessionId: 'sess-eligible', taskId: 'codex:sess-eligible', activeTurnId: 'turn-ok' }),
          makeSummary({
            sessionId: 'sess-no-turn',
            taskId: 'codex:sess-no-turn',
            activeTurnId: '   ',
          }),
          makeSummary({
            sessionId: 'sess-idle',
            taskId: 'codex:sess-idle',
            turnState: 'idle',
            activeTurnId: 'turn-idle',
          }),
          makeSummary({
            sessionId: 'sess-archived',
            taskId: 'codex:sess-archived',
            state: 'archived',
            activeTurnId: 'turn-arch',
          }),
          makeSummary({
            sessionId: 'sess-approval',
            taskId: 'codex:sess-approval',
            activeTurnId: 'turn-app',
          }),
          makeSummary({
            sessionId: 'sess-question',
            taskId: 'codex:sess-question',
            activeTurnId: 'turn-q',
          }),
          makeSummary({
            sessionId: 'sess-platform-running',
            taskId: 'codex:sess-platform-running',
            turnState: undefined,
            activeTurnId: undefined,
          }),
        ],
      })),
      getTask: vi.fn(async lookup => ({
        contract: 'cordisx.control-plane.task-detail/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        task: lookup.sessionId === 'sess-platform-running'
          ? makeDetail({
            sessionId: 'sess-platform-running',
            taskId: 'codex:sess-platform-running',
            turnState: 'in-progress',
            activeTurnId: 'turn-plat-1',
          })
          : makeDetail({ sessionId: lookup.sessionId ?? 'unknown' }),
      })),
    })

    const nowMs = Date.parse('2026-12-23T12:00:00.000Z')
    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-1',
      controlPlane,
      getRealtimeHub: () =>
        makeRealtimeHub({
          'codex:sess-approval': 'awaiting-approval',
          'codex:sess-platform-running': 'running',
        }),
      readPendingQuestions: async ({ sessionId }) => sessionId === 'sess-question',
      now: () => nowMs,
    })

    await controller.captureBeforeShutdown()
    const stats = await lstat(controller.checkpointPath)
    expect(stats.mode & 0o777).toBe(0o600)
    const checkpoint = await readCheckpointJson(controller.checkpointPath)
    expect(checkpoint).toEqual({
      version: 1,
      createdAt: '2026-12-23T12:00:00.000Z',
      sourceGeneration: 'gen-1',
      entries: [
        {
          providerId: 'codex',
          sessionId: 'sess-eligible',
          runtime: 'codex',
          interruptedTurnId: 'turn-ok',
          interruptedAt: '2026-12-23T12:00:00.000Z',
          expiresAt: '2026-12-23T12:10:00.000Z',
          attemptCount: 0,
          reason: 'host-restart',
          sourceGeneration: 'gen-1',
        },
        {
          providerId: 'codex',
          sessionId: 'sess-platform-running',
          runtime: 'codex',
          interruptedTurnId: 'turn-plat-1',
          interruptedAt: '2026-12-23T12:00:00.000Z',
          expiresAt: '2026-12-23T12:10:00.000Z',
          attemptCount: 0,
          reason: 'host-restart',
          sourceGeneration: 'gen-1',
        },
      ],
      attemptHistory: [],
    })
  })

  it('clears checkpoint atomically before dispatching and uses idempotent operationId', async () => {
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, {
      restartAutoResumeEnabled: true,
      restartAutoResumeTtlMinutes: 15,
      restartAutoResumeMaxAttempts: 2,
    })

    const nowMs = Date.parse('2026-12-23T12:00:00.000Z')
    const checkpointPath = resolveRestartResumeCheckpointPath(homeDir, 'default')
    await writeRawCheckpoint(checkpointPath, {
      version: 1,
      createdAt: '2026-12-23T11:59:00.000Z',
      sourceGeneration: 'gen-1',
      entries: [
        {
          providerId: 'codex',
          sessionId: 'sess-1',
          runtime: 'codex',
          interruptedTurnId: 'turn-1',
          interruptedAt: '2026-12-23T11:59:00.000Z',
          expiresAt: '2026-12-23T12:14:00.000Z',
          attemptCount: 0,
          reason: 'host-restart',
          sourceGeneration: 'gen-1',
        },
      ],
      attemptHistory: [],
    })

    let checkpointDuringSend: RestartResumeCheckpointFileV1 | undefined
    const sendTask = vi.fn(async input => {
      checkpointDuringSend = await readCheckpointJson(checkpointPath)
      return {
        contract: 'cordisx.control-plane.task-send/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        operationId: input.operationId,
        status: 'accepted' as const,
        taskId: 'codex:sess-1',
        runtimeId: 'codex' as const,
        providerId: 'codex',
        sessionId: 'sess-1',
        turnId: 'turn-2',
      }
    })
    const controlPlane = makeControlPlane({ sendTask })

    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-2',
      controlPlane,
      settleDelayMs: 10,
      now: () => nowMs,
    })

    controller.schedulePostRestartResume()
    await vi.waitFor(() => {
      expect(sendTask).toHaveBeenCalledTimes(1)
    }, { timeout: 2000 })

    expect(sendTask).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'codex',
      sessionId: 'sess-1',
      operationId: 'cordisx-restart-resume-gen-2-sess-1',
    }))
    expect(sendTask.mock.calls[0]![0].message).toContain('host-restart')
    expect(sendTask.mock.calls[0]![0].message).toContain('2026-12-23T11:59:00.000Z')
    expect(checkpointDuringSend?.entries).toEqual([])
    expect(checkpointDuringSend?.attemptHistory).toHaveLength(1)
    expect(checkpointDuringSend?.attemptHistory[0]?.attemptCount).toBe(1)
  })

  it('skips expired TTL, newer user turns, completed turns, and maxAttempts exhaustion', async () => {
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, {
      restartAutoResumeEnabled: true,
      restartAutoResumeTtlMinutes: 15,
      restartAutoResumeMaxAttempts: 2,
    })

    const nowMs = Date.parse('2026-12-23T12:00:00.000Z')
    const checkpointPath = resolveRestartResumeCheckpointPath(homeDir, 'default')
    await writeRawCheckpoint(checkpointPath, {
      version: 1,
      createdAt: '2026-12-23T11:55:00.000Z',
      sourceGeneration: 'gen-1',
      entries: [
        {
          providerId: 'codex',
          sessionId: 'sess-expired',
          runtime: 'codex',
          interruptedTurnId: 'turn-1',
          interruptedAt: '2026-12-23T11:40:00.000Z',
          expiresAt: '2026-12-23T11:55:00.000Z',
          attemptCount: 0,
          reason: 'host-restart',
          sourceGeneration: 'gen-1',
        },
        {
          providerId: 'codex',
          sessionId: 'sess-maxed',
          runtime: 'codex',
          interruptedTurnId: 'turn-1',
          interruptedAt: '2026-12-23T11:59:00.000Z',
          expiresAt: '2026-12-23T12:14:00.000Z',
          attemptCount: 2,
          reason: 'host-restart',
          sourceGeneration: 'gen-1',
        },
        {
          providerId: 'codex',
          sessionId: 'sess-newer-turn',
          runtime: 'codex',
          interruptedTurnId: 'turn-1',
          interruptedAt: '2026-12-23T11:59:00.000Z',
          expiresAt: '2026-12-23T12:14:00.000Z',
          attemptCount: 0,
          reason: 'host-restart',
          sourceGeneration: 'gen-1',
        },
        {
          providerId: 'codex',
          sessionId: 'sess-completed',
          runtime: 'codex',
          interruptedTurnId: 'turn-1',
          interruptedAt: '2026-12-23T11:59:00.000Z',
          expiresAt: '2026-12-23T12:14:00.000Z',
          attemptCount: 0,
          reason: 'host-restart',
          sourceGeneration: 'gen-1',
        },
      ],
      attemptHistory: [],
    })

    const controlPlane = makeControlPlane({
      getTask: vi.fn(async lookup => {
        if (lookup.sessionId === 'sess-newer-turn') {
          return {
            contract: 'cordisx.control-plane.task-detail/v1' as const,
            schemaVersion: 1 as const,
            ok: true as const,
            task: makeDetail({
              sessionId: 'sess-newer-turn',
              turns: [
                { id: 'turn-1', state: 'interrupted', items: [] },
                { id: 'turn-2', state: 'failed', items: [] },
              ],
            }),
          }
        }
        return {
          contract: 'cordisx.control-plane.task-detail/v1' as const,
          schemaVersion: 1 as const,
          ok: true as const,
          task: makeDetail({
            sessionId: 'sess-completed',
            turns: [{ id: 'turn-1', state: 'completed', items: [] }],
          }),
        }
      }),
    })

    const events: Record<string, unknown>[] = []
    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-2',
      controlPlane,
      settleDelayMs: 10,
      now: () => nowMs,
      diagnostic: event => events.push(event),
    })

    controller.schedulePostRestartResume()
    await vi.waitFor(() => {
      expect(events.filter(e => e.event === 'restart-auto-resume-skipped')).toHaveLength(2)
    }, { timeout: 2000 })
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'restart-auto-resume-skipped',
        sessionId: 'sess-newer-turn',
        reason: 'newer-turn-exists',
      }),
      expect.objectContaining({
        event: 'restart-auto-resume-skipped',
        sessionId: 'sess-completed',
        reason: 'latest-turn-completed',
      }),
    ]))
    expect(controlPlane.getTask).toHaveBeenCalledTimes(2)
    expect(controlPlane.sendTask).not.toHaveBeenCalled()
  })

  it('enforces maxAttempts across rapid restarts via unexpired attemptHistory', async () => {
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, {
      restartAutoResumeEnabled: true,
      restartAutoResumeTtlMinutes: 15,
      restartAutoResumeMaxAttempts: 1,
    })

    const nowMs = Date.parse('2026-12-23T12:00:00.000Z')
    const checkpointPath = resolveRestartResumeCheckpointPath(homeDir, 'default')
    await writeRawCheckpoint(checkpointPath, {
      version: 1,
      createdAt: '2026-12-23T11:59:00.000Z',
      sourceGeneration: 'gen-1',
      entries: [],
      attemptHistory: [
        {
          providerId: 'codex',
          sessionId: 'sess-loop',
          attemptCount: 1,
          expiresAt: '2026-12-23T12:10:00.000Z',
          lastAttemptAt: '2026-12-23T11:55:00.000Z',
        },
      ],
    })

    const controlPlane = makeControlPlane({
      listTasks: vi.fn(async () => ({
        contract: 'cordisx.control-plane.tasks-list/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        tasks: [makeSummary({ sessionId: 'sess-loop', taskId: 'codex:sess-loop' })],
      })),
    })

    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-2',
      controlPlane,
      now: () => nowMs,
    })

    await controller.captureBeforeShutdown()
    const checkpoint = await readCheckpointJson(checkpointPath)
    expect(checkpoint?.entries).toEqual([])
    expect(checkpoint?.attemptHistory[0]?.attemptCount).toBe(1)
  })

  it('cancels scheduled resume cleanly before firing', async () => {
    vi.useFakeTimers()
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, { restartAutoResumeEnabled: true })

    const checkpointPath = resolveRestartResumeCheckpointPath(homeDir, 'default')
    await writeRawCheckpoint(checkpointPath, {
      version: 1,
      createdAt: new Date(Date.now() - 1000).toISOString(),
      sourceGeneration: 'gen-1',
      entries: [
        {
          providerId: 'codex',
          sessionId: 'sess-cancel',
          runtime: 'codex',
          interruptedTurnId: 'turn-1',
          interruptedAt: new Date(Date.now() - 1000).toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          attemptCount: 0,
          reason: 'host-restart',
          sourceGeneration: 'gen-1',
        },
      ],
      attemptHistory: [],
    })

    const controlPlane = makeControlPlane()
    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-2',
      controlPlane,
      settleDelayMs: 500,
    })

    controller.schedulePostRestartResume()
    controller.cancelScheduledResume()
    await vi.advanceTimersByTimeAsync(1000)

    expect(controlPlane.sendTask).not.toHaveBeenCalled()
    expect(controlPlane.getTask).not.toHaveBeenCalled()
  })

  it('rejects traversal profileIds and symlinked checkpoint paths', async () => {
    const homeDir = await createTempHome()
    expect(() => resolveRestartResumeCheckpointPath(homeDir, '../escape')).toThrow()
    expect(() => resolveRestartResumeCheckpointPath(homeDir, 'a/b')).toThrow()
    expect(() => resolveRestartResumeCheckpointPath(homeDir, 'a..b')).toThrow()

    await configureHostExecution(homeDir, { restartAutoResumeEnabled: true })
    const checkpointDir = path.join(homeDir, 'state', 'restart-resume')
    await mkdir(checkpointDir, { recursive: true })
    const targetFile = path.join(homeDir, 'target.json')
    await writeFile(targetFile, '{"sentinel":true}\n', 'utf8')
    const symlinkPath = path.join(checkpointDir, 'default.json')
    await symlink(targetFile, symlinkPath)

    const events: Record<string, unknown>[] = []
    const controlPlane = makeControlPlane({
      listTasks: vi.fn(async () => ({
        contract: 'cordisx.control-plane.tasks-list/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        tasks: [makeSummary()],
      })),
    })
    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-1',
      controlPlane,
      diagnostic: event => events.push(event),
    })

    await controller.captureBeforeShutdown()
    expect(await readFile(targetFile, 'utf8')).toBe('{"sentinel":true}\n')
    expect(events.some(event => event.event === 'restart-auto-resume-read-failed')).toBe(true)
    const dirHome = await createTempHome()
    await configureHostExecution(dirHome, { restartAutoResumeEnabled: true })
    const externalDir = await createTempHome()
    await mkdir(path.join(dirHome, 'state'), { recursive: true })
    await symlink(externalDir, path.join(dirHome, 'state', 'restart-resume'))
    const dirEvents: Record<string, unknown>[] = []
    const dirController = createRestartAutoResumeController({
      homeDir: dirHome,
      profileId: 'default',
      generation: 'gen-1',
      controlPlane,
      diagnostic: event => dirEvents.push(event),
    })
    await dirController.captureBeforeShutdown()
    expect(dirEvents.some(event => event.event === 'restart-auto-resume-read-failed')).toBe(true)
  })

  it('bounds shutdown capture timeout when listTasks hangs', async () => {
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, { restartAutoResumeEnabled: true })
    const events: Record<string, unknown>[] = []
    const controlPlane = makeControlPlane({
      listTasks: () => new Promise(() => {}),
    })

    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-1',
      controlPlane,
      shutdownTimeoutMs: 40,
      diagnostic: event => events.push(event),
    })

    const started = Date.now()
    await controller.captureBeforeShutdown()
    expect(Date.now() - started).toBeLessThan(1000)
    expect(events.some(event => event.event === 'restart-auto-resume-capture-failed')).toBe(true)
  })

  it('scopes listTasks to local providers, skips mesh:* entries, and blocks mesh:* on resume', async () => {
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, {
      restartAutoResumeEnabled: true,
      restartAutoResumeTtlMinutes: 15,
      restartAutoResumeMaxAttempts: 2,
    })
    const nowMs = Date.parse('2026-12-23T13:00:00.000Z')
    const okList = (tasks: ControlPlaneTaskSummaryV1[]) => ({
      contract: 'cordisx.control-plane.tasks-list/v1' as const,
      schemaVersion: 1 as const,
      ok: true as const,
      tasks,
    })
    const listTasks = vi.fn(async (input?: { providerIds?: readonly string[]; runtimeId?: string }) =>
      input?.runtimeId === 'aiden'
        ? okList([
          makeSummary({
            taskId: 'aiden:sess-aiden',
            runtimeId: 'aiden',
            providerId: 'aiden',
            sessionId: 'sess-aiden',
            activeTurnId: 'aiden-turn-1',
          }),
        ])
        : okList([
          makeSummary({
            taskId: 'openai:sess-local',
            providerId: 'openai',
            sessionId: 'sess-local',
            activeTurnId: 'turn-local-1',
          }),
          makeSummary({
            taskId: 'mesh:node_x:openai:sess-mesh-list',
            providerId: 'mesh:node_x:openai',
            sessionId: 'sess-mesh-list',
            activeTurnId: 'turn-mesh-1',
          }),
        ])
    )
    const getTask = vi.fn(async () => ({
      contract: 'cordisx.control-plane.task-detail/v1' as const,
      schemaVersion: 1 as const,
      ok: true as const,
      task: makeDetail(),
    }))
    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-1',
      controlPlane: makeControlPlane({ listTasks, getTask }),
      getLocalProviderIds: () => ['openai', 'agent-plan', 'mesh:node_x:openai', 'openai'],
      getRealtimeHub: () => ({
        subscribeStatus: () => ({
          seq: 1,
          replay: [{
            seq: 1,
            event: {
              kind: 'session-status' as const,
              providerId: 'mesh:node_x:openai',
              sessionId: 'sess-mesh-rt',
              status: 'running' as const,
              updatedAt: nowMs,
            },
          }],
          unsubscribe: vi.fn(),
        }),
      }),
      now: () => nowMs,
    })

    await controller.captureBeforeShutdown()
    expect(listTasks).toHaveBeenCalledWith({ providerIds: ['openai', 'agent-plan'], limit: 200 })
    expect(listTasks).toHaveBeenCalledWith({ runtimeId: 'aiden', providerIds: ['aiden'], limit: 50 })
    expect(getTask).not.toHaveBeenCalled()
    expect((await readCheckpointJson(controller.checkpointPath))?.entries.map(i => `${i.providerId}:${i.sessionId}`))
      .toEqual([
        'openai:sess-local',
        'aiden:sess-aiden',
      ])

    await writeRawCheckpoint(controller.checkpointPath, {
      version: 1,
      createdAt: '2026-12-23T12:59:00.000Z',
      sourceGeneration: 'gen-1',
      entries: [{
        providerId: 'mesh:node_x:openai',
        sessionId: 'sess-mesh-cp',
        runtime: 'codex',
        interruptedTurnId: 'turn-mesh-cp',
        interruptedAt: '2026-12-23T12:59:00.000Z',
        expiresAt: '2026-12-23T13:14:00.000Z',
        attemptCount: 0,
        reason: 'host-restart',
        sourceGeneration: 'gen-1',
      }],
      attemptHistory: [],
    })
    const events: Record<string, unknown>[] = []
    const resumeCp = makeControlPlane()
    createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-2',
      controlPlane: resumeCp,
      settleDelayMs: 10,
      now: () => nowMs,
      diagnostic: event => events.push(event),
    }).schedulePostRestartResume()
    await vi.waitFor(() => {
      expect(events.some(e => e.event === 'restart-auto-resume-skipped')).toBe(true)
    }, { timeout: 2000 })
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'restart-auto-resume-skipped',
        sessionId: 'sess-mesh-cp',
        reason: 'remote-mesh-provider',
      }),
    ]))
    expect(resumeCp.getTask).not.toHaveBeenCalled()
    expect(resumeCp.sendTask).not.toHaveBeenCalled()
  })

  it('probes realtimeHub running sessions absent from listTasks and bounded recent untracked summaries', async () => {
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, {
      restartAutoResumeEnabled: true,
      restartAutoResumeTtlMinutes: 15,
      restartAutoResumeMaxAttempts: 2,
    })
    const nowMs = Date.parse('2026-12-23T13:00:00.000Z')
    const controlPlane = makeControlPlane({
      listTasks: vi.fn(async () => ({
        contract: 'cordisx.control-plane.tasks-list/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        tasks: [
          makeSummary({
            taskId: 'agent-plan:sess-recent-1',
            providerId: 'agent-plan',
            sessionId: 'sess-recent-1',
            turnState: undefined,
            activeTurnId: undefined,
            updatedAt: '2026-12-23T12:55:00.000Z',
          }),
          makeSummary({
            taskId: 'openai:sess-recent-2-over-limit',
            providerId: 'openai',
            sessionId: 'sess-recent-2-over-limit',
            turnState: undefined,
            activeTurnId: undefined,
            updatedAt: '2026-12-23T12:50:00.000Z',
          }),
          makeSummary({
            taskId: 'openai:sess-stale',
            providerId: 'openai',
            sessionId: 'sess-stale',
            turnState: undefined,
            activeTurnId: undefined,
            updatedAt: '2026-12-23T01:00:00.000Z',
          }),
        ],
      })),
      getTask: vi.fn(async lookup => ({
        contract: 'cordisx.control-plane.task-detail/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        task: lookup.sessionId === 'sess-rt-only'
          ? makeDetail({
            taskId: 'openai:sess-rt-only',
            providerId: 'openai',
            sessionId: 'sess-rt-only',
            turnState: 'in-progress',
            activeTurnId: 'turn-rt-only',
          })
          : lookup.sessionId === 'sess-recent-1'
          ? makeDetail({
            taskId: 'agent-plan:sess-recent-1',
            providerId: 'agent-plan',
            sessionId: 'sess-recent-1',
            turnState: 'in-progress',
            activeTurnId: 'turn-recent-1',
          })
          : makeDetail({
            sessionId: lookup.sessionId ?? 'unknown',
            turnState: 'in-progress',
            activeTurnId: 'turn-should-not-probe',
          }),
      })),
    })

    const controller = createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-1',
      controlPlane,
      recentProbeLimit: 1,
      recentProbeWindowMs: 2 * 60 * 60 * 1000,
      getRealtimeHub: () => makeRealtimeHub({ 'openai:sess-rt-only': 'running' }),
      now: () => nowMs,
    })

    await controller.captureBeforeShutdown()
    expect(controlPlane.getTask).toHaveBeenCalledTimes(2)
    expect(controlPlane.getTask).toHaveBeenCalledWith({ providerId: 'openai', sessionId: 'sess-rt-only' })
    expect(controlPlane.getTask).toHaveBeenCalledWith({ providerId: 'agent-plan', sessionId: 'sess-recent-1' })
    expect(
      (await readCheckpointJson(controller.checkpointPath))?.entries.map(i =>
        `${i.providerId}:${i.sessionId}:${i.interruptedTurnId}`
      ),
    ).toEqual([
      'openai:sess-rt-only:turn-rt-only',
      'agent-plan:sess-recent-1:turn-recent-1',
    ])
  })

  it('ignores trailing synthetic Codex turn-<offset> turns but skips real or post-restart completed turns', async () => {
    const homeDir = await createTempHome()
    await configureHostExecution(homeDir, {
      restartAutoResumeEnabled: true,
      restartAutoResumeTtlMinutes: 15,
      restartAutoResumeMaxAttempts: 2,
    })
    const nowMs = Date.parse('2026-12-23T13:05:00.000Z')
    const interruptedTurnId = '01a2a301-e8f5-7b92-813d-d85f81917f53'
    const entry = (sessionId: string) => ({
      providerId: 'agent-plan',
      sessionId,
      runtime: 'codex' as const,
      interruptedTurnId,
      interruptedAt: '2026-12-23T13:02:49.000Z',
      expiresAt: '2026-12-23T13:17:49.000Z',
      attemptCount: 0,
      reason: 'host-restart' as const,
      sourceGeneration: 'gen-1',
    })
    await writeRawCheckpoint(resolveRestartResumeCheckpointPath(homeDir, 'default'), {
      version: 1,
      createdAt: '2026-12-23T13:02:49.000Z',
      sourceGeneration: 'gen-1',
      entries: [entry('sess-synthetic-ok'), entry('sess-real-newer'), entry('sess-synth-after')],
      attemptHistory: [],
    })
    const turnsBySession: Record<string, ControlPlaneTaskDetailV1['turns']> = {
      'sess-synthetic-ok': [
        { id: 'turn-4082187', state: 'completed', items: [] },
        { id: interruptedTurnId, state: 'interrupted', items: [] },
        { id: 'turn-15092139', state: 'completed', items: [] },
      ],
      'sess-real-newer': [
        { id: interruptedTurnId, state: 'interrupted', items: [] },
        { id: '01a2a305-0000-7b92-813d-d85f81917f53', state: 'completed', items: [] },
      ],
      'sess-synth-after': [
        { id: interruptedTurnId, state: 'interrupted', items: [] },
        {
          id: 'turn-16000000',
          state: 'completed',
          items: [],
          startedAt: '2026-12-23T13:03:00.000Z',
        } as ControlPlaneTaskDetailV1['turns'][number],
      ],
    }
    const controlPlane = makeControlPlane({
      getTask: vi.fn(async lookup => ({
        contract: 'cordisx.control-plane.task-detail/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        task: makeDetail({
          providerId: 'agent-plan',
          sessionId: lookup.sessionId ?? 'unknown',
          runtimeId: 'codex',
          turns: turnsBySession[lookup.sessionId ?? ''] ?? [],
        }),
      })),
    })

    const events: Record<string, unknown>[] = []
    createRestartAutoResumeController({
      homeDir,
      profileId: 'default',
      generation: 'gen-2',
      controlPlane,
      settleDelayMs: 10,
      now: () => nowMs,
      diagnostic: event => events.push(event),
    }).schedulePostRestartResume()
    await vi.waitFor(() => {
      expect(events.filter(e => e.event === 'restart-auto-resume-skipped')).toHaveLength(2)
      expect(controlPlane.sendTask).toHaveBeenCalledTimes(1)
    }, { timeout: 2000 })
    expect(controlPlane.sendTask).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'agent-plan',
      sessionId: 'sess-synthetic-ok',
    }))
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'restart-auto-resume-skipped',
        sessionId: 'sess-real-newer',
        reason: 'latest-turn-completed',
      }),
      expect.objectContaining({
        event: 'restart-auto-resume-skipped',
        sessionId: 'sess-synth-after',
        reason: 'latest-turn-completed',
      }),
    ]))
  })
})
