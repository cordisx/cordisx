import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vitest'

import { acpFileInputs } from '../packages/cli/src/providers/acp-turn-files.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelAcpSessions } from '../packages/cli/src/launcher/channel-acp-sessions.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { LocalAcpProvider } from '../packages/cli/src/providers/local-acp-provider.js'

test('explicit ACP image attempt reaches the worker even when capability is absent', async () => {
  const root = process.env.CORDISX_ACP_FILE_TEST_ROOT ?? os.tmpdir()
  const home = await mkdtemp(path.join(root, 'case-'))
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
  const files = {
    contract: 'cordisx.platform-turn-files/v1' as const,
    schemaVersion: 1 as const,
    expectedModelId: 'fixture-model',
    items: [{ name: 'fixture.png', mediaType: 'image/png' as const, data: image.toString('base64') }],
  }
  const converted = acpFileInputs('synthetic', files)
  assert.ok(converted)
  assert.equal(converted.recordInput, 'synthetic\n\nAttachment: fixture.png')
  assert.deepEqual(Buffer.from(converted.images[0]!.data, 'base64'), image)
  const store = await ChannelConversationStore.open(path.join(home, 'state.json'))
  let observed: unknown
  const original = ChannelAcpWorker.start
  ChannelAcpWorker.start = async () =>
    ({
      create: async () => 'synthetic-native-session',
      resume: async () => {},
      close: async () => {},
      supportsImageInput: () => false,
      transport: {
        request: async (_method: string, input: unknown) => {
          observed = input
          return { stopReason: 'end_turn' }
        },
        notify: async () => {},
        closed: new Promise<void>(() => {}),
      },
    }) as unknown as ChannelAcpWorker
  const sessions = new ChannelAcpSessions({
    store,
    config: async () => createDefaultHomeConfig(),
    env: {},
    managed: () => true,
    connect: async () => ({
      baseUrl: 'http://127.0.0.1:1',
      headers: { authorization: 'Bearer synthetic' },
      protocols: ['openai-responses'],
      dispose: () => {},
    }),
    onDispatch: () => {},
  })
  try {
    const prepared = await sessions.prepareSwitch({
      operationId: 'prepare',
      runtime: 'dsh',
      providerId: 'fixture',
      model: 'fixture-model',
      cwd: home,
      projectId: 'synthetic-project',
      allowed: async () => true,
      current: () => true,
      signal: new AbortController().signal,
    })
    assert.equal(prepared.state, 'prepared', JSON.stringify(prepared))
    if (prepared.state !== 'prepared') return
    const config = {
      id: 'acp-fixture',
      displayName: 'Synthetic',
      kind: 'local-acp',
      enabled: true,
      stateDirectory: home,
      runtime: 'dsh',
      serviceId: 'fixture',
      configPath: path.join(home, 'unused'),
    }
    const provider = new (LocalAcpProvider as any)(
      store,
      sessions,
      async () => {},
      {},
      config,
      async () => undefined,
    ) as LocalAcpProvider
    const session = { providerId: config.id, remoteSessionId: prepared.sessionId }
    const wrong = await provider.submitTurn({
      session,
      message: 'synthetic',
      files: { ...files, expectedModelId: 'other' },
    })
    assert.equal(wrong.ok, false)
    assert.equal(observed, undefined)
    const result = await provider.submitTurn({ session, message: 'synthetic', files })
    assert.equal(result.ok, true)
    if (!result.ok) return
    for (
      let i = 0;
      i < 100 && sessions.completion(prepared.sessionId, result.value.turnId, false).state === 'running';
      i++
    ) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sessions.completion(prepared.sessionId, result.value.turnId, false).state, 'completed')
    const request = observed as { prompt: Array<{ type: string; data?: string }> }
    const input = request.prompt.find(item => item.type === 'image')
    assert.ok(input?.data)
    assert.deepEqual(Buffer.from(input.data, 'base64'), image)
  } finally {
    ChannelAcpWorker.start = original
    await sessions.close()
    await store.close()
    if (!process.env.CORDISX_ACP_FILE_TEST_ROOT) await rm(home, { recursive: true, force: true })
  }
})
