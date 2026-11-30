import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { fixture, message, settle } from './helpers/channel-conversation-fixture.js'

// Synthetic, text-only test bridge; it is not a production protocol translator.
it.skipIf(!process.env.CORDISX_REAL_AGY_TEST).each(['agy', 'claude-code'] as const)(
  'uses %s from a simulated Channel with a real model reply',
  async runtime => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-real-runtime-'))
    if (runtime === 'agy' && process.env.CORDISX_TEST_AGY_EXECUTABLE) {
      await mkdir(path.join(root, 'bin'))
      await symlink(process.env.CORDISX_TEST_AGY_EXECUTABLE, path.join(root, 'bin', 'agy'))
    }
    const f = await fixture(undefined, false)
    const userText =
      'SYNTHETIC_RUNTIME_REAL_MODEL_CHECK: Reply only with SYNTHETIC_RUNTIME_REAL_MODEL_CHECK. Do not call tools.'
    let requests = 0
    let realText = ''
    const observed: {
      method: string | undefined
      path: string
      hasMarker: boolean
      authorized: boolean
      keyHeader: boolean
      bearer: boolean
      queryKey: boolean
    }[] = []
    const gateway = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += String(chunk)
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        const keyHeader = request.headers['x-goog-api-key'] === 'synthetic-key'
        const bearer = request.headers.authorization === 'Bearer synthetic-key'
        const queryKey = url.searchParams.get('key') === 'synthetic-key'
        const authorized = bearer
        observed.push({
          method: request.method,
          path: url.pathname,
          hasMarker: body.includes(userText),
          authorized,
          keyHeader,
          bearer,
          queryKey,
        })
        if (!body.includes(userText)) return void response.writeHead(400).end()
        if (!authorized) {
          return void response.writeHead(401).end()
        }
        requests++
        const model = await promisify(execFile)('agy', [
          '--model',
          'gemini-4-hydrogen-low',
          '--print',
          userText,
          '--print-timeout',
          '45s',
          '--settings',
          '{"toolPermission":"strict"}',
          '--disable-slash-commands',
        ], { cwd: root, timeout: 55_000, maxBuffer: 8192 })
        const text = model.stdout.trim().slice(0, 512)
        if (!text.includes('SYNTHETIC_RUNTIME_REAL_MODEL_CHECK')) throw new Error('REAL_MODEL_NO_MATCHING_REPLY')
        realText = text
        if (runtime === 'agy') {
          const data = {
            candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          }
          response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(data)}\n\n`)
          return
        }
        const events = [
          {
            type: 'message_start',
            message: {
              id: 'msg-test',
              type: 'message',
              role: 'assistant',
              model: 'fixture-model',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 1 },
          },
          { type: 'message_stop' },
        ]
        response.writeHead(200, { 'content-type': 'text/event-stream' })
          .end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
      })().catch(() => response.writeHead(502).end())
    })
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
    const address = gateway.address()
    if (!address || typeof address === 'string') throw new Error('LOCAL_GATEWAY_UNAVAILABLE')
    const config = {
      ...createDefaultHomeConfig(),
      providers: [{
        id: 'fixture',
        kind: 'model-service' as const,
        displayName: 'Fixture',
        baseUrl: `http://127.0.0.1:${address.port}/${runtime === 'agy' ? 'v1beta' : 'v1'}`,
        apiKeyEnv: 'KEY',
        protocols: [runtime === 'agy' ? 'google-generative-ai' as const : 'anthropic-messages' as const],
        models: runtime === 'agy' ? { agy: ['fixture-model'] } : { claude: ['fixture-model'] },
      }],
      environmentVariables: [{ name: 'KEY', value: 'synthetic-key', enabled: true }],
    }
    const native = new ChannelNativeSessions({
      bridge: () => undefined,
      nativeRequest: vi.fn() as never,
      cwd: root,
      execution: { defaults: async () => ({ settings: {} }) } as never,
      configuration: { validateProject: async () => {}, prepareProject: async () => ({ cwd: root }) } as never,
      external: {
        config: async () => config,
        env: { HOME: root, PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, NO_PROXY: '127.0.0.1,localhost' },
        ...(runtime === 'agy' ? { agyAppDataDir: 'cordisx-test-real-runtime' } : {}),
      },
    })
    ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
    f.consumer.setNativeExtras(() => native)
    try {
      await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: true }, 0)
      await f.consumer.taskSettings.call('task-config-set', {
        config: {
          externalRuntimePermissions: 'runtime-managed',
          defaults: {
            runtime,
            providerId: 'fixture',
            model: 'fixture-model',
            projectId: 'synthetic-project',
            ...(runtime === 'claude-code' ? { effort: 'high' } : {}),
          },
        },
        expectedRevision: 0,
      })
      await f.consumer.receive('runtime-real', message('runtime-real', userText))
      await vi.waitFor(async () => {
        await settle(f.consumer)
        const job = f.consumer.status().jobs[0]
        expect(['completed', 'failed', 'reconciliation-required']).toContain(job?.state)
      }, { timeout: 90_000, interval: 500 })
      expect(f.consumer.status().jobs[0]).toMatchObject({ state: 'completed' })
      if (runtime === 'claude-code') {
        expect(await native.taskSelection(f.consumer.bindings()[0]!.sessionId)).toMatchObject({ effort: 'high' })
      }
      expect(requests, `Observed synthetic gateway requests: ${JSON.stringify(observed)}`).toBeGreaterThan(0)
      expect(f.runtime.notifyOnce).toHaveBeenCalled()
      expect(JSON.stringify(f.runtime.notifyOnce.mock.calls)).toContain(JSON.stringify(realText).slice(1, -1))
    } finally {
      await native.close()
      gateway.closeAllConnections()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
  120_000,
)
