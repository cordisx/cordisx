import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { readTaskWithLocalHistoryFallback } from '../packages/cli/src/cli/service-local-history-router.js'
import { ControlPlaneService } from '../packages/cli/src/control-plane/index.js'
import type { ControlPlanePlatformSource } from '../packages/cli/src/control-plane/service-projections.js'
import { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/index.js'
import { JsonLineRpcError } from '../packages/cli/src/providers/json-line-rpc.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeLargeCodexRollout(codexHome: string, sessionId: string, cwd: string): Promise<void> {
  const dayDir = path.join(codexHome, 'sessions', '2026', '12', '12')
  await mkdir(dayDir, { recursive: true })
  const rolloutPath = path.join(dayDir, `rollout-2026-12-12T10-00-00-${sessionId}.jsonl`)
  const bigPadding = 'x'.repeat(20_000)
  const lines: string[] = [
    JSON.stringify({
      timestamp: '2026-12-12T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd, model_provider: 'aiden', model: 'gpt-5.4' },
    }),
  ]
  for (let i = 0; i < 32; i++) {
    lines.push(
      JSON.stringify({
        timestamp: `2026-12-12T10:00:${String(i).padStart(2, '0')}.100Z`,
        type: 'event_msg',
        payload: { type: 'user_message', message: `Turn ${i}: ${bigPadding}` },
      }),
      JSON.stringify({
        timestamp: `2026-12-12T10:00:${String(i).padStart(2, '0')}.200Z`,
        type: 'event_msg',
        payload: { type: 'agent_message', message: `Reply ${i}` },
      }),
    )
  }
  await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')
}

describe('large-rollout resume & deterministic pre-dispatch error handling', () => {
  it('probes lightweight thread/read(includeTurns:false) for >512 KB rollouts and resumes before turn/start', async () => {
    const root = await makeTempDir('cx-large-rollout-resume-')
    const codexHome = path.join(root, 'codex-home')
    const stateDir = path.join(root, 'state')
    const sessionId = '01a25c94-5240-7bf1-983a-0bf2d796ce3a'
    await writeLargeCodexRollout(codexHome, sessionId, root)

    const localHistory = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      claudeProjectsDir: path.join(root, 'claude-empty'),
      agySessionsDir: path.join(root, 'agy-empty'),
      aidenSessionsDir: path.join(root, 'aiden-empty'),
    })
    let loaded = false
    let writerLocked = false
    const calls: { method: string; params: Readonly<Record<string, unknown>> }[] = []

    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'aiden', models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }] }],
        }),
        nativeRequest: async (method, params) => {
          calls.push({ method, params })
          if (method === 'thread/read') {
            if (params.includeTurns === true) {
              throw new Error('must not call full thread/read(includeTurns:true) for >512KB rollout')
            }
            return {
              thread: {
                id: sessionId,
                modelProvider: 'aiden',
                status: { type: loaded ? 'idle' : 'notLoaded' },
              },
            }
          }
          if (method === 'thread/resume') {
            if (writerLocked) {
              throw new JsonLineRpcError(
                'thread/resume failed: failed to acquire thread-writer-lock: held by another process',
                -32600,
              )
            }
            expect(params.excludeTurns).toBe(true)
            loaded = true
            return {
              thread: { id: sessionId, modelProvider: 'aiden', cwd: root, status: { type: 'idle' } },
              model: 'gpt-5.4',
            }
          }
          if (method === 'turn/start') {
            if (!loaded) {
              throw new JsonLineRpcError(`turn/start failed: thread not found: ${sessionId}`, -32600)
            }
            return { turn: { id: 'turn-resumed-1' } }
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      stateDirectory: stateDir,
      generation: 'owner-1',
      localHistory,
    })

    const service = new ControlPlaneService({
      stateDirectory: root,
      configPath: path.join(root, 'config.json'),
      defaultCwd: root,
      platform: () => platform,
    })

    try {
      // 1. task get accurately projects connectionState: 'resume-required' via lightweight metadata read.
      const before = await service.getTask({ taskId: `aiden::${sessionId}` })
      expect(before).toMatchObject({
        ok: true,
        task: {
          sessionId,
          connectionState: 'resume-required',
        },
      })
      expect(calls.some(c => c.method === 'thread/read' && c.params.includeTurns === false)).toBe(true)
      expect(calls.some(c => c.method === 'thread/read' && c.params.includeTurns === true)).toBe(false)

      // 2. When locked by Codex Desktop, sendTask surfaces actionable task-busy (NOT internal-error).
      writerLocked = true
      const lockedSend = await service.sendTask({
        operationId: 'op-locked-1',
        taskId: `aiden::${sessionId}`,
        message: 'continue work',
      })
      expect(lockedSend).toMatchObject({
        ok: false,
        error: {
          code: 'task-busy',
          retryable: true,
          message: expect.stringContaining('Codex Desktop'),
        },
      })

      // 3. Once unlocked, sendTask auto-resumes with excludeTurns:true and dispatches turn/start.
      writerLocked = false
      calls.length = 0
      const sent = await service.sendTask({
        operationId: 'op-resume-1',
        taskId: `aiden::${sessionId}`,
        message: 'continue work',
      })
      expect(sent).toMatchObject({
        ok: true,
        status: 'accepted',
        turnId: 'turn-resumed-1',
      })
      expect(calls.map(c => c.method)).toEqual(['thread/read', 'thread/resume', 'turn/start'])

      // 4. Subsequent task get projects connectionState: 'ready'.
      const after = await service.getTask({ taskId: `aiden::${sessionId}` })
      expect(after).toMatchObject({ ok: true, task: { connectionState: 'ready' } })
    } finally {
      await service.close()
      await platform.close()
      localHistory.close()
    }
  })

  it('resumes and retries turn/start once on deterministic pre-dispatch task-not-found, never on uncertain adapter-failure', async () => {
    const root = await makeTempDir('cx-send-retry-pre-dispatch-')
    let resumedCount = 0
    let submitCalls = 0
    let mode: 'not-found-then-ok' | 'uncertain' | 'unloaded-active-steer' = 'not-found-then-ok'
    let steerCalls = 0

    const sessionRef = { providerId: 'aiden', remoteSessionId: 'sess-1' }
    const platform: ControlPlanePlatformSource = {
      listModels: async () => ({ ok: true, value: [] }),
      listTasks: async () => ({ ok: true, value: { sessions: [] } }),
      readTask: async () => ({
        ok: true,
        value: {
          contract: 'cordisx.platform-session/v1',
          schemaVersion: 1,
          ref: sessionRef,
          hostId: 'codex-local:aiden',
          runtimeId: 'codex',
          model: { providerId: 'aiden', modelId: 'gpt-5.4' },
          cwd: root,
          state: 'active',
          ...(mode === 'unloaded-active-steer' ? { connectionState: 'resume-required' as const } : {}),
          turns: mode === 'unloaded-active-steer'
            ? [{
              contract: 'cordisx.platform-turn/v1',
              schemaVersion: 1,
              id: 'turn-active',
              state: 'in-progress',
              items: [],
            }]
            : [],
        },
      }),
      createTask: async () => ({ ok: false, error: { code: 'adapter-read-only', message: 'unused' } }),
      controlTask: async () => {
        resumedCount++
        return {
          ok: true,
          value: {
            action: 'continue',
            session: {
              contract: 'cordisx.platform-session/v1',
              schemaVersion: 1,
              ref: sessionRef,
              hostId: 'codex-local:aiden',
              runtimeId: 'codex',
              model: { providerId: 'aiden', modelId: 'gpt-5.4' },
              cwd: root,
              state: 'active',
            },
          },
        }
      },
      submitTurn: async () => {
        submitCalls++
        if (mode === 'not-found-then-ok' && submitCalls === 1) {
          return {
            ok: false,
            error: { code: 'task-not-found', message: 'The local Codex session is not loaded or was not found' },
          }
        }
        if (mode === 'uncertain') {
          return {
            ok: false,
            error: {
              code: 'adapter-failure',
              message: 'The service could not confirm whether the task operation completed.',
            },
          }
        }
        return { ok: true, value: { session: sessionRef, turnId: 'turn-after-resume' } }
      },
      controlTurn: async () => {
        steerCalls++
        return { ok: false, error: { code: 'adapter-failure', message: 'should not steer unloaded thread' } }
      },
    }

    const service = new ControlPlaneService({
      stateDirectory: root,
      configPath: path.join(root, 'config.json'),
      defaultCwd: root,
      platform: () => platform,
    })

    try {
      const recovered = await service.sendTask({
        operationId: 'op-recover-1',
        taskId: 'aiden::sess-1',
        message: 'retry after unloaded race',
      })
      expect(recovered).toMatchObject({ ok: true, turnId: 'turn-after-resume' })
      expect(resumedCount).toBe(1)
      expect(submitCalls).toBe(2)

      mode = 'uncertain'
      resumedCount = 0
      submitCalls = 0
      const uncertain = await service.sendTask({
        operationId: 'op-uncertain-1',
        taskId: 'aiden::sess-1',
        message: 'must not blind retry',
      })
      expect(uncertain).toMatchObject({
        ok: false,
        error: {
          code: 'internal-error',
          retryable: false,
          message: 'The service could not confirm whether the task operation completed.',
        },
      })
      expect(resumedCount).toBe(0)
      expect(submitCalls).toBe(1)

      mode = 'unloaded-active-steer'
      const steered = await service.steerTask({
        operationId: 'op-steer-unloaded',
        taskId: 'aiden::sess-1',
        message: 'cannot steer desktop-owned unloaded thread',
      })
      expect(steered).toMatchObject({
        ok: false,
        error: { code: 'task-busy', retryable: true },
      })
      expect(steerCalls).toBe(0)
    } finally {
      await service.close()
    }
  })

  it('readTaskWithLocalHistoryFallback preserves live connectionState when falling back to raw transcript', async () => {
    const root = await makeTempDir('cx-router-connection-state-')
    const codexHome = path.join(root, 'codex-home')
    const sessionId = '01a25c94-0000-7000-8000-000000000001'
    await writeLargeCodexRollout(codexHome, sessionId, root)

    const localHistory = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      claudeProjectsDir: path.join(root, 'claude-empty'),
      agySessionsDir: path.join(root, 'agy-empty'),
      aidenSessionsDir: path.join(root, 'aiden-empty'),
    })
    const liveRead = vi.fn()
    const liveConnectionState = vi.fn(async () => 'resume-required' as const)
    try {
      const result = await readTaskWithLocalHistoryFallback({
        localHistory,
        request: { session: { providerId: 'aiden', remoteSessionId: sessionId } },
        fleetWarm: true,
        liveRead,
        liveConnectionState,
      })
      expect(result).toMatchObject({
        ok: true,
        value: {
          historySource: 'raw-transcript',
          connectionState: 'resume-required',
        },
      })
      expect(liveRead).not.toHaveBeenCalled()
      expect(liveConnectionState).toHaveBeenCalledOnce()
    } finally {
      localHistory.close()
    }
  })

  it('allows live connectionState probe longer than 600ms (up to 1500ms) on large rollouts', async () => {
    const root = await makeTempDir('cx-router-connection-state-slow-')
    const codexHome = path.join(root, 'codex-home')
    const sessionId = '01a25c94-0000-7000-8000-000000000002'
    await writeLargeCodexRollout(codexHome, sessionId, root)

    const localHistory = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      claudeProjectsDir: path.join(root, 'claude-empty'),
      agySessionsDir: path.join(root, 'agy-empty'),
      aidenSessionsDir: path.join(root, 'aiden-empty'),
    })
    const liveConnectionState = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 800))
      return 'resume-required' as const
    })
    try {
      const result = await readTaskWithLocalHistoryFallback({
        localHistory,
        request: { session: { providerId: 'aiden', remoteSessionId: sessionId } },
        fleetWarm: true,
        liveRead: vi.fn(),
        liveConnectionState,
      })
      expect(result).toMatchObject({
        ok: true,
        value: {
          historySource: 'raw-transcript',
          connectionState: 'resume-required',
        },
      })
      expect(liveConnectionState).toHaveBeenCalledOnce()
    } finally {
      localHistory.close()
    }
  })
})
