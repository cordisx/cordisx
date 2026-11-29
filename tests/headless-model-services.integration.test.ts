import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'smol-toml'
import { expect, it, vi } from 'vitest'
import { startHeadlessService } from '../packages/cli/src/cli/headless-service.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { writeDefaultRuntime } from '../packages/cli/src/config/default-runtime.js'
import { bundledPluginEntry } from '../packages/cli/src/launcher/bundled-plugin.js'
import type { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import type { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import type { ChannelUserInput } from '@cordisx/channel-runtime'

it('starts the actual headless composition with all declared routes and only their saved credentials', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-headless-models-'))
  const homeDir = path.join(root, 'cordisx'), codexHome = path.join(root, 'codex')
  const workspace = path.join(root, 'workspace'), project = path.join(workspace, 'repo')
  const configPath = path.join(homeDir, 'custom-config.json'), executable = path.join(root, 'codex-fixture')
  let service: Awaited<ReturnType<typeof startHeadlessService>> | undefined
  try {
    await Promise.all([mkdir(homeDir), mkdir(codexHome)])
    await chmod(homeDir, 0o700)
    await mkdir(path.join(project, '.git'), { recursive: true })
    const config = createDefaultHomeConfig()
    const providers = ['first', 'second', 'third'].map(id => ({
      id,
      kind: 'model-service' as const,
      displayName: id,
      baseUrl: 'https://example.test/v1',
      apiKeyEnv: id.toUpperCase() + '_KEY',
      protocols: ['openai-responses'] as const,
      models: { codex: ['work'] },
    }))
    await writeFile(
      configPath,
      JSON.stringify({
        ...config,
        providers,
        environmentVariables: [...providers.map(p => ({ name: p.apiKeyEnv, value: 'saved-' + p.id, enabled: true })), {
          name: 'CORDISX_DEFAULT_RUNTIME',
          value: 'dsh',
          enabled: true,
        }, {
          name: 'UNRELATED_KEY',
          value: 'do-not-forward',
          enabled: true,
        }],
        plugins: [{
          id: 'channel',
          entry: bundledPluginEntry('channel'),
          services: {
            runtime: {
              profiles: {
                default: {
                  revision: 1,
                  lastGoodRevision: 1,
                  config: {
                    contract: 'cordisx.channel-service-config/v1',
                    schemaVersion: 1,
                    connections: [],
                  },
                },
              },
            },
          },
        }],
      }),
      { mode: 0o600 },
    )
    await writeFile(path.join(codexHome, 'config.toml'), 'model_provider="old"\nmodel="original"\n', { mode: 0o600 })
    const fixture = `#!${process.execPath}
if(process.argv.includes('--version')) { console.log('codex-cli 0.149.1'); process.exit(0) }
const {createInterface}=await import('node:readline');
const fs=await import('node:fs'), path=await import('node:path');
const pidFile=path.join(process.env.CODEX_HOME,'fixture.pid'), stopFile=path.join(process.env.CODEX_HOME,'fixture-stop');
fs.writeFileSync(pidFile,String(process.pid));
createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);if(m.method==='initialized')return;
  if(m.method==='model/list' && fs.existsSync(stopFile)) { fs.unlinkSync(stopFile); process.exit(77) }
  const ready=process.env.FIRST_KEY==='saved-first'&&process.env.SECOND_KEY==='saved-second'
    &&process.env.THIRD_KEY==='saved-third'&&process.env.UNRELATED_KEY===undefined;
  const result=m.method==='model/list'?{data:[{id:'native',model:'native',hidden:false,displayName:ready?'Credentials ready':'Credentials missing'}]}:{};
  process.stdout.write(JSON.stringify({id:m.id,result})+'\\n');
});
`
    await writeFile(executable, fixture)
    await chmod(executable, 0o700)
    const bin = path.join(root, 'bin')
    await mkdir(bin)
    await writeFile(
      path.join(bin, 'dsh'),
      `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('0.2.2-rc.5'); process.exit(0) }
const patch = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8'))
const route = Object.keys(patch.find(item => item.id === 'llm-pi-ai').config.providers)[0]
fs.writeFileSync(path.join(process.cwd(), 'acp-observed.json'), JSON.stringify({
  cwd: process.cwd(), pid: process.pid, selectedKey: process.env.CORDISX_DSH_SERVICE_KEY === 'saved-first',
  otherKeyAbsent: process.env.SECOND_KEY === undefined, unrelatedAbsent: process.env.UNRELATED_KEY === undefined,
  channelSecretAbsent: process.env.CHANNEL_SECRET === undefined, dshHome: process.env.DSH_HOME,
}))
const send = item => process.stdout.write(JSON.stringify(item) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', line => {
  const item = JSON.parse(line)
  if (item.method === 'initialize') send({ jsonrpc: '2.0', id: item.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (item.method === 'session/new') send({ jsonrpc: '2.0', id: item.id, result: {
    sessionId: 'native-session', configOptions: [{ id: 'model', type: 'select', currentValue: route + ':work',
      options: [{ group: route, options: [{ name: 'work', value: route + ':work' }] }] }],
  } })
  if (item.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' },
    } } })
    send({ jsonrpc: '2.0', id: item.id, result: { stopReason: 'end_turn' } })
  }
})
`,
      { mode: 0o700 },
    )
    service = await startHeadlessService({
      configPath,
      homeDir,
      appId: 'codex',
      profileId: 'default',
      userHome: root,
      codexHome,
      codexExecutable: executable,
      cwd: root,
      environment: {
        PATH: `${bin}:${process.env.PATH}`,
        CORDISX_CHANNEL_WORKSPACE: workspace,
        CHANNEL_SECRET: 'synthetic-channel-secret',
      },
      generation: 'test',
      report: () => {},
    })
    const result = await service.codex('list', {}) as {
      providers: Array<{ providerId: string; models: Array<{ label: string }> }>
    }
    expect(result.providers.map(provider => provider.providerId)).toEqual(['openai', 'first', 'second', 'third'])
    expect(result.providers[0]?.models[0]?.label).toBe('Credentials ready')
    expect(JSON.stringify(result)).not.toContain('saved-')
    const native = parse(await readFile(path.join(codexHome, 'config.toml'), 'utf8'))
    expect(native).toMatchObject({ model_provider: 'old', model: 'original' })
    expect(Object.keys(native.model_providers as object)).toEqual(['first', 'second', 'third'])
    const consumer = service.channel!.consumer!
    const catalog = await consumer.taskSettings.catalog() as { runtimes: { id: string; providers: unknown[] }[] }
    expect(catalog.runtimes.find(row => row.id === 'dsh')?.providers).toHaveLength(3)
    const channelNative = (consumer as unknown as { extraNative: () => ChannelNativeSessions }).extraNative()
    const [{ projectId }] = await channelNative.projects()
    await consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { providerId: 'first', model: 'work', projectId },
        scopes: [],
        permissions: [],
      },
      expectedRevision: 0,
    })
    await consumer.policySet({ enabled: true, autoCreate: true, autoReply: false }, 0)
    const message: ChannelUserInput = {
      contract: 'cordisx.channel-user-input/v1',
      schemaVersion: 1,
      role: 'user',
      content: [{ type: 'text', text: 'synthetic request' }],
      receivedAt: '2026-01-01T00:00:00Z',
      source: {
        kind: 'channel',
        event: {
          adapterId: 'fixture',
          accountId: 'account',
          tenantId: 'tenant',
          conversationId: 'conversation',
          threadId: 'conversation',
          semantics: 'conversation',
          kind: 'direct',
          eventId: 'event',
          actor: { adapterId: 'fixture', accountId: 'account', tenantId: 'tenant', userId: 'person' },
        },
      },
    }
    await consumer.receive('headless-external', message)
    await vi.waitFor(async () => {
      await consumer.pump()
      expect(consumer.status().jobs).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'completed' })]))
    }, { timeout: 10_000 })
    const observed = JSON.parse(await readFile(path.join(project, 'acp-observed.json'), 'utf8'))
    expect(observed).toMatchObject({
      cwd: await realpath(project),
      selectedKey: true,
      otherKeyAbsent: true,
      unrelatedAbsent: true,
      channelSecretAbsent: true,
    })
    const store = (consumer as unknown as { store: ChannelConversationStore }).store
    expect(Object.values(store.snapshot().externalTurns ?? {})).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: 'completed', text: 'fixture reply' }),
    ]))
    const sessionId = consumer.bindings()[0]!.sessionId
    await writeDefaultRuntime('codex', { configPath })
    await consumer.receive('headless-existing', {
      ...message,
      source: { ...message.source, event: { ...message.source.event, eventId: 'event-two' } },
    })
    await vi.waitFor(async () => {
      await consumer.pump()
      expect(consumer.status().jobs.map(job => ({ state: job.state, code: job.code }))).toEqual([
        { state: 'completed', code: undefined },
        { state: 'completed', code: undefined },
      ])
    }, { timeout: 10_000 })
    expect(consumer.bindings()[0]!.sessionId).toBe(sessionId)
    expect(JSON.parse(await readFile(path.join(project, 'acp-observed.json'), 'utf8')).pid).toBe(observed.pid)
    const oldPid = Number(await readFile(path.join(codexHome, 'fixture.pid'), 'utf8'))
    await writeFile(path.join(codexHome, 'fixture-stop'), 'stop')
    await expect(service.platform.listModels({})).rejects.toThrow()
    await vi.waitFor(async () => {
      expect(await service!.platform.listModels({})).toMatchObject({ ok: true })
      expect(Number(await readFile(path.join(codexHome, 'fixture.pid'), 'utf8'))).not.toBe(oldPid)
    }, { timeout: 10_000 })
    await service.close()
    service = undefined
    await vi.waitFor(() => expect(() => process.kill(observed.pid, 0)).toThrow())
  } finally {
    await service?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)

it('dispatches an external Channel task when the Codex executable is absent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-headless-external-only-'))
  const homeDir = path.join(root, 'cordisx'), codexHome = path.join(root, 'codex')
  const workspace = path.join(root, 'workspace'), project = path.join(workspace, 'repo'), bin = path.join(root, 'bin')
  const configPath = path.join(homeDir, 'config.json')
  let service: Awaited<ReturnType<typeof startHeadlessService>> | undefined
  try {
    await Promise.all([
      mkdir(homeDir),
      mkdir(codexHome),
      mkdir(bin),
      mkdir(path.join(project, '.git'), { recursive: true }),
    ])
    const config = createDefaultHomeConfig()
    await writeFile(
      configPath,
      JSON.stringify({
        ...config,
        providers: [{
          id: 'fixture',
          kind: 'model-service',
          displayName: 'Fixture',
          baseUrl: 'https://example.test/v1',
          apiKeyEnv: 'FIXTURE_KEY',
          protocols: ['openai-responses'],
          models: { codex: ['work'] },
        }],
        environmentVariables: [{ name: 'FIXTURE_KEY', value: 'synthetic', enabled: true }],
        plugins: [{
          id: 'channel',
          entry: bundledPluginEntry('channel'),
          services: {
            runtime: {
              profiles: {
                default: {
                  revision: 1,
                  lastGoodRevision: 1,
                  config: { contract: 'cordisx.channel-service-config/v1', schemaVersion: 1, connections: [] },
                },
              },
            },
          },
        }],
      }),
      { mode: 0o600 },
    )
    await writeFile(
      path.join(bin, 'dsh'),
      `#!${process.execPath}
const fs = require('node:fs'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('0.2.2-rc.5'); process.exit(0) }
const patch = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8'))
const route = Object.keys(patch.find(item => item.id === 'llm-pi-ai').config.providers)[0]
const send = item => process.stdout.write(JSON.stringify(item) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', line => {
  const item = JSON.parse(line)
  if (item.method === 'initialize') send({ jsonrpc: '2.0', id: item.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (item.method === 'session/new') send({ jsonrpc: '2.0', id: item.id, result: {
    sessionId: 'native-session', configOptions: [{ id: 'model', type: 'select', currentValue: route + ':work',
      options: [{ group: route, options: [{ name: 'work', value: route + ':work' }] }] }],
  } })
  if (item.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' },
    } } })
    send({ jsonrpc: '2.0', id: item.id, result: { stopReason: 'end_turn' } })
  }
})
`,
      { mode: 0o700 },
    )
    service = await startHeadlessService({
      configPath,
      homeDir,
      appId: 'codex',
      profileId: 'default',
      userHome: root,
      codexHome,
      codexExecutable: path.join(root, 'missing-codex'),
      cwd: root,
      environment: { PATH: `${bin}:${process.env.PATH}`, CORDISX_CHANNEL_WORKSPACE: workspace },
      generation: 'test',
      report: () => {},
    })
    const consumer = service.channel!.consumer!
    const catalog = await consumer.taskSettings.catalog() as { runtimes: { id: string; status: string }[] }
    expect(catalog.runtimes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'codex', status: 'unavailable' }),
      expect.objectContaining({ id: 'dsh', status: 'ok' }),
    ]))
    const native = (consumer as unknown as { extraNative: () => ChannelNativeSessions }).extraNative()
    const [{ projectId }] = await native.projects()
    await consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { runtime: 'dsh', providerId: 'fixture', model: 'work', projectId },
        scopes: [],
        permissions: [],
      },
      expectedRevision: 0,
    })
    await consumer.policySet({ enabled: true, autoCreate: true, autoReply: false }, 0)
    await consumer.receive('external-only', {
      contract: 'cordisx.channel-user-input/v1',
      schemaVersion: 1,
      role: 'user',
      content: [{ type: 'text', text: 'synthetic request' }],
      receivedAt: '2026-01-01T00:00:00Z',
      source: {
        kind: 'channel',
        event: {
          adapterId: 'fixture',
          accountId: 'account',
          tenantId: 'tenant',
          conversationId: 'conversation',
          threadId: 'conversation',
          semantics: 'conversation',
          kind: 'direct',
          eventId: 'event',
          actor: { adapterId: 'fixture', accountId: 'account', tenantId: 'tenant', userId: 'person' },
        },
      },
    })
    await vi.waitFor(async () => {
      await consumer.pump()
      expect(consumer.status().jobs).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'completed' })]))
    }, { timeout: 10_000 })
    await expect(readFile(path.join(codexHome, 'config.toml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await service?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)
