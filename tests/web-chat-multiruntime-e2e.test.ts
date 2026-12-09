import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { headlessWebContinuation } from '../packages/cli/src/cli/headless-web-continuation.js'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { ServiceContinuationSourceOwner } from '../packages/cli/src/cli/service-continuation-source-owner.js'
import { createHeadlessManagedCodexRoutes } from '../packages/cli/src/launcher/headless-managed-codex-routes.js'
import { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/index.js'
import {
  CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
} from '../packages/cli/src/platform-continuation.js'
import { validRuntimeCatalog } from '../packages/cli/src/platform-runtime-catalog.js'
import { localPlatformRuntime } from '../packages/cli/src/providers/local-acp-provider.js'

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function makeMockAcpCliScript(options: {
  readonly agentName: string
  readonly version: string
  readonly defaultModel: string
  readonly models: readonly { readonly value: string; readonly name: string }[]
  readonly effortId: 'effort' | 'thought_level'
}): string {
  return `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  console.log(${JSON.stringify(options.version)});
  process.exit(0);
}

let currentModel = ${JSON.stringify(options.defaultModel)};
let currentEffort = 'medium';
let mcpServers = [];
let sessionCounter = 0;

const flagModelIdx = process.argv.indexOf('-m');
if (flagModelIdx >= 0 && process.argv[flagModelIdx + 1]) {
  currentModel = process.argv[flagModelIdx + 1];
}
const flagEffortIdx = process.argv.indexOf('--model-reasoning-effort');
if (flagEffortIdx >= 0 && process.argv[flagEffortIdx + 1]) {
  currentEffort = process.argv[flagEffortIdx + 1];
}

const configOptions = () => [
  {
    id: 'model',
    type: 'select',
    currentValue: currentModel,
    options: ${JSON.stringify(options.models)},
  },
  {
    id: ${JSON.stringify(options.effortId)},
    type: 'select',
    currentValue: currentEffort,
    options: ['low', 'medium', 'high', 'xhigh'].map(value => ({ value, name: value })),
  },
  {
    id: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }],
  },
];

async function queryContinuationMcp(server) {
  return await new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args, { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    let settled = false;
    const calls = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cordisx_continuation_history', arguments: { limit: 10 } } },
    ];
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('MCP_TIMEOUT'));
    }, 8000);
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      err ? reject(err) : resolve(val);
    };
    readline.createInterface({ input: child.stdout }).on('line', line => {
      try {
        responses.push(JSON.parse(line));
        if (responses.length >= calls.length) finish(null, responses);
      } catch (err) {
        finish(err);
      }
    });
    child.on('error', finish);
    for (const c of calls) child.stdin.write(JSON.stringify(c) + '\\n');
  });
}

readline.createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  try {
    if (req.method === 'initialize') {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: ${JSON.stringify(options.agentName)}, version: ${JSON.stringify(options.version)} },
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } },
        },
      }));
      return;
    }
    if (req.method === 'session/new') {
      mcpServers = req.params?.mcpServers ?? [];
      const sid = ${JSON.stringify(options.agentName)} + '-sess-' + (++sessionCounter);
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: { sessionId: sid, configOptions: configOptions() },
      }));
      return;
    }
    if (req.method === 'session/load') {
      mcpServers = req.params?.mcpServers ?? [];
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: { sessionId: req.params.sessionId, configOptions: configOptions() },
      }));
      return;
    }
    if (req.method === 'session/set_config_option') {
      if (req.params?.configId === 'model') currentModel = req.params.value;
      if (req.params?.configId === 'effort' || req.params?.configId === 'thought_level') {
        currentEffort = req.params.value;
      }
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: { configOptions: configOptions() },
      }));
      return;
    }
    if (req.method === 'session/prompt') {
      let historyText = 'no-mcp';
      const contMcp = mcpServers.find(s => s.name === 'cordisx-continuation');
      if (contMcp) {
        const res = await queryContinuationMcp(contMcp);
        historyText = JSON.stringify(res[1]?.result ?? {});
      }
      const promptText = Array.isArray(req.params?.prompt)
        ? req.params.prompt.map(p => p.text || '').join(' ')
        : '';
      const reply = '[' + ${
    JSON.stringify(options.agentName)
  } + ':' + currentModel + ':' + currentEffort + '] ' + promptText + ' | history=' + historyText;
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: req.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
        },
      }));
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: { stopReason: 'end_turn' },
      }));
      return;
    }
    if (req.id !== undefined) {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }));
    }
  } catch (err) {
    if (req.id !== undefined) {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32000, message: err && err.message ? err.message : 'failed' },
      }));
    }
  }
});
`
}

async function waitForCompletedTurn(
  read: () => Promise<
    {
      readonly ok: boolean
      readonly value?: {
        readonly turns: readonly {
          readonly state: string
          readonly items: readonly { readonly kind: string; readonly text?: string }[]
        }[]
      }
    }
  >,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await read()
    if (res.ok && res.value && res.value.turns.length > 0 && res.value.turns.every(t => t.state === 'completed')) {
      return res.value
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error('Timed out waiting for turn completion')
}

describe('Web Chat E2E: multi-runtime create, model-service switch, and runtime switch (#136)', () => {
  it('projects managed Codex services dynamically without mutating config.toml', async () => {
    const disposed = vi.fn()
    const routes = createHeadlessManagedCodexRoutes(
      {
        owns: id => id === 'aiden' || id === 'fm-ark',
        catalog: async () => [
          {
            providerId: 'aiden',
            title: 'Aiden Gateway',
            defaultModelId: 'gpt-5.4-aiden',
            models: [{ id: 'gpt-5.4-aiden', label: 'GPT-5.4 Aiden' }],
          },
          {
            providerId: 'fm-ark',
            title: '字节云方舟',
            models: [{ id: 'doubao-seed-2.0', label: 'Doubao Seed 2.0' }],
          },
        ],
        connect: async (id, model) => ({
          baseUrl: `http://127.0.0.1:18398/${id}`,
          headers: { authorization: `Bearer token-for-${id}-${model}`, 'x-tenant': 'bytedance' },
          protocols: ['openai-responses'],
          dispose: disposed,
        }),
      },
      [],
    )

    const listed = await routes.listProviders(new Set(['openai', 'deepseek']))
    expect(listed.map(p => ({ id: p.providerId, title: p.title, defaultModelId: p.defaultModelId }))).toEqual([
      { id: 'aiden', title: 'Aiden Gateway', defaultModelId: 'gpt-5.4-aiden' },
      { id: 'fm-ark', title: '字节云方舟', defaultModelId: 'doubao-seed-2.0' },
    ])

    const prepared = await routes.prepareRequest(
      'thread/start',
      { modelProvider: 'aiden', model: 'gpt-5.4-aiden', cwd: '/work' },
      async () => undefined,
      new Set(['deepseek']),
    )
    expect(prepared).toMatchObject({
      modelProvider: 'aiden',
      model: 'gpt-5.4-aiden',
      cwd: '/work',
      config: {
        'model_providers.aiden': {
          name: 'Aiden Gateway',
          base_url: 'http://127.0.0.1:18398/aiden',
          wire_api: 'responses',
          http_headers: {
            authorization: 'Bearer token-for-aiden-gpt-5.4-aiden',
            'x-tenant': 'bytedance',
          },
        },
      },
    })

    // Native config.toml providers in skipProviderIds pass through untouched.
    const passthrough = await routes.prepareRequest(
      'thread/start',
      { modelProvider: 'deepseek', model: 'deepseek-chat', cwd: '/work' },
      async () => undefined,
      new Set(['deepseek']),
    )
    expect(passthrough).toEqual({ modelProvider: 'deepseek', model: 'deepseek-chat', cwd: '/work' })

    routes.close()
    expect(disposed).toHaveBeenCalledOnce()
  })

  it(
    'runs E2E create, model-service continuation, and cross-runtime continuation across Codex, AGY, Claude Code, and Aiden',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'cx-webchat-e2e-'))
      tempDirs.push(root)
      const binDir = path.join(root, 'bin')
      const workDir = path.join(root, 'workspace')
      const stateDir = path.join(root, 'state')
      const codexHome = path.join(root, 'codex-home')
      const configPath = path.join(root, 'config.json')
      await mkdir(binDir, { recursive: true })
      await mkdir(workDir, { recursive: true })
      await mkdir(path.join(codexHome, 'sessions', '2026', '12', '08'), { recursive: true })
      await writeFile(
        configPath,
        JSON.stringify({ version: 1, providers: [], environmentVariables: [], mcp: [], apps: {} }),
      )

      // Install hermetic mock binaries for agy, claude-agent-acp, and aiden
      const agyBin = path.join(binDir, 'agy')
      const claudeBin = path.join(binDir, 'claude-agent-acp')
      const aidenBin = path.join(binDir, 'aiden')
      await writeFile(
        agyBin,
        makeMockAcpCliScript({
          agentName: 'agy',
          version: '1.5.26',
          defaultModel: 'gemini-4-neon',
          models: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
          effortId: 'thought_level',
        }),
      )
      await writeFile(
        claudeBin,
        makeMockAcpCliScript({
          agentName: '@agentclientprotocol/claude-agent-acp',
          version: '0.113.0',
          defaultModel: 'sonnet',
          models: [
            { value: 'sonnet', name: 'Sonnet 5.5' },
            { value: 'opus', name: 'Opus 5.5' },
          ],
          effortId: 'effort',
        }),
      )
      await writeFile(
        aidenBin,
        makeMockAcpCliScript({
          agentName: 'tmates',
          version: '1.8.45',
          defaultModel: 'gpt-6.1-sol',
          models: [
            { value: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
            { value: 'doubao-aiden-pro', name: 'Doubao Aiden Pro' },
          ],
          effortId: 'thought_level',
        }),
      )
      await Promise.all([chmod(agyBin, 0o755), chmod(claudeBin, 0o755), chmod(aidenBin, 0o755)])

      // Seed a pre-existing historical session on disk (retired provider `dyai-gateway`)
      const historicalId = '01a23af7-0000-7000-8000-000000000099'
      const rolloutFile = path.join(
        codexHome,
        'sessions',
        '2026',
        '12',
        '08',
        `rollout-2026-12-08-${historicalId}.jsonl`,
      )
      await writeFile(
        rolloutFile,
        [
          JSON.stringify({
            timestamp: '2026-12-08T10:00:00.000Z',
            type: 'session_meta',
            payload: { id: historicalId, cwd: workDir, model_provider: 'dyai-gateway', model: 'legacy-gpt' },
          }),
          JSON.stringify({
            timestamp: '2026-12-08T10:00:01.000Z',
            type: 'event_msg',
            payload: { type: 'user_message', message: 'Legacy historical architecture context' },
          }),
          JSON.stringify({
            timestamp: '2026-12-08T10:00:02.000Z',
            type: 'event_msg',
            payload: { type: 'agent_message', message: 'Historical summary ready for continuation.' },
          }),
        ].join('\n') + '\n',
      )

      // In-memory mock Codex app-server backing `openai`, `aiden` (managed), and `deepseek` (config.toml)
      const codexThreads = new Map<string, Record<string, unknown>>()
      // Seed a pre-existing Codex Desktop thread that has NO entry in ChatExecutionPreferences!
      codexThreads.set('preexisting-codex-1', {
        id: 'preexisting-codex-1',
        modelProvider: 'openai',
        model: 'gpt-5.4',
        cwd: workDir,
        archived: false,
        status: { type: 'idle' },
        turns: [
          {
            id: 'turn-pre-1',
            status: 'completed',
            items: [
              { type: 'userMessage', content: [{ type: 'text', text: 'Preexisting Codex Desktop prompt' }] },
              { type: 'agentMessage', text: 'Preexisting Codex Desktop answer' },
            ],
          },
        ],
      })

      let nextCodexId = 1
      let backendInstance: string | undefined = 'backend-gen-1'
      const env: NodeJS.ProcessEnv = {
        PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`,
        HOME: root,
        CORDISX_CLAUDE_ACP_EXECUTABLE: claudeBin,
        CORDISX_AIDEN_EXECUTABLE: aidenBin,
      }

      const owner = new ServiceContinuationSourceOwner(stateDir)
      const localHistory = new LocalMultiRuntimeHistoryCatalog({
        cacheDirectory: stateDir,
        codexHome,
        prewarm: false,
      })
      const preferences = {
        settled: async () => {},
        observationConfirmed: () => false,
        hasUncertainNativeEffect: () => false,
        read: () => undefined,
      }
      const webCont = headlessWebContinuation({
        owner,
        stateDirectory: stateDir,
        configPath,
        env,
        source: () => ({
          preferences: preferences as never,
          backend: backendInstance,
          workMode: () => 'default',
        }),
        channel: () =>
          ({
            snapshot: () => ({
              externalSessions: {},
              bindings: {},
              jobs: {},
              taskSettings: {},
              continuations: {},
              liveTakeovers: {},
            }),
          }) as never,
      })

      const platform = createServiceCodexPlatform({
        backend: {
          instance: () => backendInstance,
          models: async () => ({
            providers: [
              {
                providerId: 'openai',
                title: 'Codex 官方',
                defaultModelId: 'gpt-5.4',
                models: [
                  {
                    id: 'gpt-5.4',
                    label: 'GPT-5.4',
                    reasoningCapabilities: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
                  },
                ],
              },
              {
                providerId: 'aiden',
                title: 'Aiden Managed',
                defaultModelId: 'gpt-5.4-aiden',
                models: [
                  {
                    id: 'gpt-5.4-aiden',
                    label: 'GPT-5.4 Aiden',
                    reasoningCapabilities: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
                  },
                ],
              },
              {
                providerId: 'deepseek',
                title: 'DeepSeek',
                defaultModelId: 'deepseek-reasoner',
                models: [{ id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }],
              },
            ],
          }),
          nativeRequest: vi.fn(async (method: string, params: Readonly<Record<string, unknown>>) => {
            if (method === 'thread/start') {
              const id = `codex-created-${nextCodexId++}`
              const thread = {
                id,
                modelProvider: params.modelProvider ?? 'openai',
                model: params.model ?? 'gpt-5.4',
                cwd: params.cwd ?? workDir,
                archived: false,
                status: { type: 'idle' },
                sandbox: { type: 'readOnly', networkAccess: false },
                approvalPolicy: params.approvalPolicy ?? 'on-request',
                approvalsReviewer: params.approvalsReviewer ?? 'user',
                serviceTier: params.serviceTier ?? null,
                activePermissionProfile: null,
                turns: [],
              }
              codexThreads.set(id, thread)
              return {
                thread,
                model: thread.model,
                modelProvider: thread.modelProvider,
                cwd: thread.cwd,
                serviceTier: thread.serviceTier,
                approvalsReviewer: thread.approvalsReviewer,
                approvalPolicy: thread.approvalPolicy,
                sandbox: thread.sandbox,
                activePermissionProfile: thread.activePermissionProfile,
                reasoningEffort:
                  (params.config as { model_reasoning_effort?: string } | undefined)?.model_reasoning_effort
                    ?? 'medium',
              }
            }
            if (method === 'thread/read') {
              const thread = codexThreads.get(String(params.threadId))
              if (!thread) throw new Error('thread not found')
              return { thread }
            }
            if (method === 'turn/start') {
              const thread = codexThreads.get(String(params.threadId))
              if (!thread) throw new Error('thread not found')
              const turnId = `codex-turn-${Date.now()}`
              const textInput = Array.isArray(params.input)
                ? (params.input as { text?: string }[]).map(i => i.text ?? '').join('')
                : ''
              ;(thread.turns as unknown[]).push({
                id: turnId,
                status: 'completed',
                items: [
                  { type: 'userMessage', content: [{ type: 'text', text: textInput }] },
                  {
                    type: 'agentMessage',
                    text: `[codex:${String(thread.modelProvider)}:${String(thread.model)}] ${textInput}`,
                  },
                ],
              })
              return { turn: { id: turnId, status: 'inProgress' } }
            }
            return { data: [], nextCursor: null }
          }) as never,
        },
        stateDirectory: stateDir,
        generation: 'e2e-gen-1',
        localRuntime: localPlatformRuntime('default', configPath, root),
        localRuntimeEnvironment: env,
        localRuntimeConfigPath: configPath,
        nativeExternalRuntimes: true,
        localHistory,
        continuationOwner: owner,
        webContinuation: webCont,
      })

      const webFence = { source: 'web' as const, isCurrent: () => true }
      const actor = {
        actorKey: 'owner:conversations:default',
        pluginId: 'conversations',
        profileId: 'default',
      }

      const authorizeAndRunContinuation = async (input: {
        readonly source: { readonly providerId: string; readonly remoteSessionId: string }
        readonly target: { readonly providerId: string; readonly modelId: string }
        readonly settings?: {
          readonly contract: 'cordisx.platform-creation-settings/v1'
          readonly schemaVersion: 1
          readonly reasoningEffort: string
        }
      }) => {
        const access = {
          actor,
          revision: 'policy-rev-1',
          selection: { source: input.source, target: input.target },
          policyCurrent: () => true,
          current: () => true,
          allowsTarget: (cwd: string) => cwd === workDir,
        }
        const preview = await platform.webContinuation!.preview(access, {
          contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
          source: input.source,
          target: input.target,
          mode: 'linked',
          ...(input.settings ? { settings: input.settings } : {}),
        })
        expect(preview.ok).toBe(true)
        if (!preview.ok) throw new Error(preview.error.message)

        const operationId = `op-${Math.random().toString(36).slice(2)}`
        const start = await platform.webContinuation!.start(
          {
            ...access,
            reviewed: {
              kind: 'start-session-continuation-v1',
              pluginId: actor.pluginId,
              sourceLocator: 'a'.repeat(64),
              artifactIntegrity: `sha256:${'b'.repeat(64)}`,
              moduleGeneration: 'mod-1',
              request: {
                contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
                operationId,
                source: input.source,
                target: input.target,
                mode: 'linked',
                historyCategories: ['user-text', 'assistant-text'],
                disclosureDigest: preview.value.disclosureDigest,
                ...(input.settings ? { settings: input.settings } : {}),
              },
            },
          },
          {
            contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
            operationId,
            source: input.source,
            target: input.target,
            mode: 'linked',
            historyCategories: ['user-text', 'assistant-text'],
            disclosureDigest: preview.value.disclosureDigest,
            ...(input.settings ? { settings: input.settings } : {}),
          },
        )
        expect(start.ok).toBe(true)
        if (!start.ok) throw new Error(start.error.message)
        if (start.value.state !== 'applied') {
          throw new Error(`Continuation rejected: ${JSON.stringify({ start: start.value, preview: preview.value })}`)
        }
        return start.value.destination
      }

      try {
        // =========================================================================
        // FLOW A: Runtime Targets Discovery & Creating New Conversations Across All 4 Runtimes
        // =========================================================================
        const runtimeCatalog = await platform.listRuntimeTargets!()
        expect(runtimeCatalog.ok).toBe(true)
        if (!runtimeCatalog.ok) throw new Error('runtimeCatalog failed')
        expect(validRuntimeCatalog(runtimeCatalog.value)).toBe(true)

        const runtimeIds = new Set(runtimeCatalog.value.targets.map(t => t.runtimeId))
        expect([...runtimeIds].sort()).toEqual(['agy', 'aiden', 'claude-code', 'codex'])

        const codexServices = new Set(
          runtimeCatalog.value.targets.filter(t => t.runtimeId === 'codex').map(t => t.serviceId),
        )
        expect([...codexServices].sort()).toEqual(['aiden', 'deepseek', 'openai'])

        // Create + Read + Submit on Codex (`aiden` managed service), AGY, Claude Code, and Aiden
        for (
          const spec of [
            { providerId: 'openai', modelId: 'gpt-5.4', expectedHostId: 'codex-local:openai', msg: 'Hello OpenAI' },
            {
              providerId: 'aiden',
              modelId: 'gpt-5.4-aiden',
              expectedHostId: 'codex-local:aiden',
              msg: 'Hello Managed Aiden',
            },
            {
              providerId: 'agy-local',
              modelId: 'gemini-4-neon',
              expectedHostId: 'agy-local',
              msg: 'Hello Antigravity',
            },
            {
              providerId: 'claude-code-local',
              modelId: 'sonnet',
              expectedHostId: 'claude-code-local',
              msg: 'Hello Claude Code',
            },
            {
              providerId: 'acp-aiden',
              modelId: 'gpt-6.1-sol',
              expectedHostId: 'acp-aiden',
              msg: 'Hello Aiden Runtime',
            },
          ]
        ) {
          const created = await platform.withExactProviderGeneration!(
            spec.providerId,
            adapter =>
              adapter.createTask(
                { model: { providerId: spec.providerId, modelId: spec.modelId }, cwd: workDir },
                webFence,
              ),
          )
          expect(created.ok).toBe(true)
          if (!created.ok) throw new Error(`Create failed for ${spec.providerId}`)
          expect(created.value.hostId).toBe(spec.expectedHostId)
          expect(created.value.ref.providerId).toBe(spec.providerId)
          expect(created.value.model).toEqual({ providerId: spec.providerId, modelId: spec.modelId })

          const readInitial = await platform.withExactProviderGeneration!(
            spec.providerId,
            adapter => adapter.readTask({ session: created.value.ref }),
          )
          expect(readInitial.ok).toBe(true)
          if (!readInitial.ok) throw new Error('Read failed')
          expect(readInitial.value.hostId).toBe(spec.expectedHostId)
          expect(readInitial.value.connectionState).not.toBe('resume-required')

          const submitted = await platform.withExactProviderGeneration!(
            spec.providerId,
            adapter => adapter.submitTurn({ session: created.value.ref, message: spec.msg }, webFence),
          )
          expect(submitted.ok).toBe(true)

          const settled = await waitForCompletedTurn(() =>
            platform.withExactProviderGeneration!(
              spec.providerId,
              adapter => adapter.readTask({ session: created.value.ref }),
            )
          )
          expect(settled.turns.at(-1)?.items.some(i => i.kind === 'assistant-message' && i.text?.includes(spec.msg)))
            .toBe(
              true,
            )

          // Verify newly created session appears immediately in sidebar `listTasks`
          const listed = await platform.listTasks({ limit: 30 })
          expect(listed.ok).toBe(true)
          if (listed.ok) {
            expect(listed.value.sessions.some(s => s.ref.remoteSessionId === created.value.ref.remoteSessionId)).toBe(
              true,
            )
          }
        }

        // =========================================================================
        // FLOW B: Switching Model Service on a Pre-existing Codex Thread & Historical Raw Session
        // =========================================================================
        const preexistingRef = { providerId: 'openai', remoteSessionId: 'preexisting-codex-1' }
        // Web Chat opens the pre-existing session first (`trackWebReads` binds it to current backend)
        const preRead = await platform.withExactProviderGeneration!(
          'openai',
          adapter => adapter.readTask({ session: preexistingRef }),
        )
        expect(preRead.ok).toBe(true)

        // Switch Model Service from `openai` (`gpt-5.4`) -> `aiden` (`gpt-5.4-aiden`)
        const switchedCodexDest = await authorizeAndRunContinuation({
          source: preexistingRef,
          target: { providerId: 'aiden', modelId: 'gpt-5.4-aiden' },
        })
        expect(switchedCodexDest.providerId).toBe('aiden')
        const switchedCodexRead = await platform.withExactProviderGeneration!(
          'aiden',
          adapter => adapter.readTask({ session: switchedCodexDest }),
        )
        expect(switchedCodexRead).toMatchObject({
          ok: true,
          value: {
            hostId: 'codex-local:aiden',
            model: { providerId: 'aiden', modelId: 'gpt-5.4-aiden' },
            cwd: workDir,
          },
        })

        // Also switch from historical raw-transcript-only session (`dyai-gateway`) -> `deepseek`
        const historicalRef = { providerId: 'dyai-gateway', remoteSessionId: historicalId }
        const histRead = await platform.withExactProviderGeneration!(
          'dyai-gateway',
          adapter => adapter.readTask({ session: historicalRef }),
        )
        expect(histRead.ok).toBe(true)
        const switchedFromHistorical = await authorizeAndRunContinuation({
          source: historicalRef,
          target: { providerId: 'deepseek', modelId: 'deepseek-reasoner' },
        })
        expect(switchedFromHistorical.providerId).toBe('deepseek')

        // =========================================================================
        // FLOW C: Switching Runtime (`Codex` -> `AGY`, `Codex` -> `Claude Code`, `Codex` -> `Aiden`, and `Claude Code` -> `Codex`)
        // =========================================================================
        // 1. Codex (`openai`) -> Antigravity (`agy-local`) with active-turn MCP history readback
        const agyDest = await authorizeAndRunContinuation({
          source: preexistingRef,
          target: { providerId: 'agy-local', modelId: 'claude-opus-5-5' },
        })
        expect(agyDest.providerId).toBe('agy-local')
        const agySend = await platform.withExactProviderGeneration!(
          'agy-local',
          adapter => adapter.submitTurn({ session: agyDest, message: 'Continue in Antigravity' }, webFence),
        )
        expect(agySend.ok).toBe(true)
        const agySettled = await waitForCompletedTurn(() =>
          platform.withExactProviderGeneration!('agy-local', adapter => adapter.readTask({ session: agyDest }))
        )
        expect(JSON.stringify(agySettled.turns)).toContain('Preexisting Codex Desktop prompt')

        // 2. Codex (`openai`) -> Claude Code (`claude-code-local`) with active-turn MCP history readback
        const claudeDest = await authorizeAndRunContinuation({
          source: preexistingRef,
          target: { providerId: 'claude-code-local', modelId: 'opus' },
          settings: { contract: 'cordisx.platform-creation-settings/v1', schemaVersion: 1, reasoningEffort: 'high' },
        })
        expect(claudeDest.providerId).toBe('claude-code-local')
        const claudeSend = await platform.withExactProviderGeneration!(
          'claude-code-local',
          adapter => adapter.submitTurn({ session: claudeDest, message: 'Continue in Claude Code' }, webFence),
        )
        expect(claudeSend.ok).toBe(true)
        const claudeSettled = await waitForCompletedTurn(() =>
          platform.withExactProviderGeneration!(
            'claude-code-local',
            adapter => adapter.readTask({ session: claudeDest }),
          )
        )
        expect(JSON.stringify(claudeSettled.turns)).toContain('Preexisting Codex Desktop prompt')
        expect(JSON.stringify(claudeSettled.turns)).toContain(':opus:high]')

        // 3. Codex (`openai`) -> Aiden (`acp-aiden`) with active-turn MCP history readback
        const aidenDest = await authorizeAndRunContinuation({
          source: preexistingRef,
          target: { providerId: 'acp-aiden', modelId: 'doubao-aiden-pro' },
        })
        expect(aidenDest.providerId).toBe('acp-aiden')
        const aidenSend = await platform.withExactProviderGeneration!(
          'acp-aiden',
          adapter => adapter.submitTurn({ session: aidenDest, message: 'Continue in Aiden' }, webFence),
        )
        expect(aidenSend.ok).toBe(true)
        const aidenSettled = await waitForCompletedTurn(() =>
          platform.withExactProviderGeneration!('acp-aiden', adapter => adapter.readTask({ session: aidenDest }))
        )
        expect(JSON.stringify(aidenSettled.turns)).toContain('Preexisting Codex Desktop prompt')

        // 4. Reverse switch: Claude Code (`claude-code-local`) -> Codex (`openai`)
        const backToCodex = await authorizeAndRunContinuation({
          source: claudeDest,
          target: { providerId: 'openai', modelId: 'gpt-5.4' },
        })
        expect(backToCodex.providerId).toBe('openai')
        const backToCodexSend = await platform.withExactProviderGeneration!(
          'openai',
          adapter => adapter.submitTurn({ session: backToCodex, message: 'Back on Codex OpenAI' }, webFence),
        )
        expect(backToCodexSend.ok).toBe(true)
      } finally {
        await platform.close()
        localHistory.close()
        await owner.close()
      }
    },
    30_000,
  )
})
