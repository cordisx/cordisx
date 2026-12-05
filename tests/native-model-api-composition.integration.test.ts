import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createNativeSubmissionComposition } from '../packages/cli/src/launcher/native-submission-composition.js'
import { ManagedProviderOwner } from '../packages/cli/src/launcher/model-catalog/managed-provider-owner.js'
import { portableConnection } from '../packages/cli/src/launcher/model-catalog/portable-transfer-codec.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'
import { configuredChannelToolHandler } from '../packages/cli/src/cli/channel-consumer-composition.js'
import { startPluginManagementRpcServer } from '../packages/cli/src/launcher/management-rpc.js'
import { processStartIdentity } from '../packages/cli/src/cli/supervisor-state.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import { bundle, pluginActivation, writeManagedProfile } from './fixtures/native-app-bundle.js'

const roots: string[] = []
beforeEach(async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cx-api-composition-'))
  roots.push(home)
  vi.stubEnv('CORDISX_HOME', home)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it.skipIf(process.platform !== 'darwin')(
  'publishes the production model API and prepares managed Agent credentials before native dispatch',
  async () => {
    vi.stubEnv('CORDISX_MODEL_API_PORT', '0')
    const f = await bundle(roots)
    const home = path.join(f.contents, 'api-home')
    await mkdir(home, { mode: 0o700 })
    await writeManagedProfile(home, 'api-fixture')
    const upstream = (await import('node:http')).createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      expect(req.headers.authorization).toBe('Bearer fixture-api-secret')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ model: JSON.parse(Buffer.concat(chunks).toString()).model, output: [] }))
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const base = pluginActivation({ fixture: { pluginId: 'fixture-plugin', modelId: 'fixture-model' } })
    const activation = {
      ...base,
      prepareNativeConnection(providerId: string) {
        const session = base.prepareNativeConnection(providerId)
        return {
          ...session,
          value: {
            ...session.value,
            endpoint: {
              origin: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
              apiPath: '/v1' as const,
              auth: { scheme: 'bearer' as const, token: 'fixture-api-secret' },
            },
          },
        }
      },
    }
    let targetBecomesBound = false
    let bindAfterRead = false
    const channelTools = new ChannelConversationTools(() => undefined, {
      taskSettings: {
        isBound: (id: string) =>
          id === 'channel-source' || id === 'channel-target'
          || targetBecomesBound && id === 'api-task',
      },
      isNativeSourceMigrating: () => false,
      agentAccess: { preparation: () => false },
    } as never)
    const composition = await createNativeSubmissionComposition(activation, f.executable, home, {
      managedCatalog: { homeDir: home, profileId: 'api-fixture' },
      nativeModelDiscovery: false,
      ...configuredChannelToolHandler(channelTools),
    })
    const dispatched: Array<{ method: string; params: Record<string, any> }> = []
    const peer = connect(composition.environment.CORDISX_NATIVE_CONTROL_SOCKET!)
    let buffer = ''
    const authenticated = new Promise<void>(resolve => {
      peer.on('connect', () =>
        peer.write(
          JSON.stringify({
            id: 'api-hello',
            type: 'hello',
            nonce: composition.environment.CORDISX_NATIVE_CONTROL_NONCE,
          }) + '\n',
        ))
      peer.on('data', chunk => {
        buffer += chunk.toString()
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const input = JSON.parse(buffer.slice(0, newline))
          buffer = buffer.slice(newline + 1)
          if (input.id === 'api-hello') {
            resolve()
            continue
          }
          if (input.type !== 'native-request') {
            continue
          }
          dispatched.push(input)
          if (input.method === 'thread/turns/list' && bindAfterRead) targetBecomesBound = true
          const value = input.method === 'thread/start'
            ? { thread: { id: 'api-task', modelProvider: 'fixture' } }
            : input.method === 'turn/start'
            ? { turn: { id: 'api-turn' } }
            : input.method === 'thread/turns/list'
            ? { data: [{ id: 'api-turn', status: 'inProgress' }] }
            : input.method === 'turn/steer'
            ? { turnId: 'api-turn' }
            : { thread: { id: 'api-task', modelProvider: 'fixture', status: { type: 'active' }, turns: [] } }
          peer.write(JSON.stringify({ id: input.id, ok: true, value }) + '\n')
        }
      })
    })
    try {
      await authenticated
      const management = await startPluginManagementRpcServer({
        homeDir: home,
        appId: 'codex',
        profileId: 'api-fixture',
        configPath: path.join(home, 'config.json'),
        generation: 'synthetic',
        processStartedAt: (await processStartIdentity(process.pid))!,
        service: {} as PluginManagementService,
        codex: composition.codex,
      })
      try {
        const cli = async (args: string[], source?: string) => {
          const env = { ...process.env, CORDISX_HOME: home, CODEX_THREAD_ID: source ?? '' }
          const result = await promisify(execFile)(process.execPath, [
            '--import',
            'tsx',
            path.resolve('packages/cli/src/cli.ts'),
            'codex',
            ...args,
          ], { env })
          return JSON.parse(result.stdout)
        }
        const status = ['chats', 'turn-status', '--session', 'api-task']
        const steer = [
          'chats',
          'steer',
          '--session',
          'api-task',
          '--turn',
          'api-turn',
          '--operation',
          'cli-composition',
          '--message',
          'SYNTHETIC_COMPOSITION_INPUT',
        ]
        await expect(cli(status)).rejects.toMatchObject({
          stdout: expect.stringContaining('session-turn-source-unavailable'),
        })
        await expect(cli(steer, 'channel-source')).rejects.toMatchObject({
          stdout: expect.stringContaining('CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE'),
        })
        await expect(cli(['chats', 'turn-status', '--session', 'channel-target'], 'source')).rejects.toMatchObject({
          stdout: expect.stringContaining('CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE'),
        })
        expect(await cli(status, 'source')).toMatchObject({ status: 'active', turnId: 'api-turn' })
        bindAfterRead = true
        await expect(cli([
          'chats',
          'steer',
          '--session',
          'api-task',
          '--turn',
          'api-turn',
          '--operation',
          'guard-race',
          '--message',
          'must not send',
        ], 'source')).rejects.toMatchObject({ stdout: expect.stringContaining('session-authority-changed') })
        expect(dispatched.some(call => call.method === 'turn/steer')).toBe(false)
        bindAfterRead = false
        targetBecomesBound = false
        expect(await cli(steer, 'source')).toMatchObject({ status: 'accepted', turnId: 'api-turn' })
        expect(dispatched.find(call => call.method === 'turn/steer')?.params).toMatchObject({
          threadId: 'api-task',
          expectedTurnId: 'api-turn',
          clientUserMessageId: 'cli-composition',
        })
      } finally {
        await management.close()
      }
      expect(
        await composition.codex?.('session-turn:status', {
          runtime: 'codex',
          sessionId: 'api-task',
        }, { 'openai/threadId': 'source' }),
      ).toMatchObject({ status: 'active', turnId: 'api-turn' })
      expect(
        await composition.codex?.('session-turn:control', {
          runtime: 'codex',
          sessionId: 'api-task',
          turnId: 'api-turn',
          action: 'steer',
          operationId: 'api-steer',
          message: 'Change direction.',
        }, { 'openai/threadId': 'source' }),
      ).toMatchObject({ status: 'accepted', origin: 'agent-delegated' })
      expect(
        dispatched.find(call =>
          call.method === 'turn/steer'
          && call.params.clientUserMessageId === 'api-steer'
        )?.params,
      ).toMatchObject({
        threadId: 'api-task',
        expectedTurnId: 'api-turn',
        clientUserMessageId: 'api-steer',
      })
      const binding = JSON.parse(await readFile(path.join(home, 'run/model-api/api-fixture/server.json'), 'utf8'))
      const key = (await readFile(binding.accessKeyFile, 'utf8')).trim()
      const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
      const catalog = await fetch(binding.baseUrl + '/models', { headers }).then(r => r.json())
      expect(catalog.data).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'fixture::fixture-model', invocation: 'model' })]),
      )
      const reply = await fetch(binding.baseUrl + '/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'fixture::fixture-model', input: 'mock' }),
      })
      expect(await reply.json()).toMatchObject({ model: 'fixture-model' })
      const started = await fetch(binding.agentUrl + '/sessions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ providerId: 'fixture', model: 'fixture-model', prompt: 'mock agent turn', cwd: home }),
      }).then(r => r.json())
      expect(started).toMatchObject({ status: 'started', sessionId: 'api-task', turnId: 'api-turn' })
      for (const method of ['thread/start', 'turn/start']) {
        const params = dispatched.find(call => call.method === method)!.params
        expect(params.config['model_providers.fixture']).toMatchObject({
          wire_api: 'responses',
          requires_openai_auth: false,
          auth: { command: expect.any(String) },
        })
        expect(JSON.stringify(params)).not.toContain('fixture-api-secret')
      }
    } finally {
      peer.destroy()
      await composition.close()
      channelTools.dispose()
      upstream.closeAllConnections()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    }
  },
  20000,
)

it.skipIf(process.platform !== 'darwin')(
  'prepares a Host-managed terminal model through the Desktop owner composition',
  async () => {
    vi.stubEnv('CORDISX_MODEL_API_PORT', '0')
    const f = await bundle(roots)
    const home = path.join(f.contents, 'terminal-home')
    await mkdir(home, { mode: 0o700 })
    await writeManagedProfile(home, 'terminal-fixture')
    const seed = await ManagedProviderOwner.open({ homeDir: home, profileId: 'terminal-fixture' })
    let providerId: string
    try {
      const connection = portableConnection({
        title: 'Fixture',
        endpoint: 'https://fixture.invalid/v1',
        protocol: 'responses',
        auth: 'bearer',
        environment: 'FIXTURE_MODEL_KEY',
        models: [{ id: 'fixture-model', label: 'Fixture model' }],
      })
      const imported = await seed.importPortable(
        { version: 2, environment: [{ name: 'FIXTURE_MODEL_KEY' }], connections: [connection] },
        [{ sourceName: 'FIXTURE_MODEL_KEY', name: 'FIXTURE_MODEL_KEY', value: 'fixture-secret', enabled: true }],
      )
      providerId = `cordisx-${imported.bindingRefs[0]!}`
    } finally {
      await seed.close()
    }
    const composition = await createNativeSubmissionComposition(pluginActivation({}), f.executable, home, {
      managedCatalog: { homeDir: home, profileId: 'terminal-fixture' },
      nativeModelDiscovery: false,
    })
    try {
      await vi.waitFor(async () => {
        const catalog = await composition.terminalProvider({ kind: 'list' })
        expect(catalog).toMatchObject({
          kind: 'list',
          providers: expect.arrayContaining([
            expect.objectContaining({ providerId, models: [expect.objectContaining({ id: 'fixture-model' })] }),
          ]),
        })
      })
      const lease = await composition.terminalProvider({ kind: 'prepare', providerId, model: 'fixture-model' })
      if (lease.kind !== 'prepared') throw new Error('provider was not prepared')
      expect(JSON.stringify(lease)).not.toContain('fixture-secret')
      await expect(composition.terminalProvider({
        kind: 'prepare',
        providerId,
        model: 'fixture-model',
        client: 'claude-code',
      })).rejects.toThrow('not a local Claude Code endpoint')
      expect(await composition.terminalProvider({ kind: 'renew', leaseId: lease.leaseId })).toEqual({ kind: 'renewed' })
      await composition.terminalProvider({ kind: 'release', leaseId: lease.leaseId })
    } finally {
      await composition.close()
    }
  },
  20_000,
)
