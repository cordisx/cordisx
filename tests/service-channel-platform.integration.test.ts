import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import type { ChannelUserInput } from '@cordisx/channel-runtime'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { startHeadlessCodexBackend } from '../packages/cli/src/launcher/headless-codex-backend.js'

it('dispatches a Channel task into the same service runtime that lists it', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-channel-platform-'))
  const threads = new Map<string, Record<string, unknown>>()
  const calls: string[] = []
  const backend = await startHeadlessCodexBackend({
    codexExecutable: '/fixture/codex',
    codexHome: directory,
    home: directory,
    environment: {},
    onRequest: async () => ({}),
    startServer: async () =>
      ({
        generation: 'fixture-backend',
        subscribeRequests: () => () => {},
        async request(method: string, params: Record<string, unknown>) {
          calls.push(method)
          if (method === 'model/list') {
            return { data: [{ id: 'model-a', model: 'model-a', hidden: false, isDefault: true }], nextCursor: null }
          }
          if (method === 'thread/start') {
            const thread = {
              id: 'channel-session',
              cwd: params.cwd,
              modelProvider: params.modelProvider,
              model: params.model,
              status: { type: 'idle' },
              turns: [],
            }
            threads.set(thread.id, thread)
            return { thread, modelProvider: params.modelProvider, model: params.model }
          }
          if (method === 'turn/start') return { turn: { id: 'channel-turn' } }
          if (method === 'thread/list') return { data: [...threads.values()], nextCursor: null }
          if (method === 'thread/read') return { thread: threads.get(String(params.threadId)) }
          if (method === 'threadSection/list') return { data: [], nextCursor: null }
          return {}
        },
        close: async () => {},
      }) as never,
  })
  const platform = createServiceCodexPlatform({ backend, stateDirectory: directory, generation: 'owner' })
  const channel = new ChannelNativeSessions({
    bridge: () => backend as never,
    nativeRequest: backend.nativeRequest,
    models: backend.models,
    cwd: directory,
    sectionName: () => undefined,
  })
  const message: ChannelUserInput = {
    contract: 'cordisx.channel-user-input/v1',
    schemaVersion: 1,
    role: 'user',
    content: [{ type: 'text', text: 'synthetic task' }],
    receivedAt: '2026-01-01T00:00:00Z',
    source: {
      kind: 'channel',
      event: {
        adapterId: 'fixture',
        accountId: 'fixture',
        tenantId: 'fixture',
        conversationId: 'fixture',
        kind: 'direct',
        threadId: 'fixture',
        semantics: 'conversation',
        eventId: 'fixture-event',
      },
    },
  }
  try {
    expect(
      await channel.start('fixture-operation', message, undefined, undefined, undefined, undefined, {
        providerId: 'openai',
        model: 'model-a',
      }),
    ).toMatchObject({ state: 'running', sessionId: 'channel-session', turnId: 'channel-turn' })
    expect(await platform.listTasks({ providerIds: ['openai'] })).toMatchObject({
      ok: true,
      value: {
        sessions: [{
          ref: { providerId: 'openai', remoteSessionId: 'channel-session' },
          model: { providerId: 'openai', modelId: 'model-a' },
        }],
      },
    })
    threads.get('channel-session')!.model = 'model-b'
    expect(await platform.readTask({ session: { providerId: 'openai', remoteSessionId: 'channel-session' } }))
      .toMatchObject({ ok: true, value: { model: { providerId: 'openai', modelId: 'model-b' } } })
    expect(calls.filter(method => method === 'thread/start')).toHaveLength(1)
    expect(calls.filter(method => method === 'turn/start')).toHaveLength(1)
  } finally {
    await platform.close()
    await backend.close()
    await rm(directory, { recursive: true, force: true })
  }
})
