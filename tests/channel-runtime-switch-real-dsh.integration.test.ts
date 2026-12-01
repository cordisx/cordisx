import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { a, channel, fixture, message, settle } from './helpers/channel-conversation-fixture.js'

it.skipIf(!process.env.CORDISX_REAL_SWITCH_DSH_TEST)(
  'hands a simulated Channel to a real DSH process using a local Responses fixture',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-switch-dsh-'))
    const f = await fixture(undefined, false)
    const seen: { authorized: boolean; model: string; hasHandoff: boolean }[] = []
    const gateway = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += String(chunk)
        const parsed = JSON.parse(body) as { model?: string }
        seen.push({
          authorized: request.headers.authorization === 'Bearer synthetic-key',
          model: parsed.model ?? '',
          hasHandoff: body.includes(`Source session: ${a}`),
        })
        const text = 'SYNTHETIC_SWITCH_OK'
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
          .end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
      })().catch(() => response.writeHead(500).end())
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
        models: { codex: ['synthetic-model'] },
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
        env: {
          HOME: root,
          DSH_HOME: path.join(root, '.dsh'),
          PATH: process.env.PATH,
          NO_PROXY: '127.0.0.1,localhost',
        },
      },
    })
    const originalIdle = native.idle.bind(native), originalSelection = native.taskSelection.bind(native)
    vi.spyOn(native, 'idle').mockImplementation(async id => id === a ? true : await originalIdle(id))
    vi.spyOn(native, 'taskSelection').mockImplementation(async id =>
      id === a
        ? { providerId: 'source', model: 'old', projectId: 'project' }
        : await originalSelection(id)
    )
    try {
      await f.consumer.policySet({ enabled: true, autoReply: true }, 0)
      await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: true }, a)
      await f.consumer.taskSettings.call('task-config-set', {
        config: {
          externalRuntimePermissions: 'runtime-managed',
          permissions: [{
            id: 'alice',
            effect: 'allow',
            userIds: ['alice'],
            fields: ['runtime', 'providerId', 'model', 'projectId'],
          }],
        },
        expectedRevision: 0,
      })
      ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
      f.consumer.setNativeExtras(() => native)
      await f.consumer.receive(
        'switch-real-dsh',
        message('switch-real-dsh', '/runtime dsh --provider fixture --model synthetic-model'),
      )
      const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(Object.values(store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
        expect(
          Object.values(store.snapshot().jobs).some(job =>
            job.id.startsWith('channel:runtime-switch:')
            && job.state === 'completed'
          ),
        ).toBe(true)
      }, { timeout: 45_000, interval: 250 })
      expect(seen).toEqual(expect.arrayContaining([{
        authorized: true,
        model: 'synthetic-model',
        hasHandoff: true,
      }]))
      expect(JSON.stringify(f.runtime.notifyOnce.mock.calls)).toContain('SYNTHETIC_SWITCH_OK')
    } finally {
      await native.close()
      gateway.closeAllConnections()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
