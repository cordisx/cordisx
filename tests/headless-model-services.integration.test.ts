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
        apps: {
          ...config.apps,
          codex: {
            ...config.apps.codex,
            profiles: {
              ...config.apps.codex.profiles,
              default: {
                ...config.apps.codex.profiles.default,
                chatExecution: { revision: 0, settings: { execution: 'full-access', approval: 'never' } },
              },
            },
          },
        },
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
const fs=await import('node:fs'), path=await import('node:path');
if(process.argv.includes('--version')) { console.log('codex-cli 0.149.1'); process.exit(0) }
if(process.argv.includes('generate-json-schema')) {
  const out=process.argv[process.argv.indexOf('--out')+1]; fs.mkdirSync(path.join(out,'v2'),{recursive:true});
  const write=(name,value)=>fs.writeFileSync(path.join(out,name),JSON.stringify(value));
  write('v2/ThreadStartParams.json',{properties:{dynamicTools:{}},definitions:{DynamicToolSpec:{oneOf:[{properties:{type:{enum:['function']},name:{},description:{},inputSchema:{}}}]}}});
  write('DynamicToolCallParams.json',{properties:{threadId:{},turnId:{},tool:{},arguments:{}}});
  write('DynamicToolCallResponse.json',{properties:{success:{},contentItems:{}}}); process.exit(0);
}
const {createInterface}=await import('node:readline');
const pidFile=path.join(process.env.CODEX_HOME,'fixture.pid'), stopFile=path.join(process.env.CODEX_HOME,'fixture-stop');
fs.writeFileSync(pidFile,String(process.pid));
createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);if(m.method==='initialized')return;
  if(m.method==='model/list' && fs.existsSync(stopFile)) { fs.unlinkSync(stopFile); process.exit(77) }
  if(m.id==='dynamic-call' && !m.method) {
    fs.writeFileSync(path.join(process.cwd(),'dynamic-result.json'),JSON.stringify(m.result));
    setTimeout(()=>process.stdout.write(JSON.stringify({id:'codex-child-call',method:'item/tool/call',params:{
      threadId:'00000000-0000-4000-8000-000000000001',turnId:'00000000-0000-4000-8000-000000000002',
      callId:'codex-child-call',tool:'cordisx_session_create',arguments:{runtime:'codex',kind:'task',
        operationId:'codex-independent-child',params:{prompt:'independent synthetic task',
          projectId:fs.readFileSync(path.join(process.cwd(),'project-id.txt'),'utf8')}}
    }})+'\\n'),50); return
  }
  if(m.id==='codex-child-call' && !m.method) { fs.writeFileSync(path.join(process.cwd(),'codex-child-result.json'),JSON.stringify(m.result)); return }
  const ready=process.env.FIRST_KEY==='saved-first'&&process.env.SECOND_KEY==='saved-second'
    &&process.env.THIRD_KEY==='saved-third'&&process.env.UNRELATED_KEY===undefined;
  const thread='00000000-0000-4000-8000-000000000001',turn='00000000-0000-4000-8000-000000000002';
  const child='00000000-0000-4000-8000-000000000003',childTurn='00000000-0000-4000-8000-000000000004';
  let settings={cwd:${
      JSON.stringify(workspace)
    },model:'work',modelProvider:'first',sandbox:{type:'dangerFullAccess'},approvalPolicy:'never'};
  const childFile=path.join(process.cwd(),'codex-child-settings.json');
  if(m.method==='thread/start' && !m.params.dynamicTools) {
    const roots=m.params.config?.['sandbox_workspace_write.writable_roots'] || [m.params.cwd];
    fs.writeFileSync(childFile,JSON.stringify({cwd:m.params.cwd,model:'work',modelProvider:'first',approvalPolicy:'never',
      activePermissionProfile:null,sandbox:{type:'workspaceWrite',writableRoots:roots,networkAccess:false,
        excludeTmpdirEnvVar:true,excludeSlashTmp:true}}));
  }
  if(m.method==='thread/start' && m.params.dynamicTools)fs.writeFileSync(path.join(process.cwd(),'dynamic-start.json'),JSON.stringify(m.params.dynamicTools));
  if((m.method==='thread/read'||m.method==='thread/turns/list')&&m.params.threadId===child && fs.existsSync(childFile))
    settings=JSON.parse(fs.readFileSync(childFile,'utf8'));
  const result=m.method==='model/list'?{data:[{id:'native',model:'native',hidden:false,displayName:ready?'Credentials ready':'Credentials missing'}]}
    :m.method==='thread/start'?m.params.dynamicTools?{thread:{id:thread,...settings},...settings}
      :{thread:{id:child,...JSON.parse(fs.readFileSync(childFile,'utf8'))},...JSON.parse(fs.readFileSync(childFile,'utf8'))}
    :m.method==='thread/read'?{thread:m.params.threadId==='00000000-0000-4000-8000-000000000099'
      ?{...settings,id:m.params.threadId,cwd:${JSON.stringify(await realpath(project))},
        projectId:fs.readFileSync(path.join(process.cwd(),'project-id.txt'),'utf8'),status:{type:'idle'},turns:[]}
      :m.params.threadId===child?{id:child,...settings,status:{type:'idle'},turns:[]}
      :{id:thread,...settings,status:{type:'active'},turns:[]}}
    :m.method==='thread/turns/list'?{data:[]}
    :m.method==='turn/start'?{turn:{id:m.params.threadId===child?childTurn:turn},...settings}:{};
  process.stdout.write(JSON.stringify({id:m.id,result})+'\\n');
  if(m.method==='turn/start' && m.params.threadId===thread)setTimeout(()=>process.stdout.write(JSON.stringify({id:'dynamic-call',method:'item/tool/call',params:{
    threadId:thread,turnId:turn,callId:'dynamic-call',tool:'cordisx_session_create',arguments:{runtime:'dsh',kind:'task',
      operationId:'codex-dynamic-child',params:{prompt:'synthetic dynamic task',projectId:fs.readFileSync(path.join(process.cwd(),'project-id.txt'),'utf8')}}
  }})+'\\n'),500);
});
`
    await writeFile(executable, fixture)
    await chmod(executable, 0o700)
    const bin = path.join(root, 'bin')
    await mkdir(bin)
    await writeFile(
      path.join(bin, 'dsh'),
      `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline'), { spawn } = require('node:child_process')
if (process.argv.includes('--version')) { console.log('0.2.2-rc.5'); process.exit(0) }
const patch = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8'))
const route = Object.keys(patch.find(item => item.id === 'llm-pi-ai').config.providers)[0]
const delegated = process.env.DSH_HOME?.includes('/agent-external/') === true
fs.writeFileSync(path.join(process.cwd(), delegated ? 'acp-delegated.json' : 'acp-observed.json'), JSON.stringify({
  cwd: process.cwd(), pid: process.pid, selectedKey: process.env.CORDISX_DSH_SERVICE_KEY === 'saved-first',
  otherKeyAbsent: process.env.SECOND_KEY === undefined, unrelatedAbsent: process.env.UNRELATED_KEY === undefined,
  channelSecretAbsent: process.env.CHANNEL_SECRET === undefined, dshHome: process.env.DSH_HOME,
}))
const send = item => process.stdout.write(JSON.stringify(item) + '\\n')
let mcp, turns = 0
readline.createInterface({ input: process.stdin }).on('line', line => {
  const item = JSON.parse(line)
  if (item.method === 'initialize') send({ jsonrpc: '2.0', id: item.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (item.method === 'session/new') { mcp = item.params.mcpServers.find(server => server.name === 'cordisx-channel'); send({ jsonrpc: '2.0', id: item.id, result: {
    sessionId: 'native-session', configOptions: [{ id: 'model', type: 'select', currentValue: route + ':work',
      options: [{ group: route, options: [{ name: 'work', value: route + ':work' }] }] }],
  } }) }
  if (item.method === 'session/prompt') {
    turns++
    if (!delegated && turns === 1) fs.writeFileSync(path.join(process.cwd(), 'first-prompt.json'), JSON.stringify(item.params.prompt))
    if (!delegated && turns === 2 && mcp) {
      const child = spawn(mcp.command, mcp.args, { stdio: ['pipe', 'pipe', 'ignore'] })
      readline.createInterface({ input: child.stdout }).on('line', line => {
        const result = JSON.parse(line).result
        fs.writeFileSync(path.join(process.cwd(), 'mcp-observed.json'), JSON.stringify(result))
        child.stdin.end(); child.kill()
        reply()
      })
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'session_create',arguments:{
        runtime:'dsh',kind:'task',operationId:'delegated-fixture',params:{prompt:'synthetic nested task'}
      }}})+'\\n')
      return
    }
    reply()
    function reply() {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' },
    } } })
    send({ jsonrpc: '2.0', id: item.id, result: { stopReason: 'end_turn' } })
    }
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
    await writeFile(path.join(codexHome, 'project-id.txt'), projectId)
    await consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { providerId: 'first', model: 'work' },
        scopes: [],
        permissions: [{
          id: 'fixture-user',
          effect: 'allow',
          userIds: ['person'],
          fields: ['runtime', 'providerId', 'model', 'projectId'],
        }],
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
    const store = (consumer as unknown as { store: ChannelConversationStore }).store
    const sourceSession = '00000000-0000-4000-8000-000000000099'
    await store.mutate(state => {
      state.inputs['synthetic-old'] = {
        recordId: 'synthetic-old',
        sequence: 1,
        persisted: true,
        accepted: true,
        routed: true,
        mentionedBot: false,
        input: {
          ...message,
          content: [{ type: 'text', text: 'old private text' }],
          source: { ...message.source, event: { ...message.source.event, eventId: 'old-event' } },
        },
      }
      state.jobs['synthetic-old'] = {
        id: 'synthetic-old',
        recordId: 'synthetic-old',
        autoCreate: true,
        sessionId: sourceSession,
        state: 'completed',
      }
      state.nextSequence = 2
    })
    await consumer.receive('headless-external', message)
    await vi.waitFor(async () => {
      await consumer.pump()
      expect(consumer.status().jobs.filter(job => job.id !== 'synthetic-old'))
        .toEqual(expect.arrayContaining([expect.objectContaining({ state: 'completed' })]))
    }, { timeout: 10_000 })
    const observed = JSON.parse(await readFile(path.join(project, 'acp-observed.json'), 'utf8'))
    expect(observed).toMatchObject({
      cwd: await realpath(project),
      selectedKey: true,
      otherKeyAbsent: true,
      unrelatedAbsent: true,
      channelSecretAbsent: true,
    })
    const firstPrompt = await readFile(path.join(project, 'first-prompt.json'), 'utf8')
    expect(firstPrompt).toContain(sourceSession)
    expect(firstPrompt).toContain('channel_remote_history')
    expect(firstPrompt).not.toContain('old private text')
    expect(Object.values(store.snapshot().externalTurns ?? {})).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: 'completed', text: 'fixture reply' }),
    ]))
    const sessionId = consumer.bindings()[0]!.sessionId
    expect(await channelNative.taskSelection(sessionId)).toMatchObject({ projectId })
    await writeDefaultRuntime('codex', { configPath })
    await consumer.receive('headless-existing', {
      ...message,
      source: { ...message.source, event: { ...message.source.event, eventId: 'event-two' } },
    })
    await vi.waitFor(async () => {
      await consumer.pump()
      expect(
        consumer.status().jobs.filter(job => job.id !== 'synthetic-old').map(job => ({
          state: job.state,
          code: job.code,
        })),
      ).toEqual([
        { state: 'completed', code: undefined },
        { state: 'completed', code: undefined },
      ])
    }, { timeout: 10_000 })
    expect(consumer.bindings()[0]!.sessionId).toBe(sessionId)
    expect(JSON.parse(await readFile(path.join(project, 'acp-observed.json'), 'utf8')).pid).toBe(observed.pid)
    const mcpResult = JSON.parse(await readFile(path.join(project, 'mcp-observed.json'), 'utf8'))
    expect(JSON.parse(mcpResult.content[0].text)).toMatchObject({ status: 'started', runtime: 'dsh' })
    expect(JSON.parse(await readFile(path.join(project, 'acp-delegated.json'), 'utf8'))).toMatchObject({
      selectedKey: true,
      otherKeyAbsent: true,
      unrelatedAbsent: true,
      channelSecretAbsent: true,
    })
    await consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { providerId: 'first', model: 'work' },
        scopes: [],
        permissions: [{
          id: 'fixture-user',
          effect: 'allow',
          userIds: ['person'],
          fields: ['runtime', 'providerId', 'model', 'projectId'],
        }],
      },
      expectedRevision: 1,
    })
    await consumer.receive('headless-codex-dynamic', {
      ...message,
      source: {
        ...message.source,
        event: {
          ...message.source.event,
          conversationId: 'second-conversation',
          threadId: 'second-conversation',
          eventId: 'event-three',
        },
      },
    })
    await vi.waitFor(async () => {
      await consumer.pump()
      expect(consumer.status().jobs.map(job => ({ state: job.state, code: job.code }))).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ state: 'failed' })]),
      )
      expect(consumer.status().jobs.map(job => ({ state: job.state, code: job.code }))).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ state: 'reconciliation-required' })]),
      )
      const registered = JSON.parse(await readFile(path.join(codexHome, 'dynamic-start.json'), 'utf8')) as {
        name: string
      }[]
      expect(registered.map(tool => tool.name)).toContain('cordisx_session_create')
      const response = JSON.parse(await readFile(path.join(codexHome, 'dynamic-result.json'), 'utf8'))
      expect(response).toMatchObject({ success: true })
      expect(JSON.parse(response.contentItems[0].text)).toMatchObject({ status: 'started', runtime: 'dsh' })
      const codexResponse = JSON.parse(await readFile(path.join(codexHome, 'codex-child-result.json'), 'utf8'))
      expect(codexResponse).toMatchObject({ success: true })
      expect(JSON.parse(codexResponse.contentItems[0].text)).toMatchObject({
        status: 'started',
        runtime: 'codex',
        sessionId: '00000000-0000-4000-8000-000000000003',
      })
    }, { timeout: 12_000 })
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
