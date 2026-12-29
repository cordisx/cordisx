import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { dispatchNativeBridgeRequest } from '../packages/cli/assets/launcher/native-bridge-methods.mjs'
import { NativeDelegationEvidence } from '../packages/cli/assets/launcher/native-delegation-evidence.mjs'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { ControlPlaneService } from '../packages/cli/src/control-plane/service.js'
import { formatMessageEnvelopeHeader } from '../packages/cli/src/launcher/message-envelope.js'
import {
  exactNativeToolWitness,
  NativeDelegatedCalls,
  withNativeToolCall,
} from '../packages/cli/src/launcher/native-delegated-tool-call.js'
import { SessionEventLog } from '../packages/cli/src/launcher/session-event-log.js'
import { SessionNativeOperations } from '../packages/cli/src/launcher/session-native-operations.js'
import { JsonLineRpcError } from '../packages/cli/src/providers/json-line-rpc.js'

const inlinePng = {
  type: 'image',
  url:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGP4qJZAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULACU23EzyKFLPAAAAAElFTkSuQmCC',
}

describe('flexible delegated witness and unified session_send validation', () => {
  it('captures and verifies exact witness when session_send includes standard Codex turn parameters', async () => {
    const calls = new NativeDelegatedCalls()
    const source = 'source-thread'
    const target = 'target-thread'
    const turn = 'source-turn'
    const callId = 'call-flexible-params'
    const operationId = 'op-flexible-1'

    const args = {
      runtime: 'codex',
      sessionId: target,
      operationId,
      mode: 'start',
      params: {
        input: [{ type: 'text', text: 'Run checks', text_elements: [] }],
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'dangerFullAccess' },
        effort: 'high',
        summary: 'concise',
        cwd: '/workspace',
        personality: 'pragmatic',
        serviceTier: 'priority',
      },
    }
    const metadata = { 'openai/threadId': source, 'openai/turnId': turn, 'openai/toolCallId': callId }

    const evidence = new NativeDelegationEvidence({
      nativeCall: async () => ({
        thread: { id: target, modelProvider: 'aiden', model: 'gpt-5', status: { type: 'idle' } },
      }),
      remoteThreadGeneration: () => 'gen-1',
      controlCall: async (_method: string, scope: Record<string, unknown>) =>
        calls.current(scope) ? 'b'.repeat(64) : undefined,
    })
    evidence.observe({
      method: 'item/started',
      params: {
        threadId: source,
        turnId: turn,
        item: {
          type: 'mcpToolCall',
          id: callId,
          status: 'inProgress',
          server: 'cordisx_models',
          tool: 'session_send',
          arguments: args,
        },
      },
    })

    const marker = formatMessageEnvelopeHeader({
      kind: 'agent-delegated',
      operationId,
      source: { originSession: { sessionId: source } },
    })
    const dispatchedParams = {
      ...args.params,
      threadId: target,
      clientUserMessageId: operationId,
      input: [
        { type: 'text', text: marker, text_elements: [] },
        ...args.params.input,
      ],
    }

    const result = await withNativeToolCall('unified-session:send', args, metadata, () => true, async () => {
      // Tampering with any forwarded parameter invalidates the witness.
      expect(exactNativeToolWitness('turn/start', { ...dispatchedParams, effort: 'low' })).toBeUndefined()
      expect(
        exactNativeToolWitness('turn/start', { ...dispatchedParams, approvalPolicy: 'on-request' }),
      ).toBeUndefined()
      expect(
        exactNativeToolWitness('turn/start', { ...dispatchedParams, unexpectedExtra: true }),
      ).toBeUndefined()

      return await calls.send('turn/start', dispatchedParams, async witness => {
        expect(witness).toBeDefined()
        const response = Promise.withResolvers<Record<string, unknown>>()
        let nativeWrites = 0
        expect(
          dispatchNativeBridgeRequest({
            type: 'native-delegated-turn',
            id: 'req-1',
            method: 'turn/start',
            params: dispatchedParams,
            witness,
          }, {
            object: (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined,
            uncertainSwitches: new Map(),
            switching: new Set(),
            recoveringTurns: new Set(),
            controlCall: async () => false,
            delegationEvidence: evidence,
            nativeCall: async (
              _method: unknown,
              _params: unknown,
              _lease: unknown,
              _reserve: unknown,
              _source: unknown,
              beforeWrite: () => Promise<boolean>,
            ) => {
              expect(await beforeWrite()).toBe(true)
              nativeWrites++
              return { turn: { id: 'dispatched-turn-1' } }
            },
            write: async (_control: unknown, value: Record<string, unknown>) => response.resolve(value),
            control: {},
            stop() {},
          }),
        ).toBe(true)
        const outcome = await response.promise
        expect(nativeWrites).toBe(1)
        return outcome
      })
    })

    expect(result).toMatchObject({ ok: true, value: { turn: { id: 'dispatched-turn-1' } } })
  })

  it('captures witness for inline images without model and on steer mode', () => {
    const source = 'source', target = 'target', turn = 'source-turn', operationId = 'op-img'
    const metadata = { 'openai/threadId': source, 'openai/turnId': turn, 'openai/toolCallId': 'call-img' }
    const marker = {
      type: 'text',
      text: formatMessageEnvelopeHeader({
        kind: 'agent-delegated',
        operationId,
        source: { originSession: { sessionId: source } },
      }),
      text_elements: [],
    }
    const steerArgs = {
      runtime: 'codex',
      sessionId: target,
      operationId,
      mode: 'steer',
      turnId: 'active-turn-1',
      params: { input: [inlinePng], effort: 'medium' },
    }
    withNativeToolCall('unified-session:send', steerArgs, metadata, () => true, () => {
      const witness = exactNativeToolWitness('turn/steer', {
        threadId: target,
        expectedTurnId: 'active-turn-1',
        clientUserMessageId: operationId,
        effort: 'medium',
        input: [marker, inlinePng],
      })
      expect(witness).toMatchObject({ source, turn, call: 'call-img', tool: 'session_send' })
    })
  })

  it('explicitly rejects disallowed security fields in session_send instead of silently dropping witness', async () => {
    const nativeRequest = vi.fn(async () => ({ ok: true }))
    const events = new SessionEventLog({
      subscribeSessionEvents: () => () => {},
      respondSessionRequest: async () => ({ status: 'submitted' }),
    })
    const suite = new SessionNativeOperations(
      { nativeRequest },
      {
        prepareThreadResume: vi.fn(async () => ({ kind: 'reject' as never, reason: 'unavailable' as never })),
        completeThreadResume: vi.fn(async () => true),
      },
      async () => [],
      events,
    )
    try {
      const base = {
        runtime: 'codex',
        sessionId: 'target',
        operationId: 'op-reject',
        mode: 'start',
        params: { input: [{ type: 'text', text: 'hi', text_elements: [] }] },
      }

      const providerOverride = await suite.send(
        { ...base, params: { ...base.params, modelProvider: 'evil-provider' } },
        'source',
        async () => true,
      )
      expect(providerOverride).toMatchObject({
        status: 'rejected',
        reason: 'invalid-session-send',
        disallowedField: 'params.modelProvider',
      })

      const reservedConfig = await suite.send(
        { ...base, params: { ...base.params, config: { model_provider: 'evil-provider' } } },
        'source',
        async () => true,
      )
      expect(reservedConfig).toMatchObject({
        status: 'rejected',
        reason: 'invalid-session-send',
        disallowedField: 'params.config.model_provider',
      })

      const mismatchedMessageId = await suite.send(
        { ...base, params: { ...base.params, clientUserMessageId: 'other-op' } },
        'source',
        async () => true,
      )
      expect(mismatchedMessageId).toMatchObject({
        status: 'rejected',
        reason: 'invalid-session-send',
        disallowedField: 'params.clientUserMessageId',
      })

      const emptyStringInput = await suite.send(
        { ...base, params: { input: '' } },
        'source',
        async () => true,
      )
      expect(emptyStringInput).toMatchObject({
        status: 'rejected',
        reason: 'invalid-session-send',
        disallowedField: 'params.input',
      })

      const oversizedStringInput = await suite.send(
        { ...base, params: { input: 'x'.repeat(100_001) } },
        'source',
        async () => true,
      )
      expect(oversizedStringInput).toMatchObject({
        status: 'rejected',
        reason: 'invalid-session-send',
        disallowedField: 'params.input',
      })

      expect(nativeRequest).not.toHaveBeenCalled()
    } finally {
      events.close()
    }
  })
})

describe('task resume pre-dispatch error surfacing and 0-turn recovery', () => {
  it('recovers cleanly when resuming a 0-turn thread that is already loaded in memory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-resume-zero-turn-live-'))
    const nativeRequest = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/list') {
        return {
          data: [{
            id: 'zero-turn-live',
            cwd: root,
            modelProvider: 'aiden',
            model: 'gpt-5',
            status: { type: 'idle' },
            createdAt: 1,
            updatedAt: 1,
          }],
        }
      }
      if (method === 'thread/read') {
        return {
          thread: {
            id: params.threadId,
            cwd: root,
            modelProvider: 'aiden',
            model: 'gpt-5',
            status: { type: 'idle' },
            createdAt: 1,
            updatedAt: 1,
            turns: [],
          },
        }
      }
      if (method === 'thread/resume') {
        throw new JsonLineRpcError(
          `thread/resume failed: thread ${String(params.threadId)} is not materialized yet`,
          -32600,
        )
      }
      return {}
    })
    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({ providers: [{ providerId: 'aiden', models: [{ id: 'gpt-5', label: 'GPT-5' }] }] }),
        nativeRequest: nativeRequest as never,
      },
      stateDirectory: root,
      generation: 'owner',
    })
    const service = new ControlPlaneService({
      stateDirectory: root,
      configPath: path.join(root, 'config.json'),
      defaultCwd: root,
      platform: () => platform,
    })
    try {
      const resumed = await service.resumeTask({
        taskId: 'aiden::zero-turn-live',
        operationId: 'op-zero-turn-live',
      })
      expect(resumed).toMatchObject({
        ok: true,
        status: 'resumed',
        task: { taskId: 'aiden::zero-turn-live', sessionId: 'zero-turn-live' },
      })
    } finally {
      await service.close()
      await platform.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('surfaces structured pre-dispatch errors instead of internal-error for unmaterialized 0-turn and bridge rejections', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-resume-pre-dispatch-'))
    let resumeMode: 'unmaterialized' | 'bridge-not-found' | 'rpc-invalid-request' = 'unmaterialized'
    const nativeRequest = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/read') {
        return {
          thread: {
            id: params.threadId,
            cwd: root,
            modelProvider: 'aiden',
            model: 'gpt-5',
            status: { type: 'notLoaded' },
            createdAt: 1,
            updatedAt: 1,
          },
        }
      }
      if (method === 'thread/resume') {
        if (resumeMode === 'unmaterialized') {
          throw new JsonLineRpcError(
            `thread/resume failed: thread ${String(params.threadId)} is not materialized yet`,
            -32600,
          )
        }
        if (resumeMode === 'bridge-not-found') {
          throw Object.assign(new Error('Native request failed'), { reason: 'thread-not-found' })
        }
        throw new JsonLineRpcError('thread/resume failed: rollout file is corrupted', -32600)
      }
      return {}
    })
    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({ providers: [{ providerId: 'aiden', models: [{ id: 'gpt-5', label: 'GPT-5' }] }] }),
        nativeRequest: nativeRequest as never,
      },
      stateDirectory: root,
      generation: 'owner',
    })
    const service = new ControlPlaneService({
      stateDirectory: root,
      configPath: path.join(root, 'config.json'),
      defaultCwd: root,
      platform: () => platform,
    })
    try {
      const unmaterialized = await service.resumeTask({
        taskId: 'aiden::zero-turn-unloaded',
        operationId: 'op-resume-1',
      })
      expect(unmaterialized).toMatchObject({
        ok: false,
        error: {
          code: 'invalid-request',
          retryable: false,
          message: expect.stringContaining('0 turns'),
        },
      })

      resumeMode = 'bridge-not-found'
      const bridgeNotFound = await service.resumeTask({
        taskId: 'aiden::zero-turn-unloaded',
        operationId: 'op-resume-2',
      })
      expect(bridgeNotFound).toMatchObject({
        ok: false,
        error: {
          code: 'task-not-found',
          retryable: false,
        },
      })

      resumeMode = 'rpc-invalid-request'
      const rpcRejected = await service.resumeTask({
        taskId: 'aiden::zero-turn-unloaded',
        operationId: 'op-resume-3',
      })
      expect(rpcRejected).toMatchObject({
        ok: false,
        error: {
          code: 'invalid-request',
          message: expect.stringContaining('rollout file is corrupted'),
        },
      })
    } finally {
      await service.close()
      await platform.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves deterministic pre-dispatch controlTask errors in executeServiceTaskRequest', async () => {
    const ref = { providerId: 'aiden', remoteSessionId: 'session-1' }
    const summary = { ref, cwd: '/workspace', model: { providerId: 'aiden', modelId: 'gpt-5' }, turns: [] }
    const result = await executeServiceTaskRequest({
      request: parseServiceTaskRequest('control-task', { action: 'continue', session: ref }),
      scope: { sessions: [ref] },
      platform: {
        readTask: async () => ({ ok: true, value: summary }),
        controlTask: async () => ({
          ok: false,
          error: { code: 'task-not-found', message: 'The local Codex session is not loaded or was not found' },
        }),
      } as never,
      current: () => true,
      markEffect: () => {},
    })
    expect(result).toEqual({
      ok: false,
      error: { code: 'task-not-found', message: 'The local Codex session is not loaded or was not found' },
    })
  })
})
