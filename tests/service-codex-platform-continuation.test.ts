import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createServiceCodexPlatform,
  type ServicePlatformContinuationAuthority,
} from '../packages/cli/src/cli/service-codex-platform.js'
import type { PlatformContinuationHostActor } from '../packages/cli/src/launcher/platform-conversation-continuation.js'
import {
  CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
} from '../packages/cli/src/platform-continuation.js'
import { localPlatformRuntime } from '../packages/cli/src/providers/local-acp-provider.js'

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const agyFixtureScript = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  console.log('1.5.16');
  process.exit(0);
}

const home = process.env.HOME;
const trace = (data) => fs.appendFileSync(path.join(home, 'trace.jsonl'), JSON.stringify(data) + '\\n');
trace({ args: process.argv.slice(2), cwd: process.cwd() });

let current = 'model-a';
let effort = 'low';
let capturedMcpServers = [];

const options = () => [
  { id: 'thought_level', type: 'select', currentValue: effort, options: ['low', 'high'].map(value => ({value})) },
  { id: 'model', type: 'select', currentValue: current, options: JSON.parse(fs.readFileSync(path.join(home, 'models.json'), 'utf8')) },
  { id: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
];

async function queryMcpServer(server, calls) {
  return await new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args, { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('MCP_TEST_TIMEOUT'));
    }, 10000);
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      err ? reject(err) : resolve(value);
    };
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      try {
        responses.push(JSON.parse(line));
        if (responses.length >= calls.length) done(null, responses);
      } catch (e) {
        done(e);
      }
    });
    child.on('error', done);
    for (const call of calls) {
      child.stdin.write(JSON.stringify(call) + '\\n');
    }
  });
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const request = JSON.parse(line);
  trace({ method: request.method, params: request.params });
  try {
    if (request.method === 'initialize') {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: {} } },
      }));
      return;
    }
    if (request.method === 'session/new') {
      if (fs.existsSync(path.join(home, 'fail-create'))) {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'creation failed' } }));
        return;
      }
      capturedMcpServers = request.params?.mcpServers ?? [];
      fs.writeFileSync(path.join(home, 'last-mcp.json'), JSON.stringify(capturedMcpServers));
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: { sessionId: 'native-agy-session-1', configOptions: options() },
      }));
      return;
    }
    if (request.method === 'session/load') {
      capturedMcpServers = request.params?.mcpServers ?? [];
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: { sessionId: request.params.sessionId, configOptions: options() },
      }));
      return;
    }
    if (request.method === 'session/set_config_option') {
      if (request.params?.configId === 'model') current = request.params.value;
      if (request.params?.configId === 'thought_level') effort = request.params.value;
      console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { configOptions: options() } }));
      return;
    }
    if (request.method === 'session/prompt') {
      let mcpReport = { queried: false };
      if (capturedMcpServers.length > 0 && capturedMcpServers[0].name === 'cordisx-continuation') {
        const res = await queryMcpServer(capturedMcpServers[0], [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cordisx_continuation_history', arguments: { limit: 10 } } },
        ]);
        fs.writeFileSync(path.join(home, 'mcp-result.json'), JSON.stringify(res));
        mcpReport = { queried: true, count: res.length };
      }
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: request.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(mcpReport) } },
        },
      }));
      console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } }));
      return;
    }
    if (request.id !== undefined) {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }));
    }
  } catch (error) {
    if (request.id !== undefined) {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32000, message: error && error.message ? error.message : 'failed' },
      }));
    }
  }
});
`

const actor: PlatformContinuationHostActor = {
  actorKey: 'owner:conversations-plugin:default',
  pluginId: 'conversations-plugin',
  profileId: 'default',
}

async function makeEnvFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-codex-agy-cont-'))
  tempDirs.push(root)
  await writeFile(path.join(root, 'agy'), agyFixtureScript)
  await chmod(path.join(root, 'agy'), 0o755)
  await writeFile(
    path.join(root, 'models.json'),
    JSON.stringify([
      { value: 'model-a', name: 'Model A' },
      { value: 'model-b', name: 'Model B' },
    ]),
  )
  const stateDir = path.join(root, 'state')
  const runtimeDir = localPlatformRuntime('default', path.join(root, 'composition'), root)
  const env = {
    PATH: `${root}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`,
    HOME: root,
  }
  return { root, stateDir, runtimeConfig: runtimeDir, env }
}

function makeCodexThread(cwd: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'codex-thread-1',
    modelProvider: 'codex-svc',
    model: 'gpt-5-codex',
    cwd,
    archived: false,
    status: { type: 'idle' },
    sandbox: { type: 'readOnly' },
    approvalPolicy: 'on-request',
    activePermissionProfile: null,
    turns: [
      {
        id: 't1',
        status: 'completed',
        items: [
          {
            type: 'userMessage',
            content: [
              { type: 'text', text: 'Inspect auth bug' },
              { type: 'localImage', path: '/tmp/screenshot.png' },
            ],
          },
          { type: 'reasoning' },
          { type: 'agentMessage', text: 'Reviewed auth token flow.' },
          { type: 'commandExecution', command: 'npm test', exitCode: 0 },
        ],
      },
    ],
    ...overrides,
  }
}

// The synthetic ACP fixture exposes only its one explicitly authorized history reader.
const fixtureSourceProof: ServicePlatformContinuationAuthority['inspectCodexSourceConfiguration'] = async (
  _id,
  thread,
) => {
  if (!thread.sandbox || !thread.approvalPolicy || thread.activePermissionProfile !== null) return undefined
  return { compatibleWithAgy: true, configFingerprint: JSON.stringify([thread.sandbox, thread.approvalPolicy]) }
}

describe('Codex to local AGY linked continuation backend adapter', () => {
  it('omits continuation capability when Host identity/permission authority is missing', async () => {
    const f = await makeEnvFixture()
    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'codex-svc', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }],
        }),
        nativeRequest: vi.fn(async () => ({ thread: makeCodexThread(f.root) })) as never,
        instance: () => 'inst-1',
      },
      stateDirectory: f.stateDir,
      generation: 'gen-1',
      localRuntime: f.runtimeConfig,
      localRuntimeEnvironment: f.env,
    })
    try {
      expect(platform.continuation).toBeUndefined()
      await expect(readFile(path.join(f.stateDir, 'platform-continuations.json'), 'utf8')).rejects.toThrow()
    } finally {
      await platform.close()
    }
  })

  it('does not expose continuation without a durable source-fence authority', async () => {
    const f = await makeEnvFixture()
    const incomplete = {
      authorizeContinuation: async () => ({ authorized: true as const, permissionRevision: 'test' }),
      authorizeHistoryRead: async () => true,
      isChannelSession: async () => false,
    } as unknown as ServicePlatformContinuationAuthority
    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({ providers: [] }),
        nativeRequest: vi.fn() as never,
        instance: () => 'inst-1',
      },
      stateDirectory: f.stateDir,
      generation: 'gen-1',
      localRuntime: f.runtimeConfig,
      localRuntimeEnvironment: f.env,
      continuation: incomplete,
    })
    try {
      expect(platform.continuation).toBeUndefined()
    } finally {
      await platform.close()
    }
  })

  it('links a Codex fixture to an AGY ACP fixture, serves active-turn scoped history, and fails closed afterwards', async () => {
    const f = await makeEnvFixture()
    let thread = makeCodexThread(f.root)
    let readAuthorized = true
    let sourceFenceCurrent = true
    let backendInstance: string | undefined = 'inst-1'

    const authority: ServicePlatformContinuationAuthority = {
      runWithSourceFence: async (_input, execute) => await execute(() => sourceFenceCurrent),
      authorizeContinuation: async () => ({
        authorized: true,
        permissionRevision: 'perm-rev-1',
        authorizedCategories: ['user-text'],
      }),
      authorizeHistoryRead: async () => readAuthorized,
      isChannelSession: async () => false,
      inspectCodexSourceConfiguration: fixtureSourceProof,
    }

    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'codex-svc', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }],
        }),
        nativeRequest: vi.fn(async (method) => {
          if (method === 'thread/read') return { thread }
          throw new Error(`unexpected method ${method}`)
        }) as never,
        instance: () => backendInstance,
      },
      stateDirectory: f.stateDir,
      generation: 'gen-1',
      localRuntime: f.runtimeConfig,
      localRuntimeEnvironment: f.env,
      continuation: authority,
    })

    try {
      expect(platform.continuation).toBeDefined()

      // Ordinary non-continuation AGY session creation must NOT receive cordisx-continuation MCP.
      const ordinary = await platform.createTask({
        model: { providerId: 'agy-local', modelId: 'model-a' },
        cwd: f.root,
      })
      expect(ordinary.ok).toBe(true)
      const ordinaryMcp = JSON.parse(await readFile(path.join(f.root, 'last-mcp.json'), 'utf8'))
      expect(ordinaryMcp).toEqual([])

      // A source without a stable backend identity cannot be fenced to its owner.
      backendInstance = undefined
      const missingIdentity = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked',
      })
      expect(missingIdentity.ok).toBe(false)
      backendInstance = 'inst-1'

      // Unsupported targets (Codex->Codex) and unsupported mode (fork) fail cleanly.
      const badFork = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'fork',
      })
      expect(badFork.ok).toBe(false)

      const badTarget = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'codex-svc', modelId: 'gpt-5-codex' },
        mode: 'linked',
      })
      expect(badTarget).toMatchObject({ ok: false, error: { code: 'adapter-unavailable' } })
      if (!ordinary.ok) throw Error('Expected the ordinary ACP fixture')
      expect(
        await platform.continuation!.preview(actor, {
          contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
          source: ordinary.value.ref,
          target: { providerId: 'agy-local', modelId: 'model-b' },
          mode: 'linked',
        }),
      ).toMatchObject({ ok: false, error: { code: 'adapter-unavailable' } })

      // Preview Codex -> agy-local linked continuation.
      const settings = {
        contract: 'cordisx.platform-creation-settings/v1',
        schemaVersion: 1,
        reasoningEffort: 'high',
      } as const
      const disclosure = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked',
        settings,
      })
      expect(disclosure.ok).toBe(true)
      if (!disclosure.ok) return
      expect(disclosure.value.destination).toEqual({
        runtimeId: 'agy',
        runtimeLabel: 'AGY',
        serviceId: 'native:agy',
        serviceLabel: 'AGY',
      })
      expect(disclosure.value.mode).toBe('linked')
      expect(disclosure.value.settings).toEqual(settings)
      if (disclosure.value.mode === 'linked') {
        expect(disclosure.value.historyCategories).toEqual(['user-text'])
      }
      expect(disclosure.value.omitted).toEqual(['attachment', 'raw-reasoning', 'encrypted-reasoning', 'not-authorized'])

      // Start continuation -> creates real ACP AGY session without sending any business prompt.
      const continuationRequest = {
        contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
        operationId: 'op-cont-1',
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked' as const,
        settings,
        historyCategories: ['user-text'] as const,
        disclosureDigest: disclosure.value.disclosureDigest,
      }
      const changedEffort = await platform.continuation!.start(actor, {
        ...continuationRequest,
        operationId: 'changed-effort',
        settings: { ...settings, reasoningEffort: 'low' },
      })
      expect(changedEffort).toMatchObject({ ok: true, value: { state: 'rejected', code: 'DISCLOSURE_STALE' } })
      const missingChoice = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: continuationRequest.source,
        target: continuationRequest.target,
        mode: 'linked',
        settings: { ...settings, reasoningEffort: 'max' },
      })
      expect(missingChoice.ok).toBe(false)
      sourceFenceCurrent = false
      expect(await platform.continuation!.start(actor, continuationRequest)).toMatchObject({
        ok: false,
        error: { code: 'adapter-unavailable' },
      })
      sourceFenceCurrent = true
      const started = await platform.continuation!.start(actor, continuationRequest)
      expect(started.ok).toBe(true)
      if (!started.ok || started.value.state !== 'applied') {
        throw new Error(`Expected applied continuation, got ${JSON.stringify(started)}`)
      }
      expect(started.value.settingsStatus).toBe('applied')
      const replay = await platform.continuation!.reconcile(actor, { operationId: continuationRequest.operationId })
      expect(replay).toEqual(started)
      const destRef = started.value.destination
      expect(destRef.providerId).toBe('agy-local')

      const contMcp = JSON.parse(await readFile(path.join(f.root, 'last-mcp.json'), 'utf8'))
      expect(contMcp).toHaveLength(1)
      expect(contMcp[0].name).toBe('cordisx-continuation')

      const traceBeforeTurn = (await readFile(path.join(f.root, 'trace.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(traceBeforeTurn.filter((entry) => entry.method === 'session/prompt')).toHaveLength(0)
      expect(traceBeforeTurn).toContainEqual(
        expect.objectContaining({
          method: 'session/set_config_option',
          params: expect.objectContaining({ configId: 'thought_level', value: 'high' }),
        }),
      )

      // Calling the continuation MCP socket directly outside an active turn must fail closed.
      const { spawn } = await import('node:child_process')
      const callMcpDirect = async () =>
        await new Promise<unknown[]>((resolve, reject) => {
          const child = spawn(contMcp[0].command, contMcp[0].args, { env: f.env, stdio: ['pipe', 'pipe', 'pipe'] })
          const out: unknown[] = []
          const rl = createInterface({ input: child.stdout })
          let settled = false
          const timer = setTimeout(() => finish(new Error('MCP_DIRECT_TIMEOUT')), 5_000)
          const finish = (error: unknown, value?: unknown[]) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            rl.close()
            child.kill()
            if (error) reject(error)
            else resolve(value ?? out)
          }
          rl.on('line', (line) => {
            try {
              out.push(JSON.parse(line))
              if (out.length >= 2) finish(undefined, out)
            } catch (error) {
              finish(error)
            }
          })
          child.on('error', (error) => finish(error))
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
          child.stdin.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: 'cordisx_continuation_history', arguments: {} },
            }) + '\n',
          )
        })

      const idleCall = await callMcpDirect()
      expect(idleCall[1]).toMatchObject({
        result: { isError: true, content: [{ type: 'text', text: '{"status":"unavailable"}' }] },
      })

      // Now submit a turn to AGY; during session/prompt our AGY fixture calls cordisx_continuation_history!
      const turnStarted = await platform.submitTurn({ session: destRef, message: 'Continue debugging auth' })
      expect(turnStarted.ok).toBe(true)

      await vi.waitFor(async () => {
        const read = await platform.readTask({ session: destRef })
        expect(read.ok && read.value.turns.at(-1)?.state).toBe('completed')
      })

      const mcpResponses = JSON.parse(await readFile(path.join(f.root, 'mcp-result.json'), 'utf8'))
      expect(mcpResponses[1].result.tools).toEqual([
        expect.objectContaining({ name: 'cordisx_continuation_history' }),
      ])
      expect(mcpResponses[2].result.isError).toBe(false)
      const historyPage = JSON.parse(mcpResponses[2].result.content[0].text)
      expect(historyPage.entries).toEqual([{ category: 'user-text', text: 'Inspect auth bug' }])
      expect(historyPage.omitted).toEqual([
        'attachment',
        'raw-reasoning',
        'encrypted-reasoning',
        'not-authorized',
      ])

      // After turn ends, calling MCP again fails closed.
      const postTurnCall = await callMcpDirect()
      expect(postTurnCall[1]).toMatchObject({
        result: { isError: true, content: [{ type: 'text', text: '{"status":"unavailable"}' }] },
      })

      // Revoking read authorization or mutating Codex source invalidates future active-turn reads too.
      readAuthorized = false
      const revokedTurn = await platform.submitTurn({ session: destRef, message: 'Try reading again' })
      expect(revokedTurn.ok).toBe(true)
      await vi.waitFor(async () => {
        const read = await platform.readTask({ session: destRef })
        expect(read.ok && read.value.turns.length).toBe(2)
        expect(read.ok && read.value.turns.at(-1)?.state).toBe('completed')
      })
      const revokedResponses = JSON.parse(await readFile(path.join(f.root, 'mcp-result.json'), 'utf8'))
      expect(revokedResponses[2].result.isError).toBe(true)

      readAuthorized = true
      thread = makeCodexThread(f.root, {
        turns: [{
          id: 't1',
          status: 'completed',
          items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Mutated source' }] }],
        }],
      })
      const driftedTurn = await platform.submitTurn({ session: destRef, message: 'Try after source drift' })
      expect(driftedTurn.ok).toBe(true)
      await vi.waitFor(async () => {
        const read = await platform.readTask({ session: destRef })
        expect(read.ok && read.value.turns.length).toBe(3)
        expect(read.ok && read.value.turns.at(-1)?.state).toBe('completed')
      })
      const driftedResponses = JSON.parse(await readFile(path.join(f.root, 'mcp-result.json'), 'utf8'))
      expect(driftedResponses[2].result.isError).toBe(true)

      // Keep backendInstance non-undefined through teardown.
      expect(backendInstance).toBe('inst-1')
    } finally {
      await platform.close()
    }
  })

  it('rejects Channel-owned, active, or unconfigured Codex sources and fences unknown ACP outcomes across reopen', async () => {
    const f = await makeEnvFixture()
    let thread = makeCodexThread(f.root)
    let isChannel = false

    const makeAuthority = (): ServicePlatformContinuationAuthority => ({
      runWithSourceFence: async (_input, execute) => await execute(() => true),
      authorizeContinuation: async () => ({ authorized: true, permissionRevision: 'perm-1' }),
      authorizeHistoryRead: async () => true,
      isChannelSession: async () => isChannel,
      inspectCodexSourceConfiguration: fixtureSourceProof,
    })

    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'codex-svc', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }],
        }),
        nativeRequest: vi.fn(async () => ({ thread })) as never,
        instance: () => 'inst-1',
      },
      stateDirectory: f.stateDir,
      generation: 'gen-1',
      localRuntime: f.runtimeConfig,
      localRuntimeEnvironment: f.env,
      continuation: makeAuthority(),
    })

    let failedOperationDigest = ''
    try {
      // Channel-owned source is forbidden.
      isChannel = true
      const chanPreview = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked',
      })
      expect(chanPreview.ok).toBe(false)
      isChannel = false

      // Busy source is rejected.
      thread = makeCodexThread(f.root, { status: { type: 'active' } })
      const busyPreview = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked',
      })
      expect(busyPreview.ok).toBe(false)

      // Source without verifiable sandbox/approval config fails closed.
      thread = makeCodexThread(f.root, { sandbox: undefined, approvalPolicy: undefined })
      const unconfiguredPreview = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked',
      })
      expect(unconfiguredPreview.ok).toBe(false)

      // A new-task default is not proof of this source session's approval policy.
      thread = makeCodexThread(f.root, { approvalPolicy: undefined })
      const missingApproval = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked',
      })
      expect(missingApproval.ok).toBe(false)

      // Valid source -> get disclosure, then simulate failure inside ACP session/new -> persists `unknown`.
      thread = makeCodexThread(f.root)
      const okPreview = await platform.continuation!.preview(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked',
      })
      expect(okPreview.ok).toBe(true)
      if (!okPreview.ok) return
      failedOperationDigest = okPreview.value.disclosureDigest

      await writeFile(path.join(f.root, 'fail-create'), '1')
      const uncertainStart = await platform.continuation!.start(actor, {
        contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
        operationId: 'op-fail-1',
        source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
        target: { providerId: 'agy-local', modelId: 'model-b' },
        mode: 'linked',
        historyCategories: ['user-text'],
        disclosureDigest: failedOperationDigest,
      })
      expect(uncertainStart).toEqual({
        ok: true,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'unknown',
          operationId: 'op-fail-1',
        },
      })
    } finally {
      await platform.close()
    }

    // Reopen owner with Store.open -> verify `unknown` persists, never auto-retries on start/reconcile.
    await rm(path.join(f.root, 'fail-create'), { force: true })
    const reopened = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'codex-svc', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }],
        }),
        nativeRequest: vi.fn(async () => ({ thread })) as never,
        instance: () => 'inst-2',
      },
      stateDirectory: f.stateDir,
      generation: 'gen-2',
      localRuntime: f.runtimeConfig,
      localRuntimeEnvironment: f.env,
      continuation: makeAuthority(),
    })
    try {
      expect(await reopened.continuation!.reconcile(actor, { operationId: 'op-fail-1' })).toEqual({
        ok: true,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'unknown',
          operationId: 'op-fail-1',
        },
      })
      expect(
        await reopened.continuation!.start(actor, {
          contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
          operationId: 'op-fail-1',
          source: { providerId: 'codex-svc', remoteSessionId: 'codex-thread-1' },
          target: { providerId: 'agy-local', modelId: 'model-b' },
          mode: 'linked',
          historyCategories: ['user-text'],
          disclosureDigest: failedOperationDigest,
        }),
      ).toEqual({
        ok: true,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'unknown',
          operationId: 'op-fail-1',
        },
      })
    } finally {
      await reopened.close()
    }
  })
})
