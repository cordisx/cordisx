import { pathToFileURL } from 'node:url'
import { createHash, randomBytes, webcrypto } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createOwnerAdapterLifecyclePolicy } from '../packages/cli/src/cli/owner-adapter-lifecycle-policy.js'
import { createOwnerAdapterLifecycleReview } from '../packages/cli/src/cli/owner-adapter-lifecycle-review.js'
import { decodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { fenceAdapterOrigin } from '../packages/cli/src/cli/manager-origin-fence.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { ServiceOwnerPermissionConsumers } from '../packages/cli/src/cli/service-owner-permission-consumers.js'
import { runtimeGrantPolicyRevision } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { loadHomeConfig } from '../packages/cli/src/config/home-config.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { handlePluginLifecycleBindingRequest } from '../packages/cli/src/launcher/plugin-lifecycle-rpc.js'
import { attachmentHomeDigest } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import type { DeferredPermissionDecision, DeferredPermissionPlan } from '../packages/cli/src/permission-deferral.js'
import { isPermissionPolicyRecordV2 } from '../packages/cli/src/permission-persistence.js'
import { normalizePermissionPolicyRecordV2 } from '../packages/cli/src/permission-model-v2.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V2 } from '../packages/cli/src/permission-contracts.js'
import { verifyOwnerPolicyPacket } from '../packages/cli/src/renderer/owner-policy-verification.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'
import { localPackageV5 } from './suites/plugin-lifecycle.fixtures.js'

it.each([
  { withWeb: false, capabilities: ['models.read'], once: undefined },
  { withWeb: true, capabilities: ['models.read'], once: undefined },
  { withWeb: false, capabilities: ['tasks.catalog.read'], once: undefined },
  { withWeb: true, capabilities: ['tasks.catalog.read'], once: undefined },
  { withWeb: false, capabilities: ['models.read', 'tasks.catalog.read'], once: undefined },
  { withWeb: false, capabilities: ['models.read', 'tasks.catalog.read', 'tasks.create'], once: undefined },
  { withWeb: false, capabilities: ['models.read', 'tasks.catalog.read'], once: 'tasks.catalog.read' },
  { withWeb: true, capabilities: ['models.read', 'tasks.create'], once: 'tasks.create' },
  { withWeb: false, capabilities: ['models.read', 'tasks.create', 'ui.host-dom.read'], once: 'tasks.create' },
  { withWeb: false, capabilities: ['models.read', 'ui.host-dom.read'], once: undefined },
  { withWeb: true, capabilities: ['models.read', 'ui.host-dom.read'], once: undefined },
])('persists a native $capabilities install review with Web present: $withWeb', async ({
  withWeb,
  capabilities,
  once,
}) => {
  let native: OwnerAdapterSessions | undefined
  let f!: Awaited<ReturnType<typeof fixture>>
  const proof = new ManagerPermissionProofAuthority({
    profileId: 'default',
    generation: 'fixture-owner',
    isCurrent: context => f.participants.peer(context.rendererId) !== undefined,
  })
  f = await fixture({
    protectProfileInputs: true,
    nativeSessions: () => native,
    browserManagement: withWeb,
    coordinateLifecycle: withWeb,
    quiesceUnsupportedForNative: withWeb && capabilities.some(capability => capability !== 'models.read'),
    installedPermissionPolicy: true,
    permissionProof: proof,
  })
  const signer = await createStandalonePermissionSigner({
    rendererId: f.handle.rendererId,
    profileId: f.profileId,
    generation: f.generation,
  }, { crypto: webcrypto as unknown as Crypto })
  if (withWeb) {
    expect((await f.call({ action: 'prepare' }) as any).status).toBe('ok')
    expect(
      (await f.call({
        action: 'complete',
        managerOrigin: 'http://127.0.0.1:43123',
        graphs: [],
        permissionPublicKey: signer.publicKey,
      }) as any).status,
    ).toBe('ok')
    const poll = f.sessions.poll(f.invocation, 3000)
    const admission = f.sessions.admit(f.invocation)
    const sync = (await poll as any).value.command
    await f.sessions.acknowledge(f.invocation, {
      id: sync.id,
      sequence: sync.sequence,
      ok: true,
      value: { active: sync.payload.active, registryEpoch: sync.payload.registryEpoch },
    })
    expect(await admission).toMatchObject({ status: 'ok', value: { admitted: true } })
  } else await f.sessions.close(f.invocation)
  const journal = new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
  const loadPolicies = async () =>
    (await loadHomeConfig(f.configPath)).permissions.filter(record => record.key.profileId === f.profileId)
  let review!: ReturnType<typeof createOwnerAdapterLifecycleReview>
  native = new OwnerAdapterSessions({
    scope: {
      homeDigest: attachmentHomeDigest(f.homeDir),
      ownerAppId: 'codex',
      profileId: f.profileId,
      generation: f.generation,
    },
    adapter: { appId: 'codex', adapterId: 'codex-desktop' },
    snapshot: () => f.lifecycle.snapshot(),
    attach: async peer => await f.lifecycle.attach(peer),
    acquirePermissionFence: async () => await f.bootstrap.permissionAccess.acquireAdapterPermissionFence(),
    lifecycle: async (payload, context) => await review(payload as never, context),
    ownerCurrent: () => true,
    identify: async () => 'alive',
  })
  const consumers = new ServiceOwnerPermissionConsumers({
    profileId: f.profileId,
    generation: f.generation,
    participants: f.participants,
    lifecycle: f.lifecycle,
    nativeAdapters: native,
    ownerCurrent: () => true,
    loadPolicies,
  })
  const handler = { token: 'fixture', profileId: f.profileId, generation: f.generation, coordinator: f.coordinator }
  review = createOwnerAdapterLifecycleReview({
    homeDir: f.homeDir,
    coordinator: f.coordinator,
    journal,
    runtimeGrants: () => f.bootstrap.permissionAccess.runtimeOnceGrants,
    loadPolicies,
    dispatch: async request => await handlePluginLifecycleBindingRequest(handler, request),
    commitPolicy: createOwnerAdapterLifecyclePolicy({
      homeDir: f.homeDir,
      configPath: f.configPath,
      profileId: f.profileId,
      generation: f.generation,
      lifecycle: f.lifecycle,
      loadPolicies,
      runtime: () => ({
        bootstrap: f.bootstrap,
        consumers,
        fence: async rendererId =>
          await fenceAdapterOrigin({
            sessions: f.sessions,
            participants: f.participants,
            lifecycle: f.lifecycle,
            originRendererId: rendererId,
            reserveAdditionalPeers: async () => await native!.reserveForLifecycle(),
          }),
      }),
    }),
  })
  let broker: PermissionBroker | undefined
  let webBroker: PermissionBroker | undefined
  try {
    const opened = (await native.open({ pid: 123, processStartedAt: 'fixture' }))!
    const admission = native.admit(opened.sessionId, opened.grant)
    const sync = (await native.poll(opened.sessionId, opened.grant, 3000))!.command!
    expect(
      await native.acknowledge(opened.sessionId, opened.grant, {
        id: sync.id,
        sequence: sync.sequence,
        ok: true,
        value: sync.payload,
      }),
    ).toBe(true)
    expect(await admission).toBe(true)
    const hostDom = capabilities.includes('ui.host-dom.read')
    const source = await localPackageV5(f.root, hostDom, hostDom)
    if (capabilities.length !== 1 || capabilities[0] !== 'models.read') {
      const runtimePath = path.join(source, 'runtime.json')
      const packagePath = path.join(source, 'cordisx-package.json')
      const runtime = JSON.parse(await readFile(runtimePath, 'utf8'))
      runtime.capabilities = capabilities.map(name =>
        name === 'ui.host-dom.read'
          ? runtime.capabilities.find((value: { name: string }) => value.name === name)
          : {
            ...runtime.capabilities[0],
            name,
            ...(name === 'tasks.create' ? { scope: { providers: ['codex'], cwdRoots: ['/tmp/fixture'] } } : {}),
          }
      )
      const runtimeText = `${JSON.stringify(runtime, null, 2)}\n`
      const pkg = JSON.parse(await readFile(packagePath, 'utf8'))
      pkg.runtimeManifest.digest = `sha256:${createHash('sha256').update(runtimeText).digest('hex')}`
      await writeFile(runtimePath, runtimeText)
      await writeFile(packagePath, `${JSON.stringify(pkg, null, 2)}\n`)
    }
    const staged = await f.coordinator.stagePackageSource({
      kind: 'local-directory',
      location: pathToFileURL(source).href,
    })
    const candidate = await f.coordinator.inspectStagedPackage(staged, 'native-model-inspect')
    const scope = { profileId: f.profileId, runtimeGeneration: f.generation, expectedRevision: 0 }
    const planned = await native.requestLifecycle(opened.sessionId, opened.grant, {
      kind: 'permission-review-plan-v7',
      requestId: 'native-model-plan',
      request: {
        ...scope,
        requestId: 'native-model-plan',
        target: { kind: 'candidate', candidateId: candidate.candidateId! },
      },
    })
    expect(planned.available).toBe(true)
    const plan = (planned as { value: DeferredPermissionPlan }).value
    const items = plan.declarations.filter(value => value.decisionRequired)
    expect(items).toHaveLength(capabilities.length)
    const decision: DeferredPermissionDecision = {
      $schema:
        'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-decision.v7.schema.json',
      schemaVersion: 7,
      origin: 'explicit-user',
      planId: plan.planId,
      operation: plan.operation,
      profileId: plan.profileId,
      identity: plan.identity,
      binding: plan.binding,
      decisions: items.map(item => ({
        capability: item.capability,
        scope: item.scope,
        securityFingerprint: item.securityFingerprint,
        decision: item.capability === once ? 'allow-once' : 'allow-persistent',
      })),
    }
    let done = false
    const applying = native.requestLifecycle(opened.sessionId, opened.grant, {
      kind: 'permission-review-apply-v7',
      requestId: 'native-model-apply',
      request: { ...scope, requestId: 'native-model-apply', decision },
    }).finally(() => done = true)
    let webQuiesced = false
    const webWorker = (async () => {
      if (!withWeb) return
      let webStage: any
      while (!done) {
        const response = await f.sessions.poll(f.invocation, 1000) as any
        const command = response.value?.command
        if (!command) continue
        const payload = command.payload
        let value: unknown
        if (command.method === 'quiesce') {
          value = {
            fenceId: payload.fenceId,
            rendererId: f.handle.rendererId,
            ownerGeneration: f.generation,
            quiesced: true,
          }
          webQuiesced = true
        } else if (command.method === 'prepare') value = payload
        else if (command.method === 'stage') {
          webStage = payload
          const binding = payload.ownerDocumentBindings.find((entry: any) => entry.pluginId === staged.manifest.id)
          const identity = { id: binding.pluginId, source: binding.source }
          webBroker = new PermissionBroker(
            new MemoryPermissionPolicyStore(),
            { request: async () => 'deny' },
            () => new Date(),
            30_000,
            f.profileId,
            f.generation,
          )
          webBroker.register(identity, normalizePluginManifest(payload.package.manifest.runtimeManifest, identity.id), {
            pluginId: identity.id,
            moduleGeneration: binding.moduleGeneration,
          })
          await webBroker.authorizeActivationV7(identity, payload.authorizationDecision, 'install')
          value = {
            transactionId: payload.transactionId,
            transactionEpoch: payload.transactionEpoch,
            expectedRegistryEpoch: payload.expectedRegistryEpoch,
            afterRegistryEpoch: payload.afterRegistryEpoch,
            observation: payload.candidate,
            affectedPluginIds: payload.affectedPluginIds,
          }
        } else if (command.method === 'publish') {
          value = {
            transactionId: webStage.transactionId,
            transactionEpoch: webStage.transactionEpoch,
            registryEpoch: webStage.afterRegistryEpoch,
            active: webStage.candidate,
            retiring: webStage.previous,
            notificationErrors: [],
          }
        } else if (command.method === 'complete') {
          value = {
            transactionId: webStage.transactionId,
            transactionEpoch: webStage.transactionEpoch,
            registryEpoch: webStage.afterRegistryEpoch,
            active: webStage.candidate,
            disposedAfter: webStage.previous,
          }
        } else if (command.method === 'finalize') value = { transactionId: payload.transactionId }
        else if (command.method === 'permission-policy') {
          expect(payload.origin).toBe(false)
          expect(await webBroker!.adoptOwnerRuntimePolicies(payload)).toBe(true)
          value = {
            rendererId: payload.rendererId,
            ownerGeneration: payload.ownerGeneration,
            handoffId: payload.handoffId,
            requestId: payload.requestId,
            moduleGeneration: payload.moduleGeneration,
            adopted: true,
          }
        } else throw new Error(`unexpected Web command: ${command.method}`)
        expect(
          await f.sessions.acknowledge(f.invocation, {
            id: command.id,
            sequence: command.sequence,
            ok: true,
            value,
          }),
        ).toMatchObject({ status: 'ok' })
        if (webQuiesced) {
          expect(await f.sessions.close(f.invocation)).toBe(true)
          return
        }
      }
    })()
    let stage: any
    let adopted = false
    for (let count = 0; count < 15 && !done; count++) {
      const command = (await native.poll(opened.sessionId, opened.grant, 1000))?.command
      if (!command) continue
      const payload = command.payload as any
      let value: unknown
      if (command.method === 'prepare') value = payload
      else if (command.method === 'stage') {
        stage = payload
        const active = payload.candidate.plugins.find((plugin: any) => plugin.id === staged.manifest.id)
        const identity = { id: staged.manifest.id, source: staged.identitySource }
        broker = new PermissionBroker(
          new MemoryPermissionPolicyStore(),
          { request: async () => 'deny' },
          () => new Date(),
          30_000,
          f.profileId,
          f.generation,
        )
        broker.register(identity, normalizePluginManifest(staged.manifest.runtimeManifest, identity.id), {
          pluginId: identity.id,
          moduleGeneration: active.moduleGeneration,
        })
        await broker.authorizeActivationV7(identity, payload.authorizationDecision, 'install')
        value = {
          transactionId: payload.transactionId,
          transactionEpoch: payload.transactionEpoch,
          expectedRegistryEpoch: payload.expectedRegistryEpoch,
          afterRegistryEpoch: payload.afterRegistryEpoch,
          observation: payload.candidate,
          affectedPluginIds: payload.affectedPluginIds,
        }
      } else if (command.method === 'publish') {
        value = {
          transactionId: stage.transactionId,
          transactionEpoch: stage.transactionEpoch,
          registryEpoch: stage.afterRegistryEpoch,
          active: stage.candidate,
          retiring: stage.previous,
          notificationErrors: [],
        }
      } else if (command.method === 'complete') {
        value = {
          transactionId: stage.transactionId,
          transactionEpoch: stage.transactionEpoch,
          registryEpoch: stage.afterRegistryEpoch,
          active: stage.candidate,
          disposedAfter: stage.previous,
        }
      } else if (command.method === 'finalize') value = { transactionId: payload.transactionId }
      else if (command.method === 'permission-policy') {
        const transition = await verifyOwnerPolicyPacket(payload, {
          profileId: f.profileId,
          generation: f.generation,
          rendererId: opened.rendererId,
          key: opened.policyPublicKey,
        })
        expect(transition?.origin).toBe(false)
        expect(
          (transition!.updates[0] as { schemaVersion: number }).schemaVersion === 4
            ? await broker!.adoptOwnerHostDomPolicy(transition!)
            : await broker!.adoptOwnerRuntimePolicies(transition!),
        ).toBe(true)
        adopted = true
        value = {
          rendererId: opened.rendererId,
          ownerGeneration: f.generation,
          handoffId: transition!.handoffId,
          requestId: transition!.requestId,
          moduleGeneration: transition!.moduleGeneration,
          adopted: true,
        }
      } else throw new Error(`unexpected native command: ${command.method}`)
      expect(
        await native.acknowledge(opened.sessionId, opened.grant, {
          id: command.id,
          sequence: command.sequence,
          ok: true,
          value,
        }),
      ).toBe(true)
    }
    expect(await applying).toMatchObject({ available: true, value: { outcome: 'applied' } })
    await webWorker
    expect(adopted).toBe(true)
    const policies = await loadPolicies()
    const persisted = capabilities.filter(capability => capability !== once)
    expect(policies).toHaveLength(persisted.length)
    expect(policies).toEqual(
      expect.arrayContaining(
        persisted.map(capability =>
          expect.objectContaining({ key: expect.objectContaining({ capability }), policy: 'allow-persistent' })
        ),
      ),
    )
    const saved = policies.find(isPermissionPolicyRecordV2)!
    const active = f.lifecycle.snapshot().active.plugins.find(plugin => plugin.id === staged.manifest.id)!
    expect(f.bootstrap.permissionAccess.runtimeOnceGrants.consumeActivation({
      record: { ...saved, policy: 'ask' },
      moduleGeneration: active.moduleGeneration,
      digest: active.digest,
      rendererId: f.handle.rendererId,
    })).toBe(false)
    if (once === 'tasks.create') {
      const selected = decision.decisions.find(item => item.capability === once)!
      const record = normalizePermissionPolicyRecordV2({
        $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
        schemaVersion: 2,
        key: {
          profileId: f.profileId,
          identity: decision.identity,
          capability: selected.capability,
          scope: selected.scope,
          securityFingerprint: selected.securityFingerprint,
        },
        policy: 'ask',
      })
      const receipt = {
        record,
        moduleGeneration: active.moduleGeneration,
        digest: active.digest,
        policyRevision: runtimeGrantPolicyRevision(policies),
      }
      expect(f.bootstrap.permissionAccess.runtimeOnceGrants.consumeActivation({
        ...receipt,
        rendererId: f.handle.rendererId,
      })).toBe(false)
      expect(f.bootstrap.permissionAccess.runtimeOnceGrants.consumeActivation({
        ...receipt,
        rendererId: opened.rendererId,
      })).toBe(true)
    }
    expect(await journal.recentLifecycle({ id: staged.manifest.id, source: staged.identitySource })).toMatchObject([{
      client: 'codex',
      committedAt: expect.any(String),
      decisions: expect.arrayContaining(capabilities.map(capability => ({
        capability,
        decision: capability === once ? 'allow-once' : 'allow-persistent',
      }))),
    }])
    if (webQuiesced) {
      const browserSessionId = randomBytes(32).toString('hex')
      const handle = (await f.sessions.open(f.gateway, browserSessionId))!
      const invocation = { gateway: f.gateway, browserSessionId, handle }
      const prepared = await f.sessions.call(invocation, 'manager-bootstrap', { action: 'prepare' }) as any
      expect(prepared.status).toBe('ok')
      expect(prepared.value.privateGraphs).toEqual([])
      const nextSigner = await createStandalonePermissionSigner({
        rendererId: handle.rendererId,
        profileId: f.profileId,
        generation: f.generation,
      }, { crypto: webcrypto as unknown as Crypto })
      try {
        const completed = await f.sessions.call(invocation, 'manager-bootstrap', {
          action: 'complete',
          managerOrigin: 'http://127.0.0.1:43123',
          graphs: [],
          permissionPublicKey: nextSigner.publicKey,
        }) as any
        expect(completed.status).toBe('ok')
        const bundle = await decodeManagerRendererBundle(completed.value.bundle)
        try {
          expect(bundle.toString('utf8')).toContain(staged.manifest.id)
          expect(bundle.toString('utf8')).toMatch(/standaloneUnavailable\s*:\s*(?:true|!0)/u)
        } finally {
          bundle.fill(0)
        }
        const polling = f.sessions.poll(invocation, 3000)
        const admitting = f.sessions.admit(invocation)
        const command = (await polling as any).value.command
        await f.sessions.acknowledge(invocation, {
          id: command.id,
          sequence: command.sequence,
          ok: true,
          value: { active: command.payload.active, registryEpoch: command.payload.registryEpoch },
        })
        expect(await admitting).toMatchObject({ status: 'ok', value: { admitted: true } })
      } finally {
        nextSigner.close()
      }
    }
  } finally {
    broker?.dispose()
    webBroker?.dispose()
    consumers.close()
    native.close()
    signer.close()
    proof.close()
    await f.close()
  }
}, 60_000)
