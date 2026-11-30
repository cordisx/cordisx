import { createHash, webcrypto } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { decodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { PLUGIN_PACKAGE_SCHEMA_V12, PLUGIN_PACKAGE_SCHEMA_V6 } from '../packages/cli/src/launcher/packages/manifest.js'
import {
  issueNativeSessionHostToken,
  NativeAgentSessionBridge,
} from '../packages/cli/src/launcher/native-agent-session-rpc.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import { OwnerDocumentStore } from '../packages/cli/src/launcher/owner-document-store.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V6 } from '../packages/cli/src/permission-contracts.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V12 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'
import { localPackageV5 } from './suites/plugin-lifecycle.fixtures.js'
import { createServiceRendererPermissionHistory } from '../packages/cli/src/cli/service-renderer-permission-history.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { agentRuntimePolicyRecord } from '../packages/cli/src/agent-runtime-policy.js'
import type { ManagerRendererChannel } from '../packages/cli/src/cli/manager-renderer-sessions.js'

it.each(['route', 'task-routes'] as const)(
  'projects only plugin-owned Session IDs for %s into Web settings and history',
  async shape => {
    let f!: Awaited<ReturnType<typeof fixture>>
    let history!: ManagerRendererChannel
    const proof = new ManagerPermissionProofAuthority({
      profileId: 'default',
      generation: 'fixture-owner',
      isCurrent: context => f.participants.peer(context.rendererId) !== undefined,
    })
    f = await fixture({
      protectProfileInputs: true,
      installedPermissionPolicy: true,
      browserManagement: true,
      permissionProof: proof,
      extraChannels: () => [['fixture-history', { prepare: (payload, context) => history.prepare(payload, context) }]],
    })
    const signer = await createStandalonePermissionSigner({
      rendererId: f.handle.rendererId,
      profileId: f.profileId,
      generation: f.generation,
    }, { crypto: webcrypto as unknown as Crypto })
    const errors: string[] = []
    const completeBootstrap = f.bootstrap.complete.bind(f.bootstrap)
    vi.spyOn(f.bootstrap, 'complete').mockImplementation(async (...args) => {
      try {
        return await completeBootstrap(...args)
      } catch (error) {
        errors.push(String((error as Error)?.stack ?? error))
        throw error
      }
    })
    try {
      const source = await localPackageV5(f.root)
      const runtimeFile = path.join(source, 'runtime.json')
      const runtime = JSON.parse(await readFile(runtimeFile, 'utf8'))
      const taskRoutes = shape === 'task-routes'
      const route = { kind: 'host-route-param', routeId: 'room', param: 'sessionId' }
      const runtimeSchema = taskRoutes ? CORDISX_PLUGIN_MANIFEST_SCHEMA_V12 : CORDISX_PLUGIN_MANIFEST_SCHEMA_V6
      const runtimeText = JSON.stringify({
        ...runtime,
        $schema: runtimeSchema,
        schemaVersion: taskRoutes ? 12 : 6,
        capabilities: [
          ...runtime.capabilities,
          {
            name: 'approvals.answer',
            required: false,
            scope: taskRoutes
              ? {
                authorityRequester: { kind: 'approval-authority-requester-route', requester: route },
                taskRequester: { kind: 'agent-task-command', commandId: 'send' },
              }
              : { sessionIds: route },
          },
          ...(taskRoutes
            ? [{
              name: 'approvals.request',
              required: false,
              scope: { sessionIds: route, task: { kind: 'agent-task-command', commandId: 'send' } },
            }]
            : []),
          { name: 'sessions.read', required: true, scope: {} },
          { name: 'agents.create', required: true, scope: {} },
        ],
      })
      const packageFile = path.join(source, 'cordisx-package.json')
      const packageManifest = JSON.parse(await readFile(packageFile, 'utf8'))
      packageManifest.$schema = taskRoutes ? PLUGIN_PACKAGE_SCHEMA_V12 : PLUGIN_PACKAGE_SCHEMA_V6
      packageManifest.schemaVersion = taskRoutes ? 12 : 6
      packageManifest.compatibility.protocolSchemas = [runtimeSchema]
      packageManifest.runtimeManifest.schema = runtimeSchema
      packageManifest.runtimeManifest.digest = `sha256:${createHash('sha256').update(runtimeText).digest('hex')}`
      await writeFile(runtimeFile, runtimeText)
      await writeFile(packageFile, JSON.stringify(packageManifest))
      const staged = await f.coordinator.stagePackageSource({
        kind: 'local-directory',
        location: pathToFileURL(source).href,
      })
      const inspected = await f.coordinator.inspectStagedPackage(staged, 'inspect-session')
      const plan = (await f.coordinator.permissionReviewPlanV7({
        requestId: 'review-session',
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        expectedRevision: 0,
        target: { kind: 'candidate', candidateId: inspected.candidateId! },
      }))!
      const required = plan.declarations.filter(item => item.decisionRequired)
      expect(
        await f.coordinator.applyPermissionReviewV7({
          requestId: 'install-session',
          profileId: f.profileId,
          runtimeGeneration: f.generation,
          expectedRevision: 0,
          decision: {
            $schema:
              'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-decision.v7.schema.json',
            schemaVersion: 7,
            origin: 'explicit-user',
            planId: plan.planId,
            operation: plan.operation,
            profileId: plan.profileId,
            identity: plan.identity,
            binding: plan.binding,
            decisions: required.map(item => ({
              capability: item.capability,
              scope: item.scope,
              securityFingerprint: item.securityFingerprint,
              decision: 'allow-once',
            })),
          },
        }),
      ).toMatchObject({ outcome: 'applied' })
      const active = f.lifecycle.snapshot().active
      const plugin = active.plugins.find(item => item.id === staged.manifest.id)!
      const owner = {
        profileId: f.profileId,
        generation: f.generation,
        moduleGeneration: plugin.moduleGeneration,
        identity: { pluginId: plugin.id, source: staged.identitySource },
      }
      const options = {
        secret: 'fixture-secret',
        profileId: f.profileId,
        generation: f.generation,
        store: new OwnerDocumentStore(f.homeDir),
        principalAllowed: () => true,
      }
      const bridge = new NativeAgentSessionBridge(options)
      await bridge.handle({
        version: 1,
        requestId: 'save-session',
        token: issueOwnerDocumentPrincipalToken('fixture-secret', owner),
        nativeToken: issueNativeSessionHostToken(options),
        operation: 'native-session-save-binding',
        sessionId: 'owned-session',
        threadId: 'private-native-thread',
        completedTurns: 0,
      })
      const journal = new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
      const agentDecision = agentRuntimePolicyRecord({
        profileId: f.profileId,
        identity: owner.identity,
        capability: 'approvals.answer',
        sessionId: 'owned-session',
        policy: 'ask',
      })
      await (await journal.begin({
        client: 'codex',
        requestId: 'agent-once',
        records: [agentDecision],
        onceDecision: 'allow-once',
      })).commit()
      const createDecision = agentRuntimePolicyRecord({
        profileId: f.profileId,
        identity: owner.identity,
        capability: 'agents.create',
        sessionId: 'new-session',
        policy: 'ask',
      })
      await (await journal.begin({
        client: 'codex',
        requestId: 'agent-create-once',
        records: [createDecision],
        onceDecision: 'allow-once',
        runtimeIndex: true,
      })).commit()
      history = createServiceRendererPermissionHistory({
        homeDir: f.homeDir,
        profileId: f.profileId,
        generation: f.generation,
        bootstrap: f.bootstrap,
        journal,
      })
      await bridge.handle({
        version: 1,
        requestId: 'save-foreign-session',
        token: issueOwnerDocumentPrincipalToken('fixture-secret', {
          ...owner,
          identity: { pluginId: 'other', source: 'file:///fixture/other' },
        }),
        nativeToken: issueNativeSessionHostToken(options),
        operation: 'native-session-save-binding',
        sessionId: 'foreign-session',
        threadId: 'foreign-native-thread',
        completedTurns: 0,
      })
      const prepared = await f.call({ action: 'prepare' }) as any
      expect(prepared.status).toBe('ok')
      const complete = await f.call({
        action: 'complete',
        managerOrigin: 'http://127.0.0.1:43123',
        graphs: [],
        permissionPublicKey: signer.publicKey,
      }) as any
      expect(complete.status, JSON.stringify(errors)).toBe('ok')
      expect(f.managedUI.hasSessions()).toBe(true)
      const bytes = await decodeManagerRendererBundle(complete.value.bundle)
      try {
        const bundle = bytes.toString('utf8')
        expect(bundle).toContain('owned-session')
        expect(bundle).not.toContain('private-native-thread')
        expect(bundle).not.toContain('foreign-session')
        expect(bundle).not.toContain(staged.identitySource)
      } finally {
        bytes.fill(0)
      }
      const query = () =>
        f.sessions.call(
          f.invocation,
          'plugin-management',
          JSON.stringify({
            version: 1,
            requestId: 'query-session',
            token: 'renderer-binding-placeholder',
            profileId: f.profileId,
            operation: { kind: 'query' },
          }),
        ) as Promise<any>
      const preAdmission = await query()
      expect(preAdmission.value.value.ownerAgentPolicySessions).toEqual([{
        pluginId: plugin.id,
        moduleGeneration: plugin.moduleGeneration,
        sessionIds: ['owned-session'],
      }])
      const polling = f.sessions.poll(f.invocation, 3_000)
      const admitting = f.sessions.admit(f.invocation)
      const sync = (await polling as any).value.command
      await f.sessions.acknowledge(f.invocation, {
        id: sync.id,
        sequence: sync.sequence,
        ok: true,
        value: { active: sync.payload.active, registryEpoch: sync.payload.registryEpoch },
      })
      expect(await admitting).toMatchObject({ status: 'ok', value: { admitted: true } })
      const decisionHistory = await f.sessions.call(
        f.invocation,
        'fixture-history',
        JSON.stringify({
          requestId: 'read-agent-history',
          pluginId: plugin.id,
        }),
      ) as any
      expect(decisionHistory).toMatchObject({
        status: 'ok',
        value: {
          ok: true,
          value: [{
            record: { key: { capability: 'approvals.answer', scope: { sessionIds: ['owned-session'] } } },
            client: 'codex',
            decision: 'allow-once',
            committedAt: expect.any(String),
          }],
        },
      })
      expect(JSON.stringify(decisionHistory)).not.toContain(staged.identitySource)
      expect(JSON.stringify(decisionHistory)).not.toContain('private-native-thread')
      const createHistory = await f.sessions.call(
        f.invocation,
        'fixture-history',
        JSON.stringify({ requestId: 'read-create-history', pluginId: plugin.id, kind: 'lifecycle' }),
      ) as any
      expect(createHistory.value.value).toContainEqual(expect.objectContaining({
        client: 'codex',
        operation: 'runtime',
        decisions: [{ capability: 'agents.create', decision: 'allow-once' }],
      }))
      expect(JSON.stringify(createHistory)).not.toContain('new-session')
      const before = await query()
      expect(before.value.value.ownerAgentPolicySessions).toEqual([{
        pluginId: plugin.id,
        moduleGeneration: plugin.moduleGeneration,
        sessionIds: ['owned-session'],
      }])
      await bridge.handle({
        version: 1,
        requestId: 'save-later-session',
        token: issueOwnerDocumentPrincipalToken('fixture-secret', owner),
        nativeToken: issueNativeSessionHostToken(options),
        operation: 'native-session-save-binding',
        sessionId: 'later-session',
        threadId: 'later-native-thread',
        completedTurns: 0,
      })
      const after = await query()
      expect(after.value.value.ownerAgentPolicySessions).toEqual([{
        pluginId: plugin.id,
        moduleGeneration: plugin.moduleGeneration,
        sessionIds: ['owned-session', 'later-session'],
      }])
      expect(JSON.stringify(after)).not.toContain('foreign-session')
      expect(JSON.stringify(after)).not.toContain('later-native-thread')
    } finally {
      signer.close()
      proof.close()
      await f.close()
    }
  },
  30_000,
)
