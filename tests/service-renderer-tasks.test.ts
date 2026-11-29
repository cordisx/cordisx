import { webcrypto } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import {
  buildPermissionAuthorizationPlanV2,
  CapabilityRiskCatalog,
} from '../packages/cli/src/capability-risk-catalog.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { createServiceRendererPermissionOnce } from '../packages/cli/src/cli/service-renderer-permission-once.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import { ServiceRendererRuntimeGrants } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V4 } from '../packages/cli/src/permission-contracts.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../packages/cli/src/standalone-permission-contract.js'

it('checks the service permission before listing scoped tasks and consumes a one-use grant once', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-web-tasks-'))
  const scope = { rendererId: 'a'.repeat(64), profileId: 'default', generation: 'owner-1' }
  const alias = `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}`
  const digest = `sha256:${'c'.repeat(64)}` as const
  const token = 'd'.repeat(64)
  const identity = { id: 'demo', source: alias }
  const ownerIdentity = { id: 'demo', source: 'https://example.test/plugin' }
  const artifact = { version: '1.0.0', integrity: digest }
  const declaration = {
    name: 'tasks.catalog.read' as const,
    required: false,
    scope: { providers: ['codex'], cwdRoots: ['/allowed'] },
  }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V4,
    schemaVersion: 4,
    id: 'demo',
    services: [],
    capabilities: [declaration],
  }
  const staged = {
    digest,
    artifactIntegrity: digest,
    identitySource: ownerIdentity.source,
    manifest: { id: 'demo', version: artifact.version, runtimeManifest: manifest },
  }
  const controller = new AbortController()
  const context = {
    rendererId: scope.rendererId,
    profileId: scope.profileId,
    ownerGeneration: scope.generation,
    signal: controller.signal,
    admitted: true,
  }
  const evidence = { identity, ownerIdentity, moduleGeneration: 'graph-1', digest, artifact }
  let snapshot: any[] = []
  const bootstrap = {
    permissionAccess: {
      evidence: () => evidence,
      isCurrentEvidence: () => !controller.signal.aborted,
      snapshot: () => structuredClone(snapshot),
      initialModel: () => ({
        evidence,
        snapshot: structuredClone(snapshot),
        isCurrent: () => !controller.signal.aborted,
        verifyCurrent: async () => !controller.signal.aborted,
      }),
      project: (records: any[]) =>
        records.map(record => ({ ...record, key: { ...record.key, identity: { pluginId: 'demo', source: alias } } })),
      resolve: (records: any[]) =>
        records.map(record => ({
          ...record,
          key: { ...record.key, identity: { pluginId: 'demo', source: ownerIdentity.source } },
        })),
      runtimeOnceGrants: new ServiceRendererRuntimeGrants(),
    },
  }
  const proof = new ManagerPermissionProofAuthority({
    profileId: scope.profileId,
    generation: scope.generation,
    isCurrent: () => true,
  })
  const signer = await createStandalonePermissionSigner(scope, { crypto: webcrypto as unknown as Crypto })
  const journal = new PermissionDecisionJournal({ homeDir, profileId: scope.profileId })
  const loadPackage = (async () => staged) as never
  const once = createServiceRendererPermissionOnce({
    homeDir,
    profileId: scope.profileId,
    bootstrap: bootstrap as never,
    proof,
    journal,
    loadPackage,
  })
  let calls = 0
  const tasks = createServiceRendererTasks({
    homeDir,
    profileId: scope.profileId,
    bootstrap: bootstrap as never,
    documents: {
      principal: (_context: unknown, value: string) => {
        if (value !== token) throw new Error('invalid token')
        return {
          kind: 'active',
          identity,
          ownerIdentity,
          moduleGeneration: 'graph-1',
          isCurrent: () => !controller.signal.aborted,
        }
      },
    } as never,
    platform: {
      listTasks: async () => {
        calls++
        return {
          ok: true,
          value: {
            contract: 'cordisx.platform-session-page/v1',
            schemaVersion: 1,
            query: {},
            snapshotId: 'snapshot',
            sessions: [
              { ref: { providerId: 'codex', remoteSessionId: 'allowed' }, cwd: '/allowed/project' },
              { ref: { providerId: 'codex', remoteSessionId: 'other-dir' }, cwd: '/private' },
              { ref: { providerId: 'other', remoteSessionId: 'other-provider' }, cwd: '/allowed/project' },
            ],
          },
        }
      },
    } as never,
    loadPackage,
  })
  const request = (requestId: string, authorizationRequestId: string, input: unknown = {}) =>
    JSON.stringify({ version: 1, requestId, token, authorizationRequestId, input })
  try {
    proof.register({ ...context, admitted: false }, signer.publicKey)
    const plan = buildPermissionAuthorizationPlanV2({
      planId: 'auth-1',
      operation: 'runtime',
      profileId: scope.profileId,
      identity: { pluginId: identity.id, source: identity.source },
      binding: {
        operationId: 'auth-1',
        requestId: 'auth-1',
        runtimeGeneration: scope.generation,
        moduleGeneration: 'graph-1',
      },
      declarations: [declaration],
      policies: [],
      contextFor: () => ({
        operation: 'runtime',
        providerKind: 'current-connection',
        providerTrust: 'configured',
        availability: 'supported',
      }),
    }, new CapabilityRiskCatalog())
    const view = new PermissionAuthorizationViewModel(plan)
    view.select('tasks.catalog.read', 'allow-once')
    const selected = view.confirm()
    if (selected.status !== 'confirmed' || selected.decision.schemaVersion !== 2) throw new Error('fixture failed')
    const signed = await signer.signWebRuntimeOnce('auth-1', artifact, plan, selected.decision)
    await once.prepare(
      JSON.stringify({ requestId: 'auth-1', token: STANDALONE_PERMISSION_BINDING_MARKER, ...signed }),
      context,
    ).dispatch()
    expect(await tasks.prepare(request('list-1', 'auth-1'), context).dispatch()).toMatchObject({
      ok: true,
      value: { ok: true, value: { sessions: [{ ref: { remoteSessionId: 'allowed' } }] } },
    })
    expect(await tasks.prepare(request('replay', 'auth-1'), context).dispatch()).toMatchObject({
      ok: true,
      value: { ok: false },
    })
    expect(calls).toBe(1)
    snapshot = [{
      ...signed.record,
      key: { ...signed.record.key, identity: { pluginId: 'demo', source: ownerIdentity.source } },
      policy: 'allow-persistent',
    }]
    expect(await tasks.prepare(request('persistent', 'later'), context).dispatch()).toMatchObject({
      ok: true,
      value: { ok: true },
    })
    expect(await tasks.prepare(request('outside', 'later', { cwd: '/allowed/../private' }), context).dispatch())
      .toMatchObject({ ok: true, value: { ok: false } })
    expect(await tasks.prepare(request('other', 'later', { providerIds: ['other'] }), context).dispatch())
      .toMatchObject({ ok: true, value: { ok: false } })
    expect(calls).toBe(2)
    snapshot = [{ ...snapshot[0], policy: 'deny-persistent' }]
    expect(await tasks.prepare(request('denied', 'later'), context).dispatch()).toMatchObject({
      ok: true,
      value: { ok: false },
    })

    const initial = { ...context, admitted: false }
    const initialPlan = {
      ...plan,
      planId: 'initial-auth',
      binding: { ...plan.binding, operationId: 'initial-auth', requestId: 'initial-auth' },
    }
    const initialView = new PermissionAuthorizationViewModel(initialPlan)
    initialView.select('tasks.catalog.read', 'allow-once')
    const initialDecision = initialView.confirm()
    if (initialDecision.status !== 'confirmed' || initialDecision.decision.schemaVersion !== 2) {
      throw new Error('fixture failed')
    }
    snapshot = []
    const initialSigned = await signer.signWebRuntimeOnce(
      'initial-auth',
      artifact,
      initialPlan,
      initialDecision.decision,
    )
    await once.prepare(
      JSON.stringify({ requestId: 'initial-auth', token: STANDALONE_PERMISSION_BINDING_MARKER, ...initialSigned }),
      initial,
    ).dispatch()
    expect(await tasks.prepare(request('initial-list', 'initial-auth'), initial).dispatch()).toMatchObject({
      ok: true,
      value: { ok: true, value: { sessions: [{ ref: { remoteSessionId: 'allowed' } }] } },
    })
    expect(await tasks.prepare(request('initial-replay', 'initial-auth'), initial).dispatch()).toMatchObject({
      ok: true,
      value: { ok: false },
    })
    snapshot = [{
      ...initialSigned.record,
      key: { ...initialSigned.record.key, identity: { pluginId: 'demo', source: ownerIdentity.source } },
      policy: 'allow-persistent',
    }]
    expect(await tasks.prepare(request('initial-persistent', 'unused'), initial).dispatch()).toMatchObject({
      ok: true,
      value: { ok: true },
    })
    expect(() =>
      tasks.prepare(
        JSON.stringify({
          version: 1,
          requestId: 'initial-create',
          token,
          authorizationRequestId: 'unused',
          operation: 'create',
          input: { cwd: '/allowed', model: { providerId: 'codex', modelId: 'model' } },
        }),
        initial,
      )
    ).toThrow('renderer-tasks-unavailable')
  } finally {
    controller.abort()
    proof.close()
    signer.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})
