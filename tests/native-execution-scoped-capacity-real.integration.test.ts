import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { harness } from './fixtures/native-intermediary-harness.js'

const executable = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE
it.skipIf(!executable)('sends once through a real app-server with 128 other durable captures', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-scoped-real-'))
  const configPath = path.join(root, 'cordisx-config.json')
  await ensureHomeConfig(configPath)
  const prefs = await ChatExecutionPreferences.open({
    file: path.join(root, 'execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  prefs.bindConfiguration(async (_method, params) => params, async () => {}, undefined, () => () => {})
  const ids: string[] = []
  let requests = 0, app: Awaited<ReturnType<typeof harness>> | undefined
  const model = createServer(async (request, response) => {
    for await (const _ of request) { /* consume only this test's synthetic request */ }
    requests++
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (
      const event of [
        { type: 'response.created', response: { id: 'synthetic', status: 'in_progress', output: [] } },
        {
          type: 'response.completed',
          response: {
            id: 'synthetic',
            object: 'response',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
          },
        },
      ]
    ) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    response.end()
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  try {
    for (let index = 0; index < 128; index++) {
      const item = await prefs.prepare('turn/start', { threadId: `pending-${index}` })
      ids.push(item.captureId!)
      expect(await prefs.pinQueueDispatch(item.captureId!)).toBe(true)
      await prefs.unpinQueueDispatch(item.captureId!)
    }
    const address = model.address()
    if (!address || typeof address === 'string') throw Error('Synthetic service unavailable')
    await writeFile(
      path.join(root, 'config.toml'),
      [
        'model_provider="fixture"',
        'model="fixture-model"',
        '[model_providers.fixture]',
        'name="fixture"',
        `base_url="http://127.0.0.1:${address.port}/v1"`,
        'env_key="FIXTURE_KEY"',
        'wire_api="responses"',
        'stream_max_retries=0',
        'request_max_retries=0',
      ].join('\n'),
      { mode: 0o600 },
    )
    app = await harness(undefined, undefined, undefined, {
      HOME: root,
      CODEX_HOME: root,
      FIXTURE_KEY: 'synthetic',
      NO_PROXY: '127.0.0.1,localhost',
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
    }, { executable: executable!, args: ['app-server', '--stdio'] })
    app.server.bindChatExecution(prefs)
    app.server.bindUnmarkedProviderGuard(async () => true)
    app.send({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
    await vi.waitFor(async () => expect(JSON.parse(await app!.read()).id).toBe('initialize'), { timeout: 10_000 })
    app.send({ method: 'initialized' })
    const created = await app.server.nativeRequest('thread/start', {
      cwd: root,
      model: 'fixture-model',
      modelProvider: 'fixture',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
    }) as any
    const threadId = created.thread.id as string
    const accepted = await app.server.nativeRequest('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
    }) as any
    expect(accepted.turn.id).toBeTypeOf('string')
    await vi.waitFor(() => expect(requests).toBe(1), { timeout: 10_000 })
    await vi.waitFor(async () => {
      const read = await app!.server.nativeRequest('thread/read', { threadId, includeTurns: true }) as any
      expect(read.thread.turns.find((turn: any) => turn.id === accepted.turn.id)?.status).toBe('completed')
    }, { timeout: 10_000 })
    expect((await (prefs as any).dispatchJournal.entries()).length).toBe(128)
    expect(requests).toBe(1)
  } finally {
    await app?.close()
    for (const id of ids) await prefs.abandon(id)
    await prefs.close()
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
