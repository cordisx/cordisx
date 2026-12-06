import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { harness } from './fixtures/native-intermediary-harness.js'

const executable = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE

it.skipIf(!executable)(
  'restores an applied native execution policy after isolated Host and app-server restart',
  async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-policy-resume-'))
    const configPath = path.join(root, 'cordisx-config.json'), file = path.join(root, 'execution.json')
    await ensureHomeConfig(configPath)
    let preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    let requests = 0
    const model = createServer(async (request, response) => {
      if (request.method !== 'POST') return void response.end('{"data":[]}')
      for await (const _ of request) { /* consume only synthetic input */ }
      requests++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (event: Record<string, unknown>) =>
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      emit({ type: 'response.created', response: { id: 'synthetic-' + requests, status: 'in_progress', output: [] } })
      emit({
        type: 'response.completed',
        response: {
          id: 'synthetic-' + requests,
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
    const launch = async () => {
      const current = await harness(undefined, undefined, undefined, {
        HOME: root,
        CODEX_HOME: root,
        FIXTURE_KEY: 'synthetic',
        NO_PROXY: '127.0.0.1,localhost',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
      }, { executable: executable!, args: ['app-server', '--stdio'] })
      current.server.bindChatExecution(preferences)
      current.server.bindUnmarkedProviderGuard(async () => true)
      current.send({
        id: 'initialize',
        method: 'initialize',
        params: { clientInfo: { name: 'synthetic-probe', version: '1' }, capabilities: { experimentalApi: true } },
      })
      await vi.waitFor(async () => expect(JSON.parse(await current.read()).id).toBe('initialize'), { timeout: 10_000 })
      current.send({ method: 'initialized' })
      return current
    }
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
      app = await launch()
      const created = await app.server.nativeRequest('thread/start', {
        cwd: root,
        model: 'fixture-model',
        modelProvider: 'fixture',
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
      }) as any
      const threadId = created.thread.id as string
      await preferences.set('local', threadId, { execution: 'full-access', approval: 'never' }, 0)
      const send = async (id: string) => {
        app!.send({
          id,
          method: 'turn/start',
          params: {
            threadId,
            input: [{ type: 'text', text: 'SYNTHETIC', text_elements: [] }],
          },
        })
        for (let i = 0; i < 1000; i++) {
          const frame = JSON.parse(await app!.read(10_000))
          if (frame.id === id) {
            expect(frame.error).toBeUndefined()
            expect(frame.result?.turn?.id).toBeTypeOf('string')
            return
          }
        }
        throw new Error('Synthetic receipt unavailable')
      }
      await send('first')
      await vi.waitFor(() => expect(requests).toBe(1), { timeout: 10_000 })
      await vi.waitFor(async () => {
        const read = await app!.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
        expect(read.thread.status.type).toBe('idle')
      }, { timeout: 10_000 })
      const read = await app.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
      const contexts = async () =>
        (await readFile(read.thread.path, 'utf8')).trim().split('\n')
          .map(line => JSON.parse(line)).filter(item => item.type === 'turn_context').map(item => item.payload)
      await vi.waitFor(async () => expect((await contexts()).at(-1)?.sandbox_policy?.type).toBe('danger-full-access'))
      await preferences.observe(threadId, { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
      expect(preferences.read('local', threadId)?.application).toBe('applied')
      const loadedResume = await app.server.nativeRequest('thread/resume', { threadId }) as any
      expect(loadedResume.thread.id).toBe(threadId)
      expect(loadedResume.approvalPolicy).toBe('never')
      expect(loadedResume.sandbox?.type).toBe('dangerFullAccess')
      await app.close()
      app = undefined
      await preferences.close()
      preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
      app = await launch()
      await expect(app.server.nativeRequest('thread/resume', { threadId: 'synthetic-unavailable-thread' }))
        .rejects.toThrow()
      expect(requests).toBe(1)
      const resumed = await app.server.nativeRequest('thread/resume', { threadId }) as any
      expect(resumed.thread.id).toBe(threadId)
      expect(resumed.approvalPolicy).toBe('never')
      expect(resumed.sandbox?.type).toBe('dangerFullAccess')
      await send('second')
      await vi.waitFor(() => expect(requests).toBe(2), { timeout: 10_000 })
      await vi.waitFor(async () => expect((await contexts()).length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
      expect((await contexts()).at(-1)).toMatchObject({
        approval_policy: 'never',
        sandbox_policy: { type: 'danger-full-access' },
      })
      await vi.waitFor(async () => {
        const current = await app!.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
        expect(current.thread.status.type).toBe('idle')
      }, { timeout: 10_000 })
      await app.close()
      app = undefined
      await preferences.close()
      preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
      app = await launch()
      const changed = await app.server.nativeRequest('thread/resume', { threadId, approvalPolicy: 'on-request' }) as any
      expect(changed.approvalPolicy).toBe('on-request')
      await send('third')
      await vi.waitFor(() => expect(requests).toBe(3), { timeout: 10_000 })
      await vi.waitFor(async () => expect((await contexts()).length).toBeGreaterThanOrEqual(3), { timeout: 10_000 })
      expect((await contexts()).at(-1)).toMatchObject({ approval_policy: 'on-request' })
      await vi.waitFor(async () => {
        const current = await app!.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
        expect(current.thread.status.type).toBe('idle')
      }, { timeout: 10_000 })
      await app.close()
      app = undefined
      await preferences.close()
      await writeFile(
        file,
        JSON.stringify({
          schema: 'cordisx.chat-execution-preferences/v1',
          records: {
            [JSON.stringify(['local', threadId])]: {
              hostId: 'local',
              threadId,
              revision: 1,
              defaultsRevision: 0,
              capturedDefaults: {},
              application: 'applied',
              appliedRevision: 1,
              override: { execution: 'full-access', approval: 'never' },
              effective: { sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' },
            },
          },
        }),
      )
      preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
      app = await launch()
      const narrow = await app.server.nativeRequest('thread/resume', {
        threadId,
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' },
      }) as any
      expect(narrow.sandbox?.type).toBe('readOnly')
      expect(narrow.approvalPolicy).toBe('on-request')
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
