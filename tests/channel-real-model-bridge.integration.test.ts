import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'
import { fixture, message, settle } from './helpers/channel-conversation-fixture.js'

// A narrow test-only gateway issues one synthetic tool call and sends a
// synthetic text prompt to the real model. It is not a production translator.
it.skipIf(!process.env.CORDISX_REAL_AGY_TEST)(
  'delivers a real model reply through DSH and a simulated Channel',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-real-model-bridge-'))
    const f = await fixture(undefined, false)
    const channelTools = new ChannelConversationTools(() => f.access, f.consumer)
    const channelCall = vi.fn((operation: string, value: unknown, metadata?: unknown) =>
      channelTools.call(operation, value, metadata)
    )
    const userText =
      'SYNTHETIC_CHANNEL_REAL_MODEL_CHECK: Reply only with SYNTHETIC_CHANNEL_REAL_MODEL_CHECK. Do not call tools.'
    let requests = 0
    let realText = ''
    const gateway = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += String(chunk)
        if (
          request.url !== '/v1/responses' || request.headers.authorization !== 'Bearer synthetic-key'
          || !body.includes(userText)
        ) {
          response.writeHead(400).end()
          return
        }
        requests++
        if (requests === 1) {
          const parsed = JSON.parse(body) as { tools?: { name?: string; function?: { name?: string } }[] }
          const selected = parsed.tools?.map(tool => tool.name ?? tool.function?.name)
            .find(name => typeof name === 'string' && name.includes('channel_connections'))
          if (!selected) throw new Error('CHANNEL_TOOL_NOT_ADVERTISED')
          const item = {
            id: 'call-item',
            type: 'function_call',
            call_id: 'call-fixture',
            name: selected,
            arguments: '{}',
            status: 'completed',
          }
          const events = [
            { type: 'response.created', response: { id: 'response-first', status: 'in_progress', output: [] } },
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: { ...item, arguments: '', status: 'in_progress' },
            },
            { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'call-item', delta: '{}' },
            { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'call-item', arguments: '{}' },
            { type: 'response.output_item.done', output_index: 0, item },
            {
              type: 'response.completed',
              response: {
                id: 'response-first',
                object: 'response',
                status: 'completed',
                output: [item],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              },
            },
          ]
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
          return
        }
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
        if (!text.includes('SYNTHETIC_CHANNEL_REAL_MODEL_CHECK')) throw new Error('REAL_MODEL_NO_MATCHING_REPLY')
        realText = text
        const item = {
          id: 'message-fixture',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        }
        const events = [
          { type: 'response.created', response: { id: 'response-fixture', status: 'in_progress', output: [] } },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, status: 'in_progress', content: [] },
          },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
          { type: 'response.output_item.done', output_index: 0, item },
          {
            type: 'response.completed',
            response: {
              id: 'response-fixture',
              object: 'response',
              status: 'completed',
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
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
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKeyEnv: 'KEY',
        protocols: ['openai-responses' as const],
        models: { dsh: ['gemini-4-hydrogen-low'] },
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
        env: { HOME: root, DSH_HOME: path.join(root, '.dsh'), PATH: process.env.PATH, NO_PROXY: '127.0.0.1,localhost' },
        channel: channelCall,
      },
    })
    ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
    f.consumer.setNativeExtras(() => native)
    try {
      await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: true }, 0)
      const configured = await f.consumer.taskSettings.call('task-config-set', {
        config: {
          externalRuntimePermissions: 'runtime-managed',
          defaults: {
            runtime: 'dsh',
            providerId: 'fixture',
            model: 'gemini-4-hydrogen-low',
            projectId: 'synthetic-project',
          },
        },
        expectedRevision: 0,
      })
      expect(configured).toMatchObject({ status: 'ok' })
      await f.consumer.receive(
        'synthetic-real-model',
        message('synthetic-real-model', userText),
      )
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(f.consumer.status().jobs).toEqual(
          expect.arrayContaining([expect.objectContaining({ state: 'completed' })]),
        )
      }, { timeout: 70_000, interval: 500 })
      expect(requests).toBe(2)
      expect(channelCall).toHaveBeenCalledWith(
        'connections',
        {},
        expect.objectContaining({ 'cordisx/channelContext': expect.any(String) }),
      )
      expect(f.runtime.notifyOnce).toHaveBeenCalled()
      expect(JSON.stringify(f.runtime.notifyOnce.mock.calls)).toContain(JSON.stringify(realText).slice(1, -1))
    } finally {
      await native.close()
      channelTools.dispose()
      gateway.closeAllConnections()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
  90_000,
)
