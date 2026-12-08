import { expect, it } from 'vitest'
import { NativeDelegatedCalls, withNativeToolCall } from '../packages/cli/src/launcher/native-delegated-tool-call.js'
import { dispatchNativeBridgeRequest } from '../packages/cli/assets/launcher/native-bridge-methods.mjs'
import { NativeDelegationEvidence } from '../packages/cli/assets/launcher/native-delegation-evidence.mjs'

it('keeps unrelated targets usable while genuine delegated calls remain pending', async () => {
  const calls = new NativeDelegatedCalls(), release = Promise.withResolvers<void>()
  const started = Array.from({ length: 128 }, () => Promise.withResolvers<void>())
  const evidence = new NativeDelegationEvidence({
    nativeCall: async (_method: string, params: { threadId: string }) => ({
      thread: { id: params.threadId, modelProvider: 'managed', model: 'model', status: { type: 'idle' } },
    }),
    remoteThreadGeneration: () => 'generation',
    controlCall: async (_method: string, scope: Record<string, unknown>) =>
      calls.current(scope) ? 'a'.repeat(64) : undefined,
  })
  const send = (index: number, target: string, hold = false) => {
    const source = 'source', operationId = `op-${index}`, turn = 'turn'
    const args = { app: 'codex', sessionId: target, prompt: 'synthetic', operationId }
    const metadata = { 'openai/threadId': source, 'openai/turnId': turn, 'openai/toolCallId': `call-${index}` }
    evidence.observe({
      method: 'item/started',
      params: {
        threadId: source,
        turnId: turn,
        item: {
          type: 'mcpToolCall',
          id: `call-${index}`,
          status: 'inProgress',
          server: 'cordisx_models',
          tool: 'send_message',
          arguments: args,
        },
      },
    })
    const marker = JSON.stringify({ kind: 'agent-delegated', sessionId: source, operationId })
    const params = {
      threadId: target,
      clientUserMessageId: operationId,
      input: [
        { type: 'text', text: `[CordisX delegated input ${marker}]`, text_elements: [] },
        { type: 'text', text: 'synthetic', text_elements: [] },
      ],
    }
    return withNativeToolCall(
      'session:send_message',
      args,
      metadata,
      () => true,
      () =>
        calls.send('turn/start', params, async witness => {
          if (hold) {
            expect(witness).toBeDefined()
            started[index]!.resolve()
            await release.promise
          } else {
            expect(witness).toBeDefined()
            expect(calls.current({ checkRef: witness?.checkRef, threadId: target, source, turn })).toBe(true)
            expect(calls.current({ checkRef: witness?.checkRef, threadId: 'other', source, turn })).toBe(false)
            const result = Promise.withResolvers<Record<string, unknown>>()
            let nativeWrites = 0
            expect(
              dispatchNativeBridgeRequest({
                type: 'native-delegated-turn',
                id: 'request',
                method: 'turn/start',
                params,
                witness,
              }, {
                object: (value: unknown) =>
                  value && typeof value === 'object' && !Array.isArray(value) ? value : undefined,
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
                  return { turn: { id: 'synthetic-turn' } }
                },
                write: async (_control: unknown, value: Record<string, unknown>) => result.resolve(value),
                control: {},
                stop() {},
              }),
            ).toBe(true)
            expect(await result.promise).toMatchObject({ ok: true, value: { turn: { id: 'synthetic-turn' } } })
            expect(nativeWrites).toBe(1)
          }
          return witness
        }),
    )
  }
  const pending = Array.from({ length: 128 }, (_, index) => send(index, `target-${index}`, true))
  try {
    await Promise.all(started.map(item => item.promise))
    expect(await send(128, 'independent-target')).toBeDefined()
  } finally {
    release.resolve()
    await Promise.all(pending)
  }
})

it('keeps active witnesses intact and frees only their own target slot on completion', async () => {
  const calls = new NativeDelegatedCalls()
  const releases = Array.from({ length: 128 }, () => Promise.withResolvers<void>())
  const starts = Array.from({ length: 128 }, () => Promise.withResolvers<void>())
  let firstWitness: Record<string, unknown> | undefined
  const invoke = (index: number, hold = false) => {
    const source = 'source', turn = 'turn', sessionId = 'shared-target', operationId = `op-${index}`
    const args = { app: 'codex', sessionId, prompt: 'synthetic', operationId }
    const metadata = { 'openai/threadId': source, 'openai/turnId': turn, 'openai/toolCallId': `call-${index}` }
    const marker = JSON.stringify({ kind: 'agent-delegated', sessionId: source, operationId })
    const params = {
      threadId: sessionId,
      clientUserMessageId: operationId,
      input: [
        { type: 'text', text: `[CordisX delegated input ${marker}]`, text_elements: [] },
        { type: 'text', text: 'synthetic', text_elements: [] },
      ],
    }
    return withNativeToolCall(
      'session:send_message',
      args,
      metadata,
      () => true,
      () =>
        calls.send('turn/start', params, async witness => {
          if (hold) {
            expect(witness).toBeDefined()
            if (index === 0) firstWitness = witness
            starts[index]!.resolve()
            await releases[index]!.promise
          }
          return witness
        }),
    )
  }
  const pending = Array.from({ length: 128 }, (_, index) => invoke(index, true))
  try {
    await Promise.all(starts.map(item => item.promise))
    expect(await invoke(128)).toBeUndefined()
    expect(
      calls.current({ checkRef: firstWitness?.checkRef, threadId: 'shared-target', source: 'source', turn: 'turn' }),
    )
      .toBe(true)
    releases[0]!.resolve()
    await pending[0]
    expect(await invoke(129)).toBeDefined()
    expect(
      calls.current({ checkRef: firstWitness?.checkRef, threadId: 'shared-target', source: 'source', turn: 'turn' }),
    )
      .toBe(false)
  } finally {
    for (const release of releases) release.resolve()
    await Promise.all(pending)
  }
})
