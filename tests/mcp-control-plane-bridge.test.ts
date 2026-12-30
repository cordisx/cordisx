import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { sessionAgentTools } from '../packages/cli/assets/launcher/session-agent-tools.mjs'
import { parseMessageEnvelope } from '../packages/cli/src/launcher/message-envelope.js'
import { formatMeshProviderId } from '../packages/cli/src/mesh/protocol-v1.js'
import { setupUnifiedControlPlaneFixture } from './fixtures/mcp-control-plane-fixture.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const makeFixture = (options?: Parameters<typeof setupUnifiedControlPlaneFixture>[1]) =>
  setupUnifiedControlPlaneFixture(dir => tempDirs.push(dir), options)

describe('Unified Session MCP <-> ControlPlaneService bridge', () => {
  it('exposes aiden runtime and optional node selector on the expected session MCP tools', () => {
    const byName = new Map(sessionAgentTools.map(tool => [tool.name, tool]))
    for (
      const name of [
        'session_list',
        'session_read',
        'session_watch',
        'session_create',
        'session_send',
        'session_interrupt',
        'session_manage',
      ]
    ) {
      const schema = byName.get(name)?.inputSchema as {
        properties: { runtime?: { enum?: string[] }; node?: { type?: string; maxLength?: number } }
      }
      expect(schema.properties.runtime?.enum).toContain('aiden')
      expect(schema.properties.node).toMatchObject({ type: 'string', maxLength: 128 })
    }
    const updateSchema = byName.get('session_update')?.inputSchema as { properties: Record<string, unknown> }
    const requestsSchema = byName.get('session_requests')?.inputSchema as { properties: Record<string, unknown> }
    expect(updateSchema.properties.node).toBeUndefined()
    expect(requestsSchema.properties.node).toBeUndefined()
  })

  it('routes remote Mesh node create/list/read/watch/send/steer/interrupt/resume with cross-node delegated envelope & idempotency', async () => {
    const f = await makeFixture({ bindControlPlaneInitially: false })
    const callerMeta = { 'openai/threadId': 'local-caller-thread', 'openai/turnId': 'caller-turn-9' }
    try {
      const beforeBind = await f.sessions.call(
        'unified-session:list',
        { runtime: 'codex', node: 'gpu-box' },
        callerMeta,
      )
      expect(beforeBind).toMatchObject({ status: 'unavailable', reason: 'control-plane-unavailable' })

      f.bindControlPlane()

      const created = await f.sessions.call(
        'unified-session:create',
        {
          runtime: 'codex',
          node: 'gpu-box',
          kind: 'task',
          operationId: 'op-mesh-create-1',
          params: { cwd: '/srv/gpu/project', prompt: 'Run GPU benchmark', title: 'GPU Bench' },
        },
        callerMeta,
      ) as Record<string, unknown>

      expect(created).toMatchObject({
        status: 'accepted',
        runtime: 'codex',
        providerId: f.meshCodexProviderId,
        origin: 'agent-delegated',
        operationId: 'op-mesh-create-1',
      })
      const createdTaskId = created.taskId as string
      expect(createdTaskId).toBe(`${f.meshCodexProviderId}::${created.remoteSessionId}`)

      const record = f.records.get(createdTaskId)!
      expect(record.submittedMessages).toHaveLength(1)
      const parsedCreateEnvelope = parseMessageEnvelope(record.submittedMessages[0]!)
      expect(parsedCreateEnvelope.version).toBe(2)
      if (parsedCreateEnvelope.version === 2) {
        expect(parsedCreateEnvelope.header.kind).toBe('agent-delegated')
        expect(parsedCreateEnvelope.header.operationId).toBe('op-mesh-create-1')
        expect(parsedCreateEnvelope.header.source?.originSession).toMatchObject({
          runtimeId: 'codex',
          providerId: formatMeshProviderId(f.selfNodeId, 'openai'),
          nodeId: f.selfNodeId,
          sessionId: 'local-caller-thread',
          turnId: 'caller-turn-9',
        })
        expect(parsedCreateEnvelope.body).toBe('Run GPU benchmark')
      }

      const replayed = await f.sessions.call(
        'unified-session:create',
        {
          runtime: 'codex',
          node: 'gpu-box',
          kind: 'task',
          operationId: 'op-mesh-create-1',
          params: { cwd: '/srv/gpu/project', prompt: 'Run GPU benchmark', title: 'GPU Bench' },
        },
        callerMeta,
      )
      expect(replayed).toMatchObject({ status: 'accepted', taskId: createdTaskId, repeated: true })
      expect(record.submittedMessages).toHaveLength(1)

      const conflict = await f.sessions.call(
        'unified-session:create',
        {
          runtime: 'codex',
          node: 'gpu-box',
          kind: 'task',
          operationId: 'op-mesh-create-1',
          params: { cwd: '/srv/gpu/project', prompt: 'Different prompt' },
        },
        callerMeta,
      )
      expect(conflict).toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })

      const peerList = await f.sessions.call(
        'unified-session:list',
        { runtime: 'codex', node: 'gpu-box' },
        callerMeta,
      ) as { status: string; tasks: { taskId: string }[]; data: { id: string }[] }
      expect(peerList.status).toBe('observed')
      expect(peerList.tasks.map(t => t.taskId)).toEqual([createdTaskId])
      expect(peerList.data.map(t => t.id)).toEqual([createdTaskId])

      const allList = await f.sessions.call(
        'unified-session:list',
        { runtime: 'codex', node: 'all' },
        callerMeta,
      ) as { status: string; tasks: { taskId: string }[] }
      expect(allList.status).toBe('observed')
      expect(allList.tasks.map(t => t.taskId)).toEqual(
        expect.arrayContaining([createdTaskId, 'openai::local-caller-thread']),
      )

      expect(
        await f.sessions.call(
          'unified-session:read',
          { runtime: 'codex', node: 'all', sessionId: createdTaskId, view: 'thread' },
          callerMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'invalid-node-selector' })

      const readThread = await f.sessions.call(
        'unified-session:read',
        { runtime: 'codex', sessionId: createdTaskId, view: 'thread' },
        callerMeta,
      )
      expect(readThread).toMatchObject({ status: 'observed', taskId: createdTaskId })

      const readByNode = await f.sessions.call(
        'unified-session:read',
        { runtime: 'codex', node: f.peerNodeId, sessionId: created.remoteSessionId, view: 'turn-status' },
        callerMeta,
      )
      expect(readByNode).toMatchObject({
        status: 'observed',
        taskId: createdTaskId,
        turnState: 'in-progress',
        activeTurnId: created.turnId,
      })

      const steered = await f.sessions.call(
        'unified-session:send',
        {
          runtime: 'codex',
          sessionId: createdTaskId,
          operationId: 'op-mesh-steer-1',
          mode: 'steer',
          turnId: created.turnId,
          params: { input: [{ type: 'text', text: 'Focus on FP16 throughput' }] },
        },
        callerMeta,
      )
      expect(steered).toMatchObject({
        status: 'accepted',
        taskId: createdTaskId,
        turnId: created.turnId,
        origin: 'agent-delegated',
      })
      expect(record.steeredMessages).toHaveLength(1)
      const parsedSteer = parseMessageEnvelope(record.steeredMessages[0]!.message)
      expect(parsedSteer.version).toBe(2)
      if (parsedSteer.version === 2) {
        expect(parsedSteer.header.source?.originSession?.providerId).toBe(
          formatMeshProviderId(f.selfNodeId, 'openai'),
        )
        expect(parsedSteer.body).toBe('Focus on FP16 throughput')
      }

      const watched = await f.sessions.call(
        'unified-session:watch',
        { runtime: 'codex', sessionId: createdTaskId, limit: 10, timeoutMs: 0 },
        callerMeta,
      ) as { status: string; events: { type: string }[]; nextCursor?: string }
      expect(watched.status).toBe('observed')
      expect(watched.events[0]?.type).toBe('task.snapshot')
      expect(watched.nextCursor).toBeDefined()

      const interrupted = await f.sessions.call(
        'unified-session:interrupt',
        { runtime: 'codex', sessionId: createdTaskId, turnId: created.turnId, operationId: 'op-mesh-interrupt-1' },
        callerMeta,
      )
      expect(interrupted).toMatchObject({ status: 'interrupted', taskId: createdTaskId, turnId: created.turnId })

      const sent = await f.sessions.call(
        'unified-session:send',
        {
          runtime: 'codex',
          sessionId: createdTaskId,
          operationId: 'op-mesh-send-2',
          mode: 'start',
          params: { input: 'Summarize benchmark results' },
        },
        callerMeta,
      )
      expect(sent).toMatchObject({ status: 'accepted', taskId: createdTaskId, origin: 'agent-delegated' })
      const parsedSend = parseMessageEnvelope(record.submittedMessages[1]!)
      expect(parsedSend.version).toBe(2)
      if (parsedSend.version === 2) {
        expect(parsedSend.header.kind).toBe('agent-delegated')
        expect(parsedSend.header.source?.originSession?.providerId).toBe(
          formatMeshProviderId(f.selfNodeId, 'openai'),
        )
        expect(parsedSend.body).toBe('Summarize benchmark results')
      }

      const resumed = await f.sessions.call(
        'unified-session:manage',
        { runtime: 'codex', sessionId: createdTaskId, action: 'resume', operationId: 'op-mesh-resume-1' },
        callerMeta,
      )
      expect(resumed).toMatchObject({ status: 'accepted', action: 'resume', taskId: createdTaskId })
      expect(record.resumedCount).toBe(1)

      const unsupportedFork = await f.sessions.call(
        'unified-session:manage',
        { runtime: 'codex', sessionId: createdTaskId, action: 'fork', operationId: 'op-mesh-fork-1' },
        callerMeta,
      )
      expect(unsupportedFork).toMatchObject({ status: 'unavailable', reason: 'control-plane-operation-unsupported' })
    } finally {
      await f.close()
    }
  })

  it('routes runtime=aiden and aiden:: prefixed IDs cleanly through ControlPlaneService', async () => {
    const f = await makeFixture()
    const callerMeta = { 'openai/threadId': 'local-caller-thread', 'openai/turnId': 'caller-turn-2' }
    try {
      const created = await f.sessions.call(
        'unified-session:create',
        {
          runtime: 'aiden',
          kind: 'task',
          operationId: 'op-aiden-create-1',
          params: { cwd: '/local/work', prompt: 'Inspect logs with Aiden', title: 'Aiden Logs' },
        },
        callerMeta,
      ) as Record<string, unknown>

      expect(created).toMatchObject({
        status: 'accepted',
        runtime: 'aiden',
        providerId: 'acp-aiden',
        origin: 'agent-delegated',
      })
      const aidenSessionId = created.remoteSessionId as string
      const parsedEnv = parseMessageEnvelope(f.fakeAiden.submittedMessages[0]!)
      expect(parsedEnv.version).toBe(2)
      if (parsedEnv.version === 2) {
        expect(parsedEnv.header.kind).toBe('agent-delegated')
        expect(parsedEnv.header.source?.originSession?.providerId).toBe('openai')
        expect(parsedEnv.header.source?.originSession?.nodeId).toBeUndefined()
        expect(parsedEnv.body).toBe('Inspect logs with Aiden')
      }

      const readShorthand = await f.sessions.call(
        'unified-session:read',
        { runtime: 'aiden', sessionId: `aiden::${aidenSessionId}`, view: 'thread' },
        callerMeta,
      )
      expect(readShorthand).toMatchObject({
        status: 'observed',
        runtime: 'aiden',
        taskId: `acp-aiden::${aidenSessionId}`,
      })

      const listed = await f.sessions.call(
        'unified-session:list',
        { runtime: 'aiden' },
        callerMeta,
      ) as { status: string; tasks: { taskId: string }[] }
      expect(listed.status).toBe('observed')
      expect(listed.tasks.map(t => t.taskId)).toEqual([`acp-aiden::${aidenSessionId}`])

      f.fakeAiden.completeActiveTurn(aidenSessionId, 'Logs look healthy.')
      const sent = await f.sessions.call(
        'unified-session:send',
        {
          runtime: 'aiden',
          sessionId: `aiden::${aidenSessionId}`,
          operationId: 'op-aiden-send-1',
          mode: 'start',
          params: { input: 'Check error counts' },
        },
        callerMeta,
      )
      expect(sent).toMatchObject({ status: 'accepted', runtime: 'aiden', origin: 'agent-delegated' })

      const interrupted = await f.sessions.call(
        'unified-session:interrupt',
        {
          runtime: 'aiden',
          sessionId: `aiden::${aidenSessionId}`,
          turnId: (sent as { turnId: string }).turnId,
          operationId: 'op-aiden-int-1',
        },
        callerMeta,
      )
      expect(interrupted).toMatchObject({ status: 'interrupted', runtime: 'aiden' })
    } finally {
      await f.close()
    }
  })

  it('routes params.sshWorkspaceId on session_create and follow-up ops through ControlPlaneService', async () => {
    const f = await makeFixture()
    const callerMeta = { 'openai/threadId': 'local-caller-thread', 'openai/turnId': 'caller-turn-3' }
    try {
      const created = await f.sessions.call(
        'unified-session:create',
        {
          runtime: 'codex',
          kind: 'task',
          operationId: 'op-ssh-create-1',
          params: { sshWorkspaceId: f.sshWorkspaceId, prompt: 'Check systemd status' },
        },
        callerMeta,
      ) as Record<string, unknown>

      expect(created).toMatchObject({
        status: 'accepted',
        runtime: 'codex',
        providerId: f.sshWorkspaceId,
        origin: 'agent-delegated',
        task: { workspace: { kind: 'ssh', workspaceId: f.sshWorkspaceId, cwd: '/srv/prod' } },
      })

      const read = await f.sessions.call(
        'unified-session:read',
        { runtime: 'codex', sessionId: created.sessionId, view: 'thread' },
        callerMeta,
      )
      expect(read).toMatchObject({ status: 'observed', taskId: created.taskId })
      expect(f.nativeRequest).not.toHaveBeenCalled()
    } finally {
      await f.close()
    }
  })

  it('fails closed for Channel-scoped callers on remote Mesh node, sshWorkspaceId, and aiden', async () => {
    const f = await makeFixture()
    const channelMeta = {
      'openai/threadId': 'channel-thread-1',
      'openai/turnId': 'channel-turn-1',
      'cordisx/channelContext': 'ctx-token-1',
    }
    try {
      expect(
        await f.sessions.call(
          'unified-session:create',
          {
            runtime: 'codex',
            node: 'gpu-box',
            kind: 'task',
            operationId: 'op-ch-mesh-1',
            params: { cwd: '/srv/gpu', prompt: 'escape attempt' },
          },
          channelMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'channel-remote-node-unauthorized' })

      expect(
        await f.sessions.call('unified-session:list', { runtime: 'codex', node: 'all' }, channelMeta),
      ).toMatchObject({ status: 'rejected', reason: 'channel-remote-node-unauthorized' })

      expect(
        await f.sessions.call(
          'unified-session:send',
          {
            runtime: 'codex',
            sessionId: `${f.meshCodexProviderId}::remote-1`,
            operationId: 'op-ch-mesh-2',
            mode: 'start',
            params: { input: 'escape attempt' },
          },
          channelMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'channel-remote-node-unauthorized' })

      expect(
        await f.sessions.call(
          'unified-session:create',
          {
            runtime: 'codex',
            kind: 'task',
            operationId: 'op-ch-ssh-1',
            params: { sshWorkspaceId: f.sshWorkspaceId, prompt: 'escape ssh' },
          },
          channelMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'channel-ssh-workspace-unauthorized' })

      expect(
        await f.sessions.call('unified-session:list', { runtime: 'aiden' }, channelMeta),
      ).toMatchObject({ status: 'rejected', reason: 'channel-control-plane-unauthorized' })

      // Bare providerId and providerIds array forms also fail closed for Channel callers
      expect(
        await f.sessions.call(
          'unified-session:list',
          { runtime: 'codex', params: { providerId: f.sshWorkspaceId } },
          channelMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'channel-ssh-workspace-unauthorized' })

      expect(
        await f.sessions.call(
          'unified-session:list',
          { runtime: 'codex', params: { providerIds: [f.meshCodexProviderId] } },
          channelMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'channel-remote-node-unauthorized' })

      expect(
        await f.sessions.call(
          'unified-session:list',
          { runtime: 'codex', params: { providerIds: ['openai', f.sshWorkspaceId] } },
          channelMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'channel-ssh-workspace-unauthorized' })

      expect(
        await f.sessions.call(
          'unified-session:list',
          { runtime: 'codex', params: { providerId: 'acp-aiden' } },
          channelMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'channel-control-plane-unauthorized' })

      expect(
        await f.sessions.call(
          'unified-session:list',
          { runtime: 'codex', params: { providerIds: ['aiden-local'] } },
          channelMeta,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'channel-control-plane-unauthorized' })

      const all = await f.cpService.listTasks()
      expect(all.ok && all.tasks.filter(t => t.providerId !== 'openai')).toEqual([])

      const fenced = await makeFixture({
        executionGuard: async () => ({ status: 'rejected', code: 'CONTINUATION_PENDING' }),
      })
      try {
        expect(
          await fenced.sessions.call('unified-session:list', { runtime: 'codex', node: 'gpu-box' }, channelMeta),
        ).toMatchObject({ status: 'rejected', code: 'CONTINUATION_PENDING' })
      } finally {
        await fenced.close()
      }
    } finally {
      await f.close()
    }
  })

  it('preserves 100% local Codex native routing (including node="local", self displayName, and Codex-native fork)', async () => {
    const f = await makeFixture()
    const callerMeta = { 'openai/threadId': 'local-caller-thread', 'openai/turnId': 'caller-turn-4' }
    try {
      const localList = await f.sessions.call('unified-session:list', { runtime: 'codex' }, callerMeta)
      expect(localList).toMatchObject({ status: 'observed', data: [{ id: 'local-native-thread' }] })
      expect(f.nativeRequest).toHaveBeenCalledWith('thread/list', {})

      const localExplicit = await f.sessions.call(
        'unified-session:list',
        { runtime: 'codex', node: 'local' },
        callerMeta,
      )
      expect(localExplicit).toMatchObject({ status: 'observed', data: [{ id: 'local-native-thread' }] })

      const selfNamed = await f.sessions.call(
        'unified-session:list',
        { runtime: 'codex', node: 'local-mac' },
        callerMeta,
      )
      expect(selfNamed).toMatchObject({ status: 'observed', data: [{ id: 'local-native-thread' }] })

      const forked = await f.sessions.call(
        'unified-session:manage',
        { runtime: 'codex', sessionId: 'local-native-thread', action: 'fork', operationId: 'op-local-fork-1' },
        callerMeta,
      )
      expect(forked).toMatchObject({ status: 'accepted' })
      expect(f.nativeRequest).toHaveBeenCalledWith(
        'thread/fork',
        expect.objectContaining({ threadId: 'local-native-thread' }),
      )

      const unknownPeer = await f.sessions.call(
        'unified-session:list',
        { runtime: 'codex', node: 'nonexistent-node' },
        callerMeta,
      )
      expect(unknownPeer).toMatchObject({ status: 'rejected', reason: 'mesh-node-not-found' })

      const noSource = await f.sessions.call('unified-session:list', { runtime: 'aiden' }, {})
      expect(noSource).toMatchObject({ status: 'rejected', reason: 'session-source-unavailable' })
    } finally {
      await f.close()
    }
  })

  it('never leaks remote Mesh tasks on node="local" when zero local runtime targets exist', async () => {
    const f = await makeFixture({ listTargets: async () => ({ targets: [] }) })
    const callerMeta = { 'openai/threadId': 'local-caller-thread', 'openai/turnId': 'caller-turn-5' }
    try {
      const meshAidenProvider = formatMeshProviderId(f.peerNodeId, 'acp-aiden')
      f.records.set(`${meshAidenProvider}::remote-aiden-1`, {
        summary: {
          contract: 'cordisx.platform-session-summary/v1',
          schemaVersion: 1,
          ref: { providerId: meshAidenProvider, remoteSessionId: 'remote-aiden-1' },
          runtimeId: 'aiden',
          model: { providerId: meshAidenProvider, modelId: 'aiden-pro' },
          cwd: '/srv/gpu',
          title: 'Remote Aiden Task',
          state: 'active',
          updatedAt: '2026-12-30T11:00:00.000Z',
        },
        turns: [],
        submittedMessages: [],
        steeredMessages: [],
        resumedCount: 0,
      })

      const localAiden = await f.sessions.call(
        'unified-session:list',
        { runtime: 'aiden', node: 'local' },
        callerMeta,
      ) as { status: string; tasks: unknown[]; data: unknown[] }
      expect(localAiden).toMatchObject({ status: 'observed', runtime: 'aiden', node: 'local', tasks: [], data: [] })

      const mismatched = await f.sessions.call(
        'unified-session:list',
        { runtime: 'aiden', node: 'local', params: { providerIds: [meshAidenProvider] } },
        callerMeta,
      )
      expect(mismatched).toMatchObject({ status: 'rejected', reason: 'node-target-mismatch' })
    } finally {
      await f.close()
    }
  })
})
