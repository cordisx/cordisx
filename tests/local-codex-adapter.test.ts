import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionExecutionNotDispatched } from '../packages/cli/src/launcher/headless-session-policy-fence.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'
import { JsonLineRpcError } from '../packages/cli/src/providers/json-line-rpc.js'
import { LocalCodexProviderAdapter } from '../packages/cli/src/providers/local-codex-adapter.js'
import type { LocalCodexProviderConfig } from '../packages/cli/src/providers/contracts.js'

describe('Local Codex provider adapter', () => {
  it('routes local Codex through its source provider and converts real delta and approval shapes', async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cordisx-local-adapter-'))
    const calls: { method: string; params: unknown }[] = []
    let notification: ((method: string, params: unknown) => void) | undefined
    let serverRequest: ((method: string, params: unknown) => unknown | Promise<unknown>) | undefined
    const local: LocalCodexProviderConfig = {
      id: 'codex-local',
      kind: 'local-codex',
      displayName: 'Local Codex',
      sourceProviderId: 'openai',
      codexExecutable: 'codex',
      codexHome,
      enabled: true,
      timeoutMs: 1_000,
    }
    const localRpc: CodexAppServerRpc = {
      generation: 'local-generation',
      async request<Result>(method: string, params: unknown): Promise<Result> {
        calls.push({ method, params })
        if (method === 'thread/start') {
          return { thread: { id: 'local-session', modelProvider: 'openai', cwd: '/workspace', turns: [] } } as Result
        }
        if (method === 'turn/start') return { turn: { id: 'introduction-turn' } } as Result
        if (method === 'turn/interrupt') return {} as Result
        throw new Error(`unexpected method ${method}`)
      },
      subscribeNotifications(listener) {
        notification = listener
        return () => {
          notification = undefined
        }
      },
      subscribeRequests(listener) {
        serverRequest = listener
        return () => {
          serverRequest = undefined
        }
      },
      async close() {},
    }
    const adapter = new LocalCodexProviderAdapter(local, localRpc)
    const events: unknown[] = []
    adapter.subscribeLifecycle(event => events.push(event))
    const created = await adapter.createSession({
      model: { providerId: 'codex-local', modelId: 'gpt-5.6-luna' },
      cwd: '/workspace',
      approvalPolicy: 'on-request',
    })
    expect(created.ok && created.value.ref).toEqual({ providerId: 'codex-local', remoteSessionId: 'local-session' })
    expect(calls[0]?.params).toMatchObject({
      modelProvider: 'openai',
      model: 'gpt-5.6-luna',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      developerInstructions: expect.stringContaining(
        'Host-authenticated member-self-introduction turn with no user input',
      ),
    })
    notification?.('turn/started', { threadId: 'local-session', turn: { id: 'turn-1' } })
    notification?.('item/agentMessage/delta', {
      threadId: 'local-session',
      turnId: 'turn-1',
      itemId: 'assistant-1',
      delta: 'Real ',
    })
    notification?.('item/agentMessage/delta', {
      threadId: 'local-session',
      turnId: 'turn-1',
      itemId: 'assistant-1',
      delta: 'reply',
    })
    notification?.('turn/completed', { threadId: 'local-session', turn: { id: 'turn-1', status: 'completed' } })
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'turn.started',
        session: { providerId: 'codex-local', remoteSessionId: 'local-session' },
      }),
      expect.objectContaining({ type: 'turn.completed', output: [{ type: 'text', text: 'Real reply' }] }),
    ]))
    const approvalResponse = Promise.resolve(
      serverRequest?.('item/commandExecution/requestApproval', {
        threadId: 'local-session',
        turnId: 'turn-2',
        itemId: 'command-1',
        approvalId: 'approval-1',
      }),
    )
    await expect(adapter.decideApproval({
      session: { providerId: 'codex-local', remoteSessionId: 'local-session' },
      turnId: 'turn-2',
      approvalId: 'approval-1',
      decision: 'approved',
      operationId: 'approve-1',
      operationDigest: 'digest-1',
    })).resolves.toMatchObject({ ok: true, value: { decision: 'approved' } })
    await expect(approvalResponse).resolves.toEqual({ decision: 'accept' })
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'approval.required',
        approval: { approvalId: 'approval-1', kind: 'command', state: 'pending' },
      }),
      expect.objectContaining({
        type: 'approval.resolved',
        approval: { approvalId: 'approval-1', kind: 'command', state: 'resolved', outcome: 'approved' },
      }),
    ]))
    await expect(adapter.requestMemberSelfIntroduction({
      session: { providerId: 'codex-local', remoteSessionId: 'local-session' },
      operationId: 'intro-1',
      operationDigest: 'digest-intro',
      participantId: 'agent-1',
      memberId: 'agent-1',
      runId: 'run-1',
    })).resolves.toMatchObject({
      ok: true,
      value: { turnId: 'introduction-turn', messageId: 'cxloop-introduction:intro-1' },
    })
    expect(calls.find(call => call.method === 'turn/start')?.params).toEqual({
      threadId: 'local-session',
      input: [],
      clientUserMessageId: 'intro-1',
    })
    const introductionInput = (calls.find(call => call.method === 'turn/start')?.params as { input?: unknown }).input
    expect(introductionInput).toEqual([])
    expect(calls.find(call => call.method === 'turn/start')?.params).not.toHaveProperty('responsesapiClientMetadata')
    await expect(adapter.cancelMemberSelfIntroduction({
      session: { providerId: 'codex-local', remoteSessionId: 'local-session' },
      turnId: 'introduction-turn',
      operationId: 'cancel-intro-1',
      operationDigest: 'digest-cancel-intro',
    })).resolves.toMatchObject({ ok: true, value: { turnId: 'introduction-turn' } })
    expect(calls.find(call => call.method === 'turn/interrupt')?.params).toEqual({
      threadId: 'local-session',
      turnId: 'introduction-turn',
    })
    expect(adapter.status()).toMatchObject({ external: false, nativeCurrentConnection: false, rawBridgeExposed: false })
    await adapter.close()
  })

  it('projects default-reasoning-effort/<level> only when defaultReasoningEffort is valid and supported', async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cordisx-local-adapter-effort-'))
    const local: LocalCodexProviderConfig = {
      id: 'codex-local',
      kind: 'local-codex',
      displayName: 'Local Codex',
      sourceProviderId: 'openai',
      codexExecutable: 'codex',
      codexHome,
      enabled: true,
      timeoutMs: 1_000,
    }
    const localRpc: CodexAppServerRpc = {
      generation: 'local-generation',
      async request<Result>(method: string): Promise<Result> {
        if (method === 'model/list') {
          return {
            data: [
              {
                id: 'model-valid',
                model: 'model-valid',
                displayName: 'Valid Default',
                hidden: false,
                isDefault: true,
                supportedReasoningEfforts: [
                  { reasoningEffort: 'low' },
                  { reasoningEffort: 'medium' },
                  { reasoningEffort: 'high' },
                  { reasoningEffort: 'xhigh' },
                ],
                defaultReasoningEffort: 'xhigh',
              },
              {
                id: 'model-missing-default',
                model: 'model-missing-default',
                displayName: 'Missing Default',
                hidden: false,
                supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
              },
              {
                id: 'model-unsupported-default',
                model: 'model-unsupported-default',
                displayName: 'Unsupported Default',
                hidden: false,
                supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
                defaultReasoningEffort: 'high',
              },
              {
                id: 'model-invalid-default',
                model: 'model-invalid-default',
                displayName: 'Invalid Default',
                hidden: false,
                supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
                defaultReasoningEffort: 'HIGH',
              },
              {
                id: 'model-empty-efforts',
                model: 'model-empty-efforts',
                displayName: 'Empty Efforts',
                hidden: false,
                supportedReasoningEfforts: [],
                defaultReasoningEffort: 'medium',
              },
            ],
            nextCursor: null,
          } as Result
        }
        throw new Error(`unexpected method ${method}`)
      },
      async close() {},
    }
    const adapter = new LocalCodexProviderAdapter(local, localRpc)
    try {
      const listed = await adapter.listModels()
      expect(listed.ok).toBe(true)
      if (!listed.ok) throw new Error('expected ok')
      const byId = new Map(listed.value.map(item => [item.ref.modelId, item]))

      const valid = byId.get('model-valid')
      expect(valid).toMatchObject({
        contract: 'cordisx.platform-model/v1',
        schemaVersion: 1,
        isDefault: true,
      })
      expect(valid?.features).toEqual([
        'turn-input-files/v1',
        'turn-input-images-attempt/v1',
        'turn-steer-files/v1',
        'creation-settings/v1',
        'reasoning-effort/low',
        'reasoning-effort/medium',
        'reasoning-effort/high',
        'reasoning-effort/xhigh',
        'default-reasoning-effort/xhigh',
      ])

      for (const id of ['model-missing-default', 'model-unsupported-default', 'model-invalid-default']) {
        const features = byId.get(id)?.features ?? []
        expect(features).toContain('creation-settings/v1')
        expect(features.some(f => f.startsWith('reasoning-effort/'))).toBe(true)
        expect(features.some(f => f.startsWith('default-reasoning-effort/'))).toBe(false)
      }

      const empty = byId.get('model-empty-efforts')?.features ?? []
      expect(empty).not.toContain('creation-settings/v1')
      expect(empty.some(f => f.startsWith('reasoning-effort/'))).toBe(false)
      expect(empty.some(f => f.startsWith('default-reasoning-effort/'))).toBe(false)
    } finally {
      await adapter.close()
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('passes excludeTurns: true on thread/resume and thread/fork and falls back once on legacy -32602', async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cordisx-local-adapter-resume-'))
    const calls: { method: string; params: unknown }[] = []
    let mode: 'modern' | 'legacy-raw' | 'legacy-wrapped' = 'modern'
    const local: LocalCodexProviderConfig = {
      id: 'codex-local',
      kind: 'local-codex',
      displayName: 'Local Codex',
      sourceProviderId: 'openai',
      codexExecutable: 'codex',
      codexHome,
      enabled: true,
      timeoutMs: 1_000,
    }
    const localRpc: CodexAppServerRpc = {
      generation: 'local-generation',
      async request<Result>(method: string, params: unknown): Promise<Result> {
        calls.push({ method, params })
        const record = params as Record<string, unknown>
        if ((method === 'thread/resume' || method === 'thread/fork') && record.excludeTurns === true) {
          if (mode === 'legacy-raw') {
            throw new JsonLineRpcError(`${method} failed: unknown field \`excludeTurns\``, -32602)
          }
          if (mode === 'legacy-wrapped') {
            throw new SessionExecutionNotDispatched(
              'invalid-params',
              new JsonLineRpcError(`${method} failed: unknown field \`excludeTurns\``, -32602),
            )
          }
        }
        if (method === 'thread/resume' || method === 'thread/fork') {
          return {
            thread: { id: 'large-thread', modelProvider: 'openai', cwd: '/workspace', status: { type: 'idle' } },
          } as Result
        }
        throw new Error(`unexpected method ${method}`)
      },
      async close() {},
    }
    const adapter = new LocalCodexProviderAdapter(local, localRpc)
    const session = { providerId: 'codex-local', remoteSessionId: 'large-thread' }
    try {
      const resumed = await adapter.controlSession({ action: 'continue', session })
      expect(resumed).toMatchObject({ ok: true, value: { action: 'continue' } })
      expect(calls[0]).toEqual({
        method: 'thread/resume',
        params: { threadId: 'large-thread', excludeTurns: true },
      })

      const forked = await adapter.controlSession({ action: 'fork', session })
      expect(forked).toMatchObject({ ok: true, value: { action: 'fork' } })
      expect(calls[1]).toEqual({
        method: 'thread/fork',
        params: { threadId: 'large-thread', excludeTurns: true },
      })

      mode = 'legacy-raw'
      calls.length = 0
      const legacyRaw = await adapter.controlSession({ action: 'continue', session })
      expect(legacyRaw).toMatchObject({ ok: true, value: { action: 'continue' } })
      expect(calls).toEqual([
        { method: 'thread/resume', params: { threadId: 'large-thread', excludeTurns: true } },
        { method: 'thread/resume', params: { threadId: 'large-thread' } },
      ])

      mode = 'legacy-wrapped'
      calls.length = 0
      const legacyWrapped = await adapter.controlSession({ action: 'continue', session })
      expect(legacyWrapped).toMatchObject({ ok: true, value: { action: 'continue' } })
      expect(calls).toEqual([
        { method: 'thread/resume', params: { threadId: 'large-thread', excludeTurns: true } },
        { method: 'thread/resume', params: { threadId: 'large-thread' } },
      ])
    } finally {
      await adapter.close()
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('unwraps SessionExecutionNotDispatched for unmaterialized zero-turn thread/read and still fails closed otherwise', async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cordisx-local-zero-turn-'))
    const calls: { method: string; params: unknown }[] = []
    let mode: 'wrapped' | 'raw' | 'not-loaded' | 'with-preview' = 'wrapped'
    const threadId = 'zero-turn-thread'
    const local: LocalCodexProviderConfig = {
      id: 'codex-local',
      kind: 'local-codex',
      displayName: 'Local Codex',
      sourceProviderId: 'openai',
      codexExecutable: 'codex',
      codexHome,
      enabled: true,
      timeoutMs: 1_000,
    }
    const localRpc: CodexAppServerRpc = {
      generation: 'zero-turn-gen',
      async request<Result>(method: string, params: unknown): Promise<Result> {
        calls.push({ method, params })
        const record = params as Record<string, unknown>
        if (method === 'thread/read' && record.includeTurns === true) {
          const rawErr = new JsonLineRpcError(
            `thread/read failed: thread ${threadId} is not materialized yet; includeTurns is unavailable before first user message`,
            -32600,
          )
          if (mode === 'raw') throw rawErr
          throw new SessionExecutionNotDispatched('thread-not-materialized', rawErr)
        }
        if (method === 'thread/read' && record.includeTurns === false) {
          return {
            thread: {
              id: threadId,
              modelProvider: 'openai',
              cwd: '/workspace',
              status: { type: mode === 'not-loaded' ? 'notLoaded' : 'idle' },
              preview: mode === 'with-preview' ? 'existing text' : '',
            },
          } as Result
        }
        throw new Error(`unexpected method ${method}`)
      },
      async close() {},
    }
    const adapter = new LocalCodexProviderAdapter(local, localRpc)
    const ref = { providerId: 'codex-local', remoteSessionId: threadId }
    try {
      const wrappedRead = await adapter.readSession(ref)
      expect(wrappedRead).toMatchObject({ ok: true, value: { ref, turns: [] } })
      expect(calls).toEqual([
        { method: 'thread/read', params: { threadId, includeTurns: true } },
        { method: 'thread/read', params: { threadId, includeTurns: false } },
      ])

      mode = 'raw'
      calls.length = 0
      const rawRead = await adapter.readSession(ref)
      expect(rawRead).toMatchObject({ ok: true, value: { ref, turns: [] } })

      mode = 'not-loaded'
      calls.length = 0
      const notLoadedRead = await adapter.readSession(ref)
      expect(notLoadedRead).toMatchObject({ ok: false, error: { code: 'invalid-request' } })

      mode = 'with-preview'
      calls.length = 0
      const previewRead = await adapter.readSession(ref)
      expect(previewRead).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    } finally {
      await adapter.close()
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('auto-resumes once on pre-dispatch notLoaded error in submitTurn with identical clientUserMessageId', async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cordisx-local-submit-resume-'))
    const threadId = 'unloaded-thread'
    const calls: { method: string; params: Record<string, unknown> }[] = []
    let turnStartBehavior:
      | 'not-found-once'
      | 'not-loaded-camel-once'
      | 'not-found-always'
      | 'timeout'
      | 'invalid-params'
      | 'legacy-exclude-turns' = 'not-found-once'
    let turnStartAttempts = 0
    let resumeAttempts = 0
    const local: LocalCodexProviderConfig = {
      id: 'codex-local',
      kind: 'local-codex',
      displayName: 'Local Codex',
      sourceProviderId: 'openai',
      codexExecutable: 'codex',
      codexHome,
      enabled: true,
      timeoutMs: 1_000,
    }
    const localRpc: CodexAppServerRpc = {
      generation: 'submit-resume-gen',
      async request<Result>(method: string, params: unknown): Promise<Result> {
        const record = params as Record<string, unknown>
        calls.push({ method, params: record })
        if (method === 'turn/start') {
          turnStartAttempts += 1
          if (turnStartBehavior === 'timeout') {
            throw new JsonLineRpcError('request timed out', -32000)
          }
          if (turnStartBehavior === 'invalid-params') {
            throw new JsonLineRpcError('invalid params', -32602)
          }
          if (
            turnStartBehavior === 'not-found-always'
            || (turnStartBehavior === 'not-found-once' && turnStartAttempts === 1)
            || (turnStartBehavior === 'legacy-exclude-turns' && turnStartAttempts === 1)
          ) {
            throw new JsonLineRpcError(`turn/start failed: thread not found: ${threadId}`, -32600)
          }
          if (turnStartBehavior === 'not-loaded-camel-once' && turnStartAttempts === 1) {
            throw new JsonLineRpcError(`turn/start failed: thread ${threadId} is notLoaded`, -32600)
          }
          return { turn: { id: 'turn-resumed' } } as Result
        }
        if (method === 'thread/resume') {
          resumeAttempts += 1
          if (turnStartBehavior === 'legacy-exclude-turns' && record.excludeTurns === true) {
            throw new JsonLineRpcError('thread/resume failed: unknown field `excludeTurns`', -32602)
          }
          return {
            thread: { id: threadId, modelProvider: 'openai', cwd: '/workspace', status: { type: 'idle' } },
          } as Result
        }
        throw new Error(`unexpected method ${method}`)
      },
      async close() {},
    }
    const adapter = new LocalCodexProviderAdapter(local, localRpc)
    const session = { providerId: 'codex-local', remoteSessionId: threadId }
    try {
      // 1. Auto-resumes with excludeTurns:true and retries once with identical clientUserMessageId.
      const ok = await adapter.submitTurn({ session, message: 'hello', operationId: 'op-1' })
      expect(ok).toMatchObject({ ok: true, value: { turnId: 'turn-resumed' } })
      expect(calls.map(c => c.method)).toEqual(['turn/start', 'thread/resume', 'turn/start'])
      expect(calls[1]?.params).toEqual({ threadId, excludeTurns: true })
      expect(calls[0]?.params.clientUserMessageId).toBe('op-1')
      expect(calls[2]?.params.clientUserMessageId).toBe('op-1')

      // 2. Handles camelCase notLoaded error message too.
      turnStartBehavior = 'not-loaded-camel-once'
      turnStartAttempts = 0
      resumeAttempts = 0
      calls.length = 0
      const camel = await adapter.submitTurn({ session, message: 'hello again' })
      expect(camel).toMatchObject({ ok: true, value: { turnId: 'turn-resumed' } })
      expect(calls.map(c => c.method)).toEqual(['turn/start', 'thread/resume', 'turn/start'])
      expect(calls[2]?.params.clientUserMessageId).toBe(calls[0]?.params.clientUserMessageId)

      // 3. Reuses legacy excludeTurns fallback on -32602.
      turnStartBehavior = 'legacy-exclude-turns'
      turnStartAttempts = 0
      resumeAttempts = 0
      calls.length = 0
      const legacy = await adapter.submitTurn({ session, message: 'legacy', operationId: 'op-legacy' })
      expect(legacy).toMatchObject({ ok: true, value: { turnId: 'turn-resumed' } })
      expect(calls.map(c => c.method)).toEqual(['turn/start', 'thread/resume', 'thread/resume', 'turn/start'])
      expect(calls[1]?.params).toEqual({ threadId, excludeTurns: true })
      expect(calls[2]?.params).toEqual({ threadId })

      // 4. Respects beforeEffect === false: does not resume or retry.
      turnStartBehavior = 'not-found-once'
      turnStartAttempts = 0
      resumeAttempts = 0
      calls.length = 0
      const refused = await adapter.submitTurn(
        { session, message: 'blocked', operationId: 'op-refused' },
        () => false,
      )
      expect(refused).toMatchObject({ ok: false, error: { code: 'task-not-found' } })
      expect(resumeAttempts).toBe(0)
      expect(turnStartAttempts).toBe(1)

      // 5. Fails cleanly if second turn/start fails (never loops more than once).
      turnStartBehavior = 'not-found-always'
      turnStartAttempts = 0
      resumeAttempts = 0
      calls.length = 0
      const secondFail = await adapter.submitTurn({ session, message: 'still missing', operationId: 'op-twice' })
      expect(secondFail).toMatchObject({ ok: false, error: { code: 'task-not-found' } })
      expect(resumeAttempts).toBe(1)
      expect(turnStartAttempts).toBe(2)

      // 6. Never retries timeout or unrelated RPC errors.
      for (const mode of ['timeout', 'invalid-params'] as const) {
        turnStartBehavior = mode
        turnStartAttempts = 0
        resumeAttempts = 0
        calls.length = 0
        const err = await adapter.submitTurn({ session, message: 'no retry', operationId: `op-${mode}` })
        expect(err.ok).toBe(false)
        expect(resumeAttempts).toBe(0)
        expect(turnStartAttempts).toBe(1)
      }
    } finally {
      await adapter.close()
      await rm(codexHome, { recursive: true, force: true })
    }
  })
})
