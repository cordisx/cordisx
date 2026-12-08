import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { harness } from './fixtures/native-intermediary-harness.js'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'

const executable = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE
const cases = ['explicit', 'missing', 'reverse']

it.skipIf(!executable).each(cases)(
  'honors %s native execution settings in an isolated real app-server',
  async scenario => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-execution-real-'))
    const configPath = path.join(root, 'cordisx-config.json')
    await ensureHomeConfig(configPath)
    const preferences = await ChatExecutionPreferences.open({
      file: path.join(root, 'execution.json'),
      configPath,
      appId: 'codex',
      profileId: 'default',
    })
    let requests = 0
    const model = createServer(async (request, response) => {
      if (request.method !== 'POST') return void response.end('{"data":[]}')
      for await (const _ of request) { /* consume only the synthetic request */ }
      requests++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (event: Record<string, unknown>) =>
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      emit({ type: 'response.created', response: { id: 'synthetic', status: 'in_progress', output: [] } })
      emit({
        type: 'response.completed',
        response: {
          id: 'synthetic',
          object: 'response',
          status: 'completed',
          output: [],
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        },
      })
      response.end()
    })
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
    const address = model.address()
    if (!address || typeof address === 'string') throw new Error('Synthetic service unavailable')
    let app: Awaited<ReturnType<typeof harness>> | undefined
    try {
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
      app.server.bindChatExecution(preferences)
      app.server.bindUnmarkedProviderGuard(async () => true)
      app.send({
        id: 'initialize',
        method: 'initialize',
        params: { clientInfo: { name: 'synthetic-probe', version: '1' }, capabilities: { experimentalApi: true } },
      })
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
      const reverse = scenario === 'reverse'
      await preferences.set(
        'local',
        threadId,
        reverse
          ? { execution: 'read-only', approval: 'on-request' }
          : { execution: 'full-access', approval: 'never' },
        0,
      )
      const previous = await preferences.prepare('turn/start', { threadId })
      await preferences.complete(previous.captureId!, true, { turn: { id: 'synthetic-previous' } })
      await preferences.observe(
        threadId,
        reverse
          ? { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' }
          : { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' },
      )
      expect(preferences.read('local', threadId)?.application).toBe('applied')
      await preferences.observe(
        threadId,
        reverse
          ? { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' }
          : { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' },
      )
      app.send({
        id: 'turn',
        method: 'turn/start',
        params: {
          threadId,
          input: [{ type: 'text', text: 'SYNTHETIC', text_elements: [] }],
          ...(scenario === 'missing' ? {} : {
            sandboxPolicy: { type: reverse ? 'dangerFullAccess' : 'readOnly' },
            approvalPolicy: reverse ? 'never' : 'on-request',
          }),
        },
      })
      let receipt: any
      for (let i = 0; i < 1000; i++) {
        const frame = JSON.parse(await app.read(10_000))
        if (frame.id === 'turn') {
          receipt = frame
          break
        }
      }
      expect(receipt?.error).toBeUndefined()
      expect(receipt?.result?.turn?.id).toBeTypeOf('string')
      await vi.waitFor(() => expect(requests).toBe(1), { timeout: 10_000 })
      const read = await app.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
      let context: any
      await vi.waitFor(async () => {
        const lines = (await readFile(read.thread.path, 'utf8')).trim().split('\n')
        context = lines.map(line => JSON.parse(line)).find(item => item.type === 'turn_context')?.payload
        expect(context).toBeDefined()
      }, { timeout: 10_000 })
      const restricted = !reverse
      expect(context.approval_policy).toBe(restricted ? 'on-request' : 'never')
      expect(context.sandbox_policy?.type).toBe(restricted ? 'read-only' : 'danger-full-access')
      await vi.waitFor(() =>
        expect(preferences.read('local', threadId)?.override).toMatchObject({
          execution: reverse ? 'full-access' : 'read-only',
          approval: reverse ? 'never' : 'on-request',
        }), { timeout: 10_000 })
    } finally {
      await app?.close()
      await preferences.close()
      model.closeAllConnections()
      await new Promise<void>(resolve => model.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
