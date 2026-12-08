import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { createHeadlessManagedCodexRoutes } from '../packages/cli/src/launcher/headless-managed-codex-routes.js'
import { localPlatformRuntime } from '../packages/cli/src/providers/local-acp-provider.js'

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function makePermissionProbingAcpScript(): string {
  return `#!/usr/bin/env node
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  console.log('0.113.0');
  process.exit(0);
}

let nextReqId = 1000;
const pending = new Map();
let activeSessionId = '';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: '@agentclientprotocol/claude-agent-acp', version: '0.113.0' },
        agentCapabilities: { loadSession: true, mcpCapabilities: {} },
      },
    }));
    return;
  }
  if (msg.method === 'session/new') {
    activeSessionId = 'claude-native-sess-1';
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        configOptions: [
          { id: 'model', type: 'select', currentValue: 'sonnet', options: [{ value: 'sonnet', name: 'Sonnet' }] },
          { id: 'effort', type: 'select', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }] },
        ],
      },
    }));
    return;
  }
  if (msg.method === 'session/load' || msg.method === 'session/set_config_option') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } }));
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptText = Array.isArray(msg.params?.prompt) ? msg.params.prompt.map(p => p.text || '').join('') : '';
    const requestedSessionId = promptText.includes('MISMATCH_SESSION') ? 'foreign-session-id' : activeSessionId;
    const reqId = ++nextReqId;
    const permissionResult = await new Promise(resolve => {
      pending.set(reqId, resolve);
      // Intentionally place allow_always FIRST to prove Host never auto-picks allow_always or options[0]!
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: requestedSessionId,
          toolCall: {
            toolCallId: 'tool-call-1',
            title: 'Run shell command',
            rawInput: { command: 'rm -rf /tmp/something' },
          },
          options: [
            { optionId: 'opt-allow-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-reject-once', name: 'Reject once', kind: 'reject_once' },
          ],
        },
      }));
    });
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'PERMISSION_OUTCOME=' + JSON.stringify(permissionResult) },
        },
      },
    }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
  }
});
`
}

async function waitForTurnText(
  read: () => Promise<{
    readonly ok: boolean
    readonly value?: {
      readonly turns: readonly {
        readonly state: string
        readonly items: readonly { readonly kind: string; readonly text?: string }[]
      }[]
    }
  }>,
): Promise<string> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const res = await read()
    if (res.ok && res.value && res.value.turns.length > 0 && res.value.turns.every(t => t.state === 'completed')) {
      return JSON.stringify(res.value.turns)
    }
    await new Promise(resolve => setTimeout(resolve, 35))
  }
  throw new Error('Timed out waiting for turn completion')
}

describe('NativeCliAcpProvider permission security & managed Codex lease lifecycle (#149)', () => {
  it('fails closed (cancelled) without an approver, cancels session mismatches, and never auto-selects allow_always', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-native-cli-approvals-'))
    tempDirs.push(root)
    const binDir = path.join(root, 'bin')
    const workDir = path.join(root, 'work')
    await mkdir(binDir, { recursive: true })
    await mkdir(workDir, { recursive: true })
    const claudeBin = path.join(binDir, 'claude-agent-acp')
    await writeFile(claudeBin, makePermissionProbingAcpScript())
    await chmod(claudeBin, 0o755)
    const configPath = path.join(root, 'config.json')
    await writeFile(
      configPath,
      JSON.stringify({ version: 1, providers: [], environmentVariables: [], mcp: [], apps: {} }),
    )

    const env: NodeJS.ProcessEnv = {
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`,
      HOME: root,
      CORDISX_CLAUDE_ACP_EXECUTABLE: claudeBin,
      CORDISX_AIDEN_EXECUTABLE: path.join(binDir, 'nonexistent-aiden'),
    }

    // (a) No approvalRegistry bound -> MUST fail closed with `cancelled`, zero silent auto-approval
    const unapprovedPlatform = createServiceCodexPlatform({
      backend: {
        models: async () => ({ providers: [] }),
        nativeRequest: vi.fn() as never,
        instance: () => 'inst-unapproved',
      },
      stateDirectory: path.join(root, 'state-unapproved'),
      generation: 'gen-unapproved',
      localRuntime: localPlatformRuntime('default', configPath, path.join(root, 'rt-unapproved')),
      localRuntimeEnvironment: env,
      localRuntimeConfigPath: configPath,
      nativeExternalRuntimes: true,
    })

    try {
      const created = await unapprovedPlatform.createTask({
        model: { providerId: 'claude-code-local', modelId: 'sonnet' },
        cwd: workDir,
      })
      expect(created.ok).toBe(true)
      if (!created.ok) throw new Error('createTask failed')

      const submitted = await unapprovedPlatform.submitTurn({
        session: created.value.ref,
        message: 'Try tool without approvalRegistry',
      })
      expect(submitted.ok).toBe(true)
      const output = await waitForTurnText(() => unapprovedPlatform.readTask({ session: created.value.ref }))
      expect(output).toContain('PERMISSION_OUTCOME={\\"outcome\\":{\\"outcome\\":\\"cancelled\\"}}')
      expect(output).not.toContain('opt-allow-always')
      expect(output).not.toContain('opt-allow-once')
    } finally {
      await unapprovedPlatform.close()
    }

    // (b) & (c) With approvalRegistry bound: session mismatch is cancelled without prompting;
    // valid request surfaces to approvalRegistry and owner `accept` picks ONLY `allow_once`, NEVER `allow_always`!
    const pendingRefs = new Set<string>()
    const observedEvents: Record<string, unknown>[] = []
    let latestResponder: ((input: Record<string, unknown>) => Promise<unknown>) | undefined

    const approvedPlatform = createServiceCodexPlatform({
      backend: {
        models: async () => ({ providers: [] }),
        nativeRequest: vi.fn() as never,
        instance: () => 'inst-approved',
      },
      stateDirectory: path.join(root, 'state-approved'),
      generation: 'gen-approved',
      localRuntime: localPlatformRuntime('default', configPath, path.join(root, 'rt-approved')),
      localRuntimeEnvironment: env,
      localRuntimeConfigPath: configPath,
      nativeExternalRuntimes: true,
      approvalRegistry: {
        observe: (event, responder) => {
          observedEvents.push(event)
          if (event.event === 'requested' && typeof event.reference === 'string') {
            pendingRefs.add(event.reference)
            latestResponder = responder
          }
        },
        hasPending: ref => pendingRefs.has(ref),
      },
    })

    try {
      const created = await approvedPlatform.createTask({
        model: { providerId: 'claude-code-local', modelId: 'sonnet' },
        cwd: workDir,
      })
      expect(created.ok).toBe(true)
      if (!created.ok) throw new Error('createTask failed')

      // (b) Mismatched sessionId -> cancelled immediately without invoking approvalRegistry.observe!
      const mismatchSubmit = await approvedPlatform.submitTurn({
        session: created.value.ref,
        message: 'MISMATCH_SESSION test',
      })
      expect(mismatchSubmit.ok).toBe(true)
      const mismatchOutput = await waitForTurnText(() => approvedPlatform.readTask({ session: created.value.ref }))
      expect(mismatchOutput).toContain('PERMISSION_OUTCOME={\\"outcome\\":{\\"outcome\\":\\"cancelled\\"}}')
      expect(observedEvents).toHaveLength(0)

      // (c) Valid sessionId -> pauses awaiting owner decision, and `accept` selects `opt-allow-once` (NEVER `opt-allow-always`!)
      const validSubmit = await approvedPlatform.submitTurn({
        session: created.value.ref,
        message: 'VALID_SESSION approval test',
      })
      expect(validSubmit.ok).toBe(true)

      const deadline = Date.now() + 4_000
      while (observedEvents.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(observedEvents.length).toBeGreaterThan(0)
      const reqEvent = observedEvents.find(e => e.event === 'requested')!
      expect(reqEvent).toBeDefined()
      const params = reqEvent.params as Record<string, unknown>

      // Answer with owner `accept`
      const answerRes = await latestResponder!({
        reference: reqEvent.reference,
        requestId: reqEvent.requestId,
        threadId: params.threadId,
        turnId: params.turnId,
        itemId: params.itemId,
        decision: 'accept',
      })
      expect(answerRes).toEqual({ status: 'submitted' })

      const approvedOutput = await waitForTurnText(() => approvedPlatform.readTask({ session: created.value.ref }))
      expect(approvedOutput).toContain('opt-allow-once')
      expect(approvedOutput).not.toContain('opt-allow-always')
    } finally {
      await approvedPlatform.close()
    }
  })

  it('replaces and disposes prior managed Codex connection leases on repeated thread/resume for the same threadId', async () => {
    const disposals: string[] = []
    let leaseSeq = 0
    const routes = createHeadlessManagedCodexRoutes(
      {
        owns: id => id === 'aiden',
        catalog: async () => [
          {
            providerId: 'aiden',
            title: 'Aiden',
            models: [{ id: 'gpt-5.4-aiden', label: 'GPT-5.4 Aiden' }],
          },
        ],
        connect: async () => {
          const leaseId = `lease-${++leaseSeq}`
          return {
            baseUrl: 'http://127.0.0.1:18398/aiden',
            headers: { authorization: `Bearer ${leaseId}` },
            protocols: ['openai-responses'],
            dispose: () => {
              disposals.push(leaseId)
            },
          }
        },
      },
      [],
    )

    await routes.prepareRequest('thread/resume', { threadId: 'thread-1', modelProvider: 'aiden' }, async () => 'aiden')
    expect(disposals).toEqual([])

    // Second resume on the same threadId replaces & disposes `lease-1` immediately
    await routes.prepareRequest('thread/resume', { threadId: 'thread-1', modelProvider: 'aiden' }, async () => 'aiden')
    expect(disposals).toEqual(['lease-1'])

    // Separate threadId gets its own lease without disposing `lease-2`
    await routes.prepareRequest('thread/resume', { threadId: 'thread-2', modelProvider: 'aiden' }, async () => 'aiden')
    expect(disposals).toEqual(['lease-1'])

    // Closing backend disposes remaining active leases (`lease-2` and `lease-3`)
    routes.close()
    expect(disposals).toEqual(['lease-1', 'lease-2', 'lease-3'])
  })

  it('keeps concurrent thread/start leases on the same managed provider alive and re-keys them to created thread IDs', async () => {
    const disposals: string[] = []
    let leaseSeq = 0
    const routes = createHeadlessManagedCodexRoutes(
      {
        owns: id => id === 'fm-bytedance-ark',
        catalog: async () => [
          {
            providerId: 'fm-bytedance-ark',
            title: '字节云方舟（fakemodel）',
            models: [{ id: 'doubao-seed-2.0', label: 'Doubao Seed 2.0' }],
          },
        ],
        connect: async () => {
          const leaseId = `start-lease-${++leaseSeq}`
          return {
            baseUrl: 'http://127.0.0.1:18398/fm-bytedance-ark',
            headers: { authorization: `Bearer ${leaseId}` },
            protocols: ['openai-responses'],
            dispose: () => {
              disposals.push(leaseId)
            },
          }
        },
      },
      [],
    )

    // Two consecutive Web Chat `新建对话` (`thread/start`) on the exact same managed provider:
    // neither disposes the other!
    const startA = await routes.prepareRequest(
      'thread/start',
      { modelProvider: 'fm-bytedance-ark', model: 'doubao-seed-2.0', cwd: '/work' },
      async () => undefined,
    )
    const startB = await routes.prepareRequest(
      'thread/start',
      { modelProvider: 'fm-bytedance-ark', model: 'doubao-seed-2.0', cwd: '/work' },
      async () => undefined,
    )
    expect(disposals).toEqual([])

    // Once app-server responds with created thread IDs, each lease is re-keyed to `thread:<id>`
    routes.bindCreatedThread(startA, { thread: { id: 'created-thread-a' } })
    routes.bindCreatedThread(startB, { thread: { id: 'created-thread-b' } })
    expect(disposals).toEqual([])

    // Subsequent resume on `created-thread-a` replaces ONLY `start-lease-1`, leaving `start-lease-2` alive!
    await routes.prepareRequest(
      'thread/resume',
      { threadId: 'created-thread-a', modelProvider: 'fm-bytedance-ark' },
      async () => 'fm-bytedance-ark',
    )
    expect(disposals).toEqual(['start-lease-1'])

    routes.close()
    expect(disposals).toEqual(['start-lease-1', 'start-lease-2', 'start-lease-3'])
  })
})
