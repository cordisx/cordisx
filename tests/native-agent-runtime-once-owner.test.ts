import { webcrypto } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V8,
} from '../packages/cli/src/permission-contracts.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V12 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { createOwnerAdapterPermissionPolicy } from '../packages/cli/src/cli/owner-adapter-permission-policy.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { createOwnerAdapterPermissionHistory } from '../packages/cli/src/cli/owner-adapter-permission-history.js'
import { prepareNativePermissionBootstrap } from '../packages/cli/src/renderer/native-permission-bootstrap.js'
import { prepareStandalonePolicyRuntime } from '../packages/cli/src/renderer/standalone-policy-runtime.js'
import { createRuntimeBroker } from '../packages/cli/src/renderer/runtime-permission-broker.js'
import { MemoryPermissionPolicyStore, normalizePluginManifest } from '../packages/cli/src/renderer/platform.js'
import { agentRuntimePolicyRecord } from '../packages/cli/src/agent-runtime-policy.js'
import { agentCreatePolicyRecord } from '../packages/cli/src/agent-create-policy.js'
import { OwnerDocumentStore } from '../packages/cli/src/launcher/owner-document-store.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import {
  issueNativeSessionHostToken,
  NativeAgentSessionBridge,
} from '../packages/cli/src/launcher/native-agent-session-rpc.js'
import { exactCertification } from './suites/plugin-lifecycle.fixtures.js'

it.each(['literal', 'route', 'unbound', 'authority', 'task-route', 'task-authority', 'create'] as const)(
  'uses the service for a native %s Session decision',
  async scope => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-native-agent-owner-'))
    const document = new JSDOM('<!doctype html><html><body></body></html>').window.document
    vi.stubGlobal('document', document)
    vi.stubGlobal('crypto', webcrypto)
    const profileId = 'default', generation = 'owner-1', moduleGeneration = 'module-1'
    const rendererId = 'a'.repeat(64), digest = `sha256:${'c'.repeat(64)}` as const
    const identity = { id: 'demo', source: 'https://example.test/plugin' }
    const artifact = { version: '1.0.0', integrity: digest }
    const capability = scope === 'create'
      ? 'agents.create' as const
      : scope === 'unbound'
      ? 'sessions.read' as const
      : scope === 'task-route'
      ? 'approvals.request' as const
      : 'approvals.answer' as const
    const requesterRoute = { kind: 'host-route-param', routeId: 'room', param: 'sessionId' }
    const authorityScope = { kind: 'approval-authority-requester-route', requester: requesterRoute }
    const declarationScope = scope === 'unbound' || scope === 'create'
      ? {}
      : scope === 'literal'
      ? { sessionIds: ['session-a'] }
      : scope === 'route'
      ? { sessionIds: requesterRoute }
      : scope === 'authority'
      ? { authorityRequester: authorityScope }
      : scope === 'task-route'
      ? { sessionIds: requesterRoute, task: { kind: 'agent-task-command', commandId: 'send' } }
      : { authorityRequester: authorityScope, taskRequester: { kind: 'agent-task-command', commandId: 'send' } }
    const taskVersion = scope === 'task-route' || scope === 'task-authority'
    const authorityVersion = scope === 'authority'
    const manifest = {
      $schema: taskVersion
        ? CORDISX_PLUGIN_MANIFEST_SCHEMA_V12
        : authorityVersion
        ? CORDISX_PLUGIN_MANIFEST_SCHEMA_V8
        : CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
      schemaVersion: taskVersion ? 12 : authorityVersion ? 8 : 6,
      id: identity.id,
      services: [],
      capabilities: [{
        name: capability,
        required: scope === 'unbound' || scope === 'create',
        scope: declarationScope,
      }],
    }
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
    let policies: any[] = []
    let certified = false
    let revokeDuringLookup = false, certificationReads = 0
    const handler = createOwnerAdapterPermissionPolicy({
      homeDir,
      configPath: path.join(homeDir, 'config.json'),
      profileId,
      generation,
      lifecycle: { snapshot: () => ({ active, registryEpoch: 1 }) } as never,
      loadPolicies: async () => policies,
      journal,
      proof,
      certifiedPermissionForArtifact: async input => {
        if (revokeDuringLookup && ++certificationReads > 1) certified = false
        return certified ? exactCertification(input) : undefined
      },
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
    let lastRequest: any
    let beforeReply: (() => void) | undefined
    globalThis.__cordisxPermissionOnceRequestV1 = payload => {
      const { token: _token, ...request } = JSON.parse(payload)
      lastRequest = { kind: 'permission-once', ...request }
      void handler(lastRequest, context).then(
        value => {
          beforeReply?.()
          globalThis.__cordisxPermissionOnceReceiveV1?.(
            JSON.stringify({ requestId: request.requestId, ok: true, value }),
          )
        },
        () =>
          globalThis.__cordisxPermissionOnceReceiveV1?.(JSON.stringify({ requestId: request.requestId, ok: false })),
      )
    }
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
    const store = new MemoryPermissionPolicyStore()
    const broker = createRuntimeBroker({
      metadata: () => runtime.metadata,
      permissionStore: () => store,
      generation: () => generation,
      generationVisibility: () => undefined,
      pluginConsole: () => undefined,
    } as never)
    // Simulate the user's trusted choice; the rest is the actual runtime/owner binding.
    const prompt = vi.fn(async () => 'allow-once' as const)
    Object.assign(broker, { prompt: { request: prompt } })
    runtime.register(broker)
    broker.register(
      identity,
      normalizePluginManifest(manifest, identity.id),
      { pluginId: identity.id, moduleGeneration },
      undefined,
      artifact,
    )
    const connection = { connectionId: 'fixture', generation: 1 }
    broker.replaceAgentRuntimeConnection(connection)
    const route = {
      kind: 'host-route' as const,
      active: true as const,
      owner: { pluginId: identity.id, source: identity.source },
      routeId: 'room',
      routeInstanceId: 'room-one',
      path: '/room/session-a',
      params: { sessionId: scope === 'authority' || scope === 'task-authority' ? 'requester-a' : 'session-a' },
    }
    if (scope === 'route' || scope === 'authority' || scope === 'task-route' || scope === 'task-authority') {
      broker.replaceAgentRuntimeRouteScope(route)
    }
    const request = {
      identity,
      capability,
      sessionId: 'session-a',
      scopeSource: ['route', 'authority', 'task-route', 'task-authority'].includes(scope)
        ? route
        : scope === 'create'
        ? { kind: 'host-create' as const, reservedSessionId: 'session-a' }
        : { kind: 'host-exact' as const, exactSessionId: 'session-a' },
      connection,
    }
    try {
      if (scope !== 'literal' && scope !== 'create') {
        expect((await broker.authorizeAgentRuntime(request)).authorized).toBe(false)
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
        await bridge.handle({
          version: 1,
          requestId: 'save',
          token: issueOwnerDocumentPrincipalToken('fixture', principal),
          nativeToken: issueNativeSessionHostToken(options),
          operation: 'native-session-save-binding',
          sessionId: 'session-a',
          threadId: 'thread-a',
          completedTurns: 0,
        })
      }
      if (scope === 'create') {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
        broker.replaceCertifiedPermissionSnapshot({
          revision: 1,
          projections: [exactCertification({
            source: identity.source,
            pluginId: identity.id,
            ...artifact,
          })],
        })
        const automatic = (sessionId: string) => ({
          ...request,
          sessionId,
          scopeSource: { kind: 'host-create' as const, reservedSessionId: sessionId },
        })
        const noOwnerCert = await broker.authorizeAgentRuntime(automatic('uncertified-owner'))
        expect(prompt).not.toHaveBeenCalled()
        expect(lastRequest?.proof?.proof?.payload?.authorizationOrigin).toBe('certified-policy')
        expect(noOwnerCert.authorized).toBe(false)
        const downgraded = structuredClone(lastRequest)
        delete downgraded.proof.proof.payload.authorizationOrigin
        await expect(handler(downgraded, context)).rejects.toThrow()
        certified = true
        revokeDuringLookup = true
        expect((await broker.authorizeAgentRuntime(automatic('revoked-owner'))).authorized).toBe(false)
        revokeDuringLookup = false
        certified = true
        const automaticResult = await broker.authorizeAgentRuntime(automatic('certified-owner'))
        expect(automaticResult.authorized).toBe(true)
        expect(prompt).not.toHaveBeenCalled()
        expect(lastRequest.proof.proof.payload.authorizationOrigin).toBe('certified-policy')
        expect(await journal.recent([lastRequest.record])).toEqual([])
        certified = false
        broker.replaceCertifiedPermissionSnapshot({ revision: 2, projections: [] })
        expect(broker.isAgentRuntimeLeaseActive(identity, automaticResult.lease!.leaseId)).toBe(false)
        vi.useRealTimers()
      }
      const result = await broker.authorizeAgentRuntime(request)
      expect(result.authorized).toBe(true)
      expect(await journal.recent([lastRequest.record])).toMatchObject([{
        entry: { client: 'codex', changes: [{ capability, policy: 'allow-once' }] },
        committedAt: expect.any(String),
      }])
      const history = createOwnerAdapterPermissionHistory({
        homeDir,
        profileId,
        journal,
        loadPolicies: async () => policies,
        reviewIdentity: async () => ({ identity, manifest, isCurrent: () => true }),
      })
      if (scope !== 'create') {
        expect(await history({ kind: 'permission-history', pluginId: identity.id }, context)).toMatchObject([{
          record: { key: { capability, scope: { sessionIds: ['session-a'] } } },
          client: 'codex',
          decision: 'allow-once',
          committedAt: expect.any(String),
        }])
      }
      expect(await history({ kind: 'plugin-authorization-history', pluginId: identity.id }, context)).toMatchObject([{
        client: 'codex',
        operation: 'runtime',
        decisions: [{ capability, decision: 'allow-once' }],
      }])
      await expect(handler(lastRequest, context)).rejects.toThrow()
      const signed = await prepared.standalonePermissionSigner!.signAgentRuntimeOnce(
        'tamper-1',
        moduleGeneration,
        artifact,
        lastRequest.record,
        'allow-once',
        undefined,
        scope === 'create' ? { kind: 'host-create', reservedSessionId: 'session-a' } : undefined,
      )
      const signedRequest = { kind: 'permission-once', requestId: 'tamper-1', ...signed }
      await expect(handler({
        ...signedRequest,
        record: { ...signed.record, key: { ...signed.record.key, scope: { sessionIds: ['other'] } } },
      }, context)).rejects.toThrow()
      if (scope === 'create') {
        const changed = structuredClone(signedRequest) as any
        changed.proof.proof.payload.createScope.reservedSessionId = 'other'
        await expect(handler(changed, context)).rejects.toThrow()
      }
      expect(await handler(signedRequest, context)).toBe(true)
      policies = [agentRuntimePolicyRecord({
        profileId,
        identity: { pluginId: identity.id, source: identity.source },
        capability,
        sessionId: 'session-a',
        policy: 'deny-persistent',
      })]
      expect((await broker.authorizeAgentRuntime(request)).authorized).toBe(false)
      policies = []
      beforeReply = () => broker.replaceAgentRuntimeConnection({ ...connection, generation: 2 })
      expect((await broker.authorizeAgentRuntime(request)).authorized).toBe(false)
      if (scope === 'create') {
        beforeReply = undefined
        const future = agentCreatePolicyRecord({
          profileId,
          identity: { pluginId: identity.id, source: identity.source },
          declaration: normalizePluginManifest(manifest, identity.id).capabilities[0]!,
          policy: 'allow-persistent',
        })
        policies = [future]
        expect(
          await broker.adoptOwnerScopedAgentRuntimePolicy({
            requestId: 'future-allow',
            origin: false,
            identity,
            moduleGeneration,
            expected: [],
            updates: [future],
            candidate: [future],
          }),
        ).toBe(true)
        const nextRequest = {
          ...request,
          sessionId: 'session-b',
          scopeSource: { kind: 'host-create' as const, reservedSessionId: 'session-b' },
          connection: { ...connection, generation: 2 },
        }
        expect((await broker.authorizeAgentRuntime(nextRequest)).authorized).toBe(true)
        expect(lastRequest.proof.proof.payload.persistentCreateFingerprint).toBe(future.key.securityFingerprint)
        expect(await journal.recent([future])).toMatchObject([{
          entry: { client: 'codex', changes: [{ capability: 'agents.create', policy: 'allow-persistent' }] },
          committedAt: expect.any(String),
        }])
        const wrongPolicy = await prepared.standalonePermissionSigner!.signAgentRuntimeOnce(
          'wrong-policy',
          moduleGeneration,
          artifact,
          agentRuntimePolicyRecord({
            profileId,
            identity: { pluginId: identity.id, source: identity.source },
            capability: 'agents.create',
            sessionId: 'session-d',
            policy: 'ask',
          }),
          'allow-once',
          undefined,
          { kind: 'host-create', reservedSessionId: 'session-d' },
          `sha256:${'0'.repeat(64)}`,
        )
        await expect(handler({ kind: 'permission-once', requestId: 'wrong-policy', ...wrongPolicy }, context))
          .rejects.toThrow()
        policies = [{ ...future, policy: 'deny-persistent' }]
        expect(
          (await broker.authorizeAgentRuntime({
            ...nextRequest,
            sessionId: 'session-c',
            scopeSource: { kind: 'host-create', reservedSessionId: 'session-c' },
          })).authorized,
        ).toBe(false)
        policies = []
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
        await bridge.handle({
          version: 1,
          requestId: 'save',
          token: issueOwnerDocumentPrincipalToken('fixture', principal),
          nativeToken: issueNativeSessionHostToken(options),
          operation: 'native-session-save-binding',
          sessionId: 'session-a',
          threadId: 'thread-a',
          completedTurns: 0,
        })
        const duplicate = await prepared.standalonePermissionSigner!.signAgentRuntimeOnce(
          'duplicate-create',
          moduleGeneration,
          artifact,
          agentRuntimePolicyRecord({
            profileId,
            identity: { pluginId: identity.id, source: identity.source },
            capability: 'agents.create',
            sessionId: 'session-a',
            policy: 'ask',
          }),
          'allow-once',
          undefined,
          { kind: 'host-create', reservedSessionId: 'session-a' },
        )
        await expect(handler({ kind: 'permission-once', requestId: 'duplicate-create', ...duplicate }, context))
          .rejects.toThrow()
      }
    } finally {
      vi.useRealTimers()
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
  },
)
