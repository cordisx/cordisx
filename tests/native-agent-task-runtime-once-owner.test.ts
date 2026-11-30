import { webcrypto } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { canonicalTaskJson } from '../packages/cli/src/agent-task-record.js'
import { createOwnerAdapterPermissionPolicy } from '../packages/cli/src/cli/owner-adapter-permission-policy.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { createOwnerAdapterPermissionHistory } from '../packages/cli/src/cli/owner-adapter-permission-history.js'
import { OwnerDocumentStore } from '../packages/cli/src/launcher/owner-document-store.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import {
  issueNativeSessionHostToken,
  NativeAgentSessionBridge,
} from '../packages/cli/src/launcher/native-agent-session-rpc.js'
import { AgentRouteSessionScopeAuthority } from '../packages/cli/src/renderer/agent-route-session-scope.js'
import { prepareNativePermissionBootstrap } from '../packages/cli/src/renderer/native-permission-bootstrap.js'
import { prepareStandalonePolicyRuntime } from '../packages/cli/src/renderer/standalone-policy-runtime.js'
import { createRuntimeBroker } from '../packages/cli/src/renderer/runtime-permission-broker.js'
import { MemoryPermissionPolicyStore, normalizePluginManifest } from '../packages/cli/src/renderer/platform.js'
import { isAgentRuntimePermission } from '../packages/cli/src/renderer/platform/platform-permission-types.js'

it('records task-scoped request and answer decisions only for the owner task and a live resolver', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-native-task-owner-'))
  vi.stubGlobal('document', new JSDOM('<!doctype html><html><body></body></html>').window.document)
  vi.stubGlobal('crypto', webcrypto)
  const profileId = 'default', generation = 'owner-1', moduleGeneration = 'module-1'
  const rendererId = 'a'.repeat(64), digest = `sha256:${'c'.repeat(64)}` as const
  const identity = { id: 'chatroom', source: 'file:///fixture/chatroom.js' }
  const artifact = { version: '1.0.0', integrity: digest }
  const manifest = normalizePluginManifest(
    JSON.parse(
      await readFile(
        new URL('./fixtures/chatroom-task-runtime-manifest.json', import.meta.url),
        'utf8',
      ),
    ),
    identity.id,
  )
  const active = {
    recordKind: 'active',
    profileId,
    runtimeGeneration: generation,
    plugins: [{
      id: identity.id,
      version: artifact.version,
      digest,
      moduleGeneration,
      enabled: true,
      dependencies: [],
    }],
  }
  const controller = new AbortController()
  const context = { rendererId, signal: controller.signal, current: () => true, live: () => true } as never
  const proof = new OwnerAdapterPermissionProof({ profileId, generation })
  const journal = new PermissionDecisionJournal({ homeDir, profileId })
  const handler = createOwnerAdapterPermissionPolicy({
    homeDir,
    configPath: path.join(homeDir, 'config.json'),
    profileId,
    generation,
    lifecycle: { snapshot: () => ({ active, registryEpoch: 1 }) } as never,
    loadPolicies: async () => [],
    journal,
    proof,
    loadPackage: (async () => ({
      digest,
      identitySource: identity.source,
      artifactIntegrity: digest,
      browserArtifact: {},
      manifest: { id: identity.id, version: artifact.version, dependencies: [], runtimeManifest: manifest },
    })) as never,
    runtime: () => ({ bootstrap: {} as never, consumers: {} as never, fence: async () => ({} as never) }),
  })
  globalThis.__cordisxPermissionPolicyRequestV1 = payload => {
    const request = JSON.parse(payload)
    void handler({ kind: 'permission-key-register', keyId: request.keyId, key: request.key }, context).then(
      () =>
        globalThis.__cordisxPermissionPolicyReceiveV1?.(
          JSON.stringify({ requestId: request.requestId, ok: true, value: true }),
        ),
      () =>
        globalThis.__cordisxPermissionPolicyReceiveV1?.(JSON.stringify({ requestId: request.requestId, ok: false })),
    )
  }
  globalThis.__cordisxPermissionOnceRequestV1 = payload => {
    const { token: _token, ...request } = JSON.parse(payload)
    void handler({ kind: 'permission-once', ...request }, context).then(
      value =>
        globalThis.__cordisxPermissionOnceReceiveV1?.(
          JSON.stringify({ requestId: request.requestId, ok: true, value }),
        ),
      () => globalThis.__cordisxPermissionOnceReceiveV1?.(JSON.stringify({ requestId: request.requestId, ok: false })),
    )
  }
  const principal = {
    profileId,
    generation,
    moduleGeneration,
    identity: { pluginId: identity.id, source: identity.source },
  }
  const options = {
    secret: 'fixture',
    profileId,
    generation,
    store: new OwnerDocumentStore(homeDir),
    principalAllowed: () => true,
  }
  const bridge = new NativeAgentSessionBridge(options)
  const call = (operation: string, data: object) =>
    bridge.handle({
      version: 1,
      requestId: 'fixture',
      token: issueOwnerDocumentPrincipalToken('fixture', principal),
      nativeToken: issueNativeSessionHostToken(options),
      operation,
      ...data,
    })
  const definition = { agentId: 'worker', revision: 'r1' }
  const setup = {
    definition,
    definitions: [{
      $schema:
        'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/agent-definition.v1.schema.json',
      contract: 'cordisx.agent-definition/v1',
      schemaVersion: 1,
      identity: definition,
      inherit: {
        promptSections: 'none',
        rules: 'none',
        skills: 'none',
        tools: 'none',
        mcpServers: 'none',
        runtimeDefaults: 'none',
      },
    }],
  }
  const taskRequest = { operationId: 'op-1', definition, text: 'private task', tool: { commandId: 'send', scope: {} } }
  const task = {
    operationId: taskRequest.operationId,
    fingerprint: canonicalTaskJson(taskRequest),
    sessionId: 'child',
    messageId: 'message',
    context: { cwd: homeDir },
    phase: 'intent',
    bindingPolicy: 'required',
  }
  await call('native-session-task-claim', { operationId: task.operationId, record: task })
  await call('native-session-save-binding', {
    sessionId: 'child',
    threadId: 'private-child-thread',
    completedTurns: 0,
    setup,
    requiredTaskOperationId: task.operationId,
  })
  await call('native-session-save-binding', {
    sessionId: 'leader',
    threadId: 'private-leader-thread',
    completedTurns: 0,
    setup,
  })
  await call('native-session-task-save', {
    operationId: task.operationId,
    record: { ...task, phase: 'approval-installing' },
  })
  const prepared = await prepareNativePermissionBootstrap({
    hostKind: 'codex',
    profileId,
    generation,
    ownerPermissionSnapshot: true,
    nativeOwnerPermissionReview: true,
    permissionBridgeToken: 'd'.repeat(64),
    ownerPolicyVerification: { rendererId, publicKey: 'test' },
  } as never)
  const runtime = prepareStandalonePolicyRuntime(prepared)
  const broker = createRuntimeBroker({
    metadata: () => runtime.metadata,
    permissionStore: () => new MemoryPermissionPolicyStore(),
    generation: () => generation,
    generationVisibility: () => undefined,
    pluginConsole: () => undefined,
  } as never)
  Object.assign(broker, { prompt: { request: async () => 'allow-once' } })
  runtime.register(broker)
  broker.register(identity, manifest, { pluginId: identity.id, moduleGeneration }, undefined, artifact)
  const connection = { connectionId: 'fixture', generation: 1 }
  broker.replaceAgentRuntimeConnection(connection)
  const owner = { pluginId: `${identity.source}:${identity.id}`, generation: 1 }
  const scopes = new AgentRouteSessionScopeAuthority({
    activeRoute: () => undefined,
    routes: () => [{ id: 'room-session-detail', path: '/room/:roomId/session/:sessionId', schemaVersion: 2 }],
    connectionGeneration: () => connection.generation,
    isLeaseActive: (_owner, leaseId) => broker.isAgentRuntimeLeaseActive(identity, leaseId),
    decide: async plan => {
      const result = await broker.authorizeAgentRuntime({
        identity,
        capability: plan.capability,
        sessionId: plan.scope.sessionIds[0],
        scopeSource: plan.scopeSource,
        connection,
      })
      return { authorized: result.authorized, ...(result.lease ? { leaseId: result.lease.leaseId } : {}) }
    },
  })
  scopes.install(
    owner,
    manifest.capabilities.filter(item => isAgentRuntimePermission(item.name))
      .map(item => ({ ...item, manifestVersion: 12 })) as never,
  )
  scopes.validateInstalledRoutes(owner)
  broker.setAgentTaskScopeValidator(
    (_identity, capability, sessionId, source) => scopes.tasks.validate(owner, capability, sessionId, source),
    async (_identity, capability, sessionId, source) =>
      await scopes.tasks.readback(owner, capability, sessionId, source),
  )
  let live = true
  const source = {
    $schema:
      'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/agent-task-permission-source.v1.schema.json',
    contract: 'cordisx.agent-task-permission-source/v1',
    schemaVersion: 1,
    kind: 'host-agent-task',
    owner,
    operationId: task.operationId,
    commandId: 'send',
    sessionId: 'child',
    definition,
    taskRegistrationId: 'task-registration',
    connectionGeneration: connection.generation,
  } as const
  const requester = { agentId: 'child', sessionId: 'child', agentGeneration: 1, definition }
  const authority = { agentId: 'leader', sessionId: 'leader', agentGeneration: 1, definition }
  const unbind = scopes.tasks.bind(source, requester, () => live, async () => live)
  try {
    expect(await scopes.tasks.authorizeRequest(owner, 'child')).toBe(true)
    const lease = await scopes.tasks.mint(owner, {
      requester,
      authority,
      registrationId: 'resolver',
      routingId: 'route',
    }, () => live)
    expect(lease?.authority.sessionId).toBe('leader')
    expect(scopes.tasks.leaseActive(owner, lease!, requester, authority)).toBe(true)
    live = false
    expect(scopes.tasks.leaseActive(owner, lease!, requester, authority)).toBe(false)
    live = true
    const history = await journal.recentRuntime(identity)
    expect(history.map(event => event.decisions[0]?.capability).sort()).toEqual([
      'approvals.answer',
      'approvals.request',
    ])
    expect(history.every(event => event.client === 'codex' && event.committedAt)).toBe(true)
    const nativeHistory = createOwnerAdapterPermissionHistory({
      homeDir,
      profileId,
      journal,
      loadPolicies: async () => [],
      reviewIdentity: async () => ({ identity, manifest, isCurrent: () => true }),
    })
    expect(await nativeHistory({ kind: 'plugin-authorization-history', pluginId: identity.id }, context))
      .toHaveLength(2)
    expect(JSON.stringify(history)).not.toContain('private task')
    expect(JSON.stringify(history)).not.toContain('private-child-thread')
    const competing = { ...task, operationId: 'op-2' }
    await call('native-session-task-claim', { operationId: competing.operationId, record: competing })
    expect(await scopes.tasks.authorizeRequest(owner, 'child')).toBe(false)
    live = false
    expect(
      await scopes.tasks.mint(
        owner,
        { requester, authority, registrationId: 'resolver', routingId: 'route' },
        () => live,
      ),
    ).toBeUndefined()
  } finally {
    unbind()
    broker.dispose()
    runtime.dispose()
    proof.close()
    controller.abort()
    globalThis.__cordisxPermissionPolicyRequestV1 = undefined
    globalThis.__cordisxPermissionPolicyReceiveV1 = undefined
    globalThis.__cordisxPermissionOnceRequestV1 = undefined
    globalThis.__cordisxPermissionOnceReceiveV1 = undefined
    vi.unstubAllGlobals()
    await rm(homeDir, { recursive: true, force: true })
  }
})
