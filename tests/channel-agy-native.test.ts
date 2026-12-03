import { expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { acquireAcpOwner } from '../packages/cli/src/providers/local-acp-owner.js'
import { LocalAcpProvider, localPlatformRuntime } from '../packages/cli/src/providers/local-acp-provider.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import {
  AGY_NATIVE_PROVIDER,
  agyNativeModels,
  probeAgyNativeModels,
} from '../packages/cli/src/launcher/channel-agy-native.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { fixture as channelFixture, message, settle } from './helpers/channel-conversation-fixture.js'

const executable = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('1.5.16'); process.exit(0); }
const home = process.env.HOME;
const trace = data => fs.appendFileSync(path.join(home, 'trace'), JSON.stringify(data) + '\\n');
trace({args:process.argv.slice(2), gateway:!!process.env.AGY_LLM_GATEWAY_API_KEY,
  geminiHome:!!process.env.GEMINI_HOME, otherKey:!!process.env.UNRELATED_KEY,
  proxy:process.env.HTTPS_PROXY, nodeProxy:process.env.NODE_USE_ENV_PROXY});
let current = 'model-a', effort = 'low';
const options = () => [
  {id:'model',type:'select',currentValue:current,options:JSON.parse(fs.readFileSync(path.join(home,'models'),'utf8'))},
  {id:'mode',type:'select',currentValue:fs.existsSync(path.join(home,'wrong-mode')) && effort==='high'?'auto':'default',options:[{value:'default',name:'Default'}]},
  {id:'thought_level',type:'select',currentValue:effort,options:(current==='model-a'?['low']:['low','high']).map(value=>({value}))}
];
readline.createInterface({input:process.stdin}).on('line', line => {
  const request=JSON.parse(line); trace({method:request.method});
  let result={};
  if (request.method==='initialize') result={protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{}}};
  if (request.method==='session/new' && fs.existsSync(path.join(home,'no-auth'))) {
    console.log(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32000,message:'auth required'}})); return;
  }
  if (request.method==='session/prompt' && fs.existsSync(path.join(home,'no-auth'))) {
    console.log(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32000,message:'auth expired'}})); return;
  }
  if (request.method==='session/new' || request.method==='session/load') result={sessionId:'test-session',configOptions:options()};
  if (request.method==='session/set_config_option') { if(request.params.configId==='model') current=request.params.value;
    if(request.params.configId==='thought_level' && !fs.existsSync(path.join(home,'ignore-effort'))) effort=request.params.value;
    result={configOptions:options()}; }
  if (request.method==='session/prompt') {
    console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'test-session',
      update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'fixture reply'}}}}));
    result={stopReason:'end_turn'};
  }
  if (request.id !== undefined) console.log(JSON.stringify({jsonrpc:'2.0',id:request.id,result}));
});
`

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-agy-native-test-'))
  await writeFile(path.join(root, 'agy'), executable)
  await chmod(path.join(root, 'agy'), 0o755)
  await writeFile(
    path.join(root, 'models'),
    JSON.stringify([
      { value: 'model-a', name: 'Model A' },
      { value: 'model-b', name: 'Model B' },
    ]),
  )
  const env = {
    PATH: `${root}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`,
    HOME: root,
    HTTPS_PROXY: 'http://127.0.0.1:54321',
    NODE_USE_ENV_PROXY: '1',
    AGY_LLM_GATEWAY_API_KEY: 'unrelated-gateway-key',
    GEMINI_HOME: '/unrelated-gateway-home',
    UNRELATED_KEY: 'unrelated-provider-key',
  }
  return { root, env, close: () => rm(root, { recursive: true, force: true }) }
}

it('discovers models through a native ACP process and verifies the selected model on create and resume', async () => {
  const f = await fixture()
  try {
    expect(await probeAgyNativeModels({ env: f.env })).toEqual({
      models: [{ id: 'model-a', label: 'Model A' }, { id: 'model-b', label: 'Model B' }],
      defaultModelId: 'model-a',
    })
    const worker = await ChannelAcpWorker.start({
      runtime: 'agy',
      config: createDefaultHomeConfig(),
      providerId: AGY_NATIVE_PROVIDER,
      model: 'model-b',
      cwd: f.root,
      env: f.env,
      agyAppDataDir: 'gateway-profile',
      handlers: { update: () => {} },
    })
    try {
      const sessionId = await worker.create(f.root)
      await worker.resume(f.root, sessionId)
      expect(sessionId).toBe('test-session')
    } finally {
      await worker.close()
    }
    const trace = (await readFile(path.join(f.root, 'trace'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    for (const invocation of trace.filter(row => row.args)) {
      expect(invocation).toMatchObject({
        args: ['acp', '--stdio'],
        gateway: false,
        geminiHome: false,
        otherKey: false,
        proxy: 'http://127.0.0.1:54321',
        nodeProxy: '1',
      })
    }
    expect(trace.filter(row => row.method === 'session/set_config_option')).toHaveLength(1)
    expect(trace.filter(row => row.method === 'session/prompt')).toHaveLength(0)
  } finally {
    await f.close()
  }
})

it('does not invent models or proceed when the native account is unavailable', async () => {
  const f = await fixture()
  try {
    await writeFile(path.join(f.root, 'no-auth'), '')
    await expect(probeAgyNativeModels({ env: f.env })).rejects.toThrow()
    expect(() => agyNativeModels({ sessionId: 'session', configOptions: [] })).toThrow('AGY_NATIVE_MODELS_UNAVAILABLE')
    expect(() =>
      agyNativeModels({
        sessionId: 'session',
        configOptions: [{
          id: 'model',
          type: 'select',
          currentValue: 'missing',
          options: [{ value: 'other' }],
        }],
      })
    ).toThrow('AGY_NATIVE_MODELS_UNAVAILABLE')
    const trace = await readFile(path.join(f.root, 'trace'), 'utf8')
    expect(trace).not.toContain('session/prompt')
  } finally {
    await f.close()
  }
})

it('stops discovery on revoked authority and rejects a model removed from the native catalog', async () => {
  const f = await fixture()
  try {
    let checks = 0
    await expect(probeAgyNativeModels({ env: f.env, beforeEffect: async () => ++checks < 3 })).rejects.toThrow(
      'AGY_NATIVE_DISCOVERY_CANCELLED',
    )
    expect(await readFile(path.join(f.root, 'trace'), 'utf8')).not.toContain('session/new')
    await writeFile(path.join(f.root, 'models'), JSON.stringify([{ value: 'model-a', name: 'Model A' }]))
    const worker = await ChannelAcpWorker.start({
      runtime: 'agy',
      config: createDefaultHomeConfig(),
      providerId: AGY_NATIVE_PROVIDER,
      model: 'model-b',
      cwd: f.root,
      env: f.env,
      handlers: { update: () => {} },
    })
    try {
      await expect(worker.create(f.root)).rejects.toThrow('ACP_MODEL_NOT_ADVERTISED')
    } finally {
      await worker.close()
    }
    expect(await readFile(path.join(f.root, 'trace'), 'utf8')).not.toContain('session/prompt')
  } finally {
    await f.close()
  }
})

it('switches a Channel to native AGY and delivers a later message without Codex provider recovery', async () => {
  const f = await fixture(), channel = await channelFixture(undefined, false)
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'old',
      kind: 'model-service' as const,
      displayName: 'Old',
      baseUrl: 'https://old.example/v1',
      apiKeyEnv: 'OLD_KEY',
      protocols: ['openai-completions' as const],
      models: { dsh: ['old-model'] },
    }],
    environmentVariables: [{ name: 'OLD_KEY', value: 'synthetic-key', enabled: true }],
  }
  const nativeRequest = vi.fn(async () => {
    throw new Error('unexpected Codex call')
  })
  const native = new ChannelNativeSessions({
    bridge: () => undefined,
    nativeRequest: nativeRequest as never,
    cwd: f.root,
    execution: { defaults: async () => ({ settings: {} }) } as never,
    configuration: { validateProject: async () => {}, prepareProject: async () => ({ cwd: f.root }) } as never,
    external: { config: async () => config, env: f.env },
    crossProviderForkReady: async () => true,
  })
  ;(channel.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
  channel.consumer.setNativeExtras(() => native)
  const store = (channel.consumer as unknown as { store: ChannelConversationStore }).store
  const actualStart = ChannelAcpWorker.start.bind(ChannelAcpWorker)
  const workerStart = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async input => {
    if (input.runtime === 'agy') return await actualStart(input)
    return {
      create: async () => 'old-native',
      close: async () => {},
      transport: {
        closed: new Promise<void>(() => {}),
        request: async () => {
          input.handlers.update({
            sessionId: 'old-native',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'old reply' },
            },
          })
          return { stopReason: 'end_turn' }
        },
      },
    } as unknown as ChannelAcpWorker
  })
  try {
    expect(await native.modelOperation('list', { runtime: 'agy' })).toMatchObject({ providers: [] })
    await expect(readFile(path.join(f.root, 'trace'), 'utf8')).rejects.toThrow()
    await channel.consumer.policySet({ enabled: true, autoCreate: true, autoReply: false }, 0)
    await channel.consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { runtime: 'dsh', providerId: 'old', model: 'old-model', projectId: 'project' },
        permissions: [{
          id: 'alice',
          effect: 'allow',
          userIds: ['alice'],
          fields: ['runtime', 'providerId', 'model', 'projectId'],
        }],
      },
      expectedRevision: 0,
    })
    await channel.consumer.receive('initial', message('initial', 'work on the task'))
    await vi.waitFor(async () => {
      await settle(channel.consumer)
      expect(channel.consumer.status().jobs[0]?.state).toBe('completed')
    })
    const source = channel.consumer.bindings()[0]!.sessionId
    await channel.consumer.receive('switch', message('switch', '/runtime agy --provider native:agy --model model-b'))
    await vi.waitFor(async () => {
      await settle(channel.consumer)
      expect(Object.values(store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
    }, { timeout: 15_000 })
    const target = channel.consumer.bindings()[0]!.sessionId
    expect(target).not.toBe(source)
    expect(store.snapshot().externalSessions?.[target]).toMatchObject({
      runtime: 'agy',
      providerId: AGY_NATIVE_PROVIDER,
      model: 'model-b',
      state: 'ready',
    })
    await channel.consumer.receive('follow-up', message('follow-up', 'continue the work'))
    await vi.waitFor(async () => {
      await settle(channel.consumer)
      expect(channel.consumer.status().jobs.filter(job => job.state === 'completed').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 10_000 })
    expect(channel.consumer.status().jobs).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'CONFIRMED_PROVIDER_RECOVERY_UNCERTAIN' }),
    ]))
    expect(nativeRequest).not.toHaveBeenCalled()
    let trace = await readFile(path.join(f.root, 'trace'), 'utf8')
    expect(trace.match(/session\/prompt/gu)?.length).toBe(2)
    await writeFile(path.join(f.root, 'no-auth'), '')
    await channel.consumer.receive('expired-login', message('expired-login', 'another task'))
    await vi.waitFor(async () => {
      await settle(channel.consumer)
      expect(Object.values(store.snapshot().externalTurns ?? {}).some(turn => turn.state === 'unknown')).toBe(true)
    }, { timeout: 10_000 })
    expect(channel.consumer.bindings()[0]!.sessionId).toBe(target)
    trace = await readFile(path.join(f.root, 'trace'), 'utf8')
    expect(trace.match(/session\/prompt/gu)?.length).toBe(3)
  } finally {
    workerStart.mockRestore()
    await native.close()
    await f.close()
  }
}, 30_000)

it('keeps Platform model effort, permissions and duplicate Fleet generations separate from Channel', async () => {
  const f = await fixture()
  const config = localPlatformRuntime('profile', path.join(f.root, 'composition'), f.root)
  const first = await LocalAcpProvider.open(config, f.env)
  const second = await LocalAcpProvider.open(config, f.env)
  try {
    expect(first.generation).not.toBe(second.generation)
    const catalog = await first.listModels()
    if (!catalog.ok) throw new Error('expected catalog')
    expect(catalog.value[0]?.features).not.toContain('reasoning-effort/high')
    expect(catalog.value[1]?.features).toContain('reasoning-effort/high')
    const create = await first.createSession({
      cwd: f.root,
      model: { providerId: 'agy-local', modelId: 'model-b' },
      settings: { contract: 'cordisx.platform-creation-settings/v1', schemaVersion: 1, reasoningEffort: 'high' },
    })
    if (!create.ok) throw new Error('expected session')
    expect(create.value.creationSettingsStatus).toBe('applied')
    expect((await second.readSession({ ...create.value.ref, providerId: 'channel' })).ok).toBe(false)
    await expect(acquireAcpOwner(config.stateDirectory, { ...f.env, HTTPS_PROXY: 'http://localhost:1' })).rejects
      .toThrow('identity changed')
    await first.close()
    const sent = await second.submitTurn({ session: create.value.ref, message: 'synthetic' })
    if (!sent.ok) throw new Error('expected turn')
    await vi.waitFor(async () => {
      const read = await second.readSession(create.value.ref)
      expect(read.ok && read.value.turns.at(-1)?.state).toBe('completed')
    })
    expect(
      (await second.controlTurn({
        session: { ...create.value.ref, providerId: 'channel' },
        turnId: sent.value.turnId,
        action: 'interrupt',
      })).ok,
    ).toBe(false)
    await second.close()
    const next = await LocalAcpProvider.open(config, f.env)
    try {
      expect((await next.readSession(create.value.ref)).ok).toBe(true)
    } finally {
      await next.close()
    }
  } finally {
    await first.close()
    await second.close()
    await f.close()
  }
})

it.each(['ignore-effort', 'wrong-mode'])(
  'rejects an unconfirmed Platform effort or permission-mode change (%s)',
  async flag => {
    const f = await fixture()
    try {
      await writeFile(path.join(f.root, flag), '')
      const worker = await ChannelAcpWorker.start({
        runtime: 'agy',
        providerId: AGY_NATIVE_PROVIDER,
        model: 'model-b',
        effort: 'high',
        isolatedPlatform: true,
        config: createDefaultHomeConfig(),
        cwd: f.root,
        env: f.env,
        handlers: { update: () => {} },
      })
      try {
        await expect(worker.create(f.root)).rejects.toThrow(
          flag === 'ignore-effort' ? 'ACP_EFFORT_READBACK_MISMATCH' : 'ACP_PERMISSION_MODE_MISMATCH',
        )
      } finally {
        await worker.close()
      }
    } finally {
      await f.close()
    }
  },
)
