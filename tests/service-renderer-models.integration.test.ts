import { randomBytes, webcrypto } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { decodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { createServiceRendererModels } from '../packages/cli/src/cli/service-renderer-models.js'
import { createServiceRendererPermissionOnce } from '../packages/cli/src/cli/service-renderer-permission-once.js'
import { createServiceRendererPermissionChannel } from '../packages/cli/src/cli/service-renderer-permission-channel.js'
import { ServiceOwnerPermissionConsumers } from '../packages/cli/src/cli/service-owner-permission-consumers.js'
import { loadHomeConfig } from '../packages/cli/src/config/home-config.js'
import type { ManagerRendererChannel } from '../packages/cli/src/cli/manager-renderer-sessions.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { loadStagedPluginPackage } from '../packages/cli/src/launcher/plugin-package.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { CordisXOwnerDocumentBroker } from '../packages/cli/src/renderer/owner-documents.js'
import { BrowserPermissionOnceBinding } from '../packages/cli/src/renderer/permission-once-binding.js'
import { BindingPermissionPolicyStore } from '../packages/cli/src/renderer/permission-binding.js'
import { BrowserPlatformModelsBridge } from '../packages/cli/src/renderer/platform-models-binding.js'
import {
  CordisXPlatformService,
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
  UnavailablePlatformAdapter,
} from '../packages/cli/src/renderer/platform.js'
import { CORDISX_PLUGIN_ID, CORDISX_PLUGIN_SOURCE } from '../packages/cli/src/renderer/service.js'
import { standalonePermissionPrompt } from '../packages/cli/src/renderer/standalone-runtime-prompt.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../packages/cli/src/standalone-permission-contract.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'
import { withDeclaredRuntimeAskPolicies } from '../packages/cli/src/cli/permission-decision-history.js'
import { isPermissionPolicyRecordV2 } from '../packages/cli/src/permission-persistence.js'

it.each(['allow-persistent', 'deny-persistent', 'ask'] as const)(
  'checks %s against the owner before startup model access',
  async policy => {
    let f!: Awaited<ReturnType<typeof fixture>>
    let channel!: ManagerRendererChannel
    const proof = new ManagerPermissionProofAuthority({
      profileId: 'default',
      generation: 'fixture-owner',
      isCurrent: context => f.participants.peer(context.rendererId) !== undefined,
    })
    f = await fixture({
      optionalModelsPlugin: true,
      ...(policy === 'ask' ? {} : { initialModelPolicy: policy }),
      installedPermissionPolicy: true,
      browserManagement: true,
      coordinateLifecycle: true,
      protectProfileInputs: true,
      permissionProof: proof,
      writeDispatch: async (context, payload) => await channel.prepare(payload, context).dispatch(),
    })
    const signer = await createStandalonePermissionSigner({
      rendererId: f.handle.rendererId,
      profileId: f.profileId,
      generation: f.generation,
    }, { crypto: webcrypto as unknown as Crypto })
    let catalogReads = 0
    try {
      const prepared = await f.sessions.call(f.invocation, 'manager-bootstrap', { action: 'prepare' }) as any
      const graph = prepared.value.privateGraphs[0]
      const baseUrl = `http://127.0.0.1:43123/api/renderer/graphs/${randomBytes(32).toString('hex')}/`
      const result = await f.sessions.call(f.invocation, 'manager-bootstrap', {
        action: 'complete',
        managerOrigin: 'http://127.0.0.1:43123',
        permissionPublicKey: signer.publicKey,
        graphs: [{
          leaseId: randomBytes(32).toString('hex'),
          pluginId: graph.pluginId,
          moduleGeneration: graph.moduleGeneration,
          baseUrl,
          entryUrl: baseUrl + graph.entryUrl.slice(graph.baseUrl.length),
          initialStyleUrls: graph.initialStyleUrls.map((url: string) => baseUrl + url.slice(graph.baseUrl.length)),
        }],
      }) as any
      expect(result.status).toBe('ok')
      const bytes = await decodeManagerRendererBundle(result.value.bundle)
      const bindings = /ownerDocumentBindings\s*:\s*(\[[^\]]*\])/u.exec(bytes.toString('utf8'))?.[1]
      const field = (name: string) =>
        new RegExp(`(?:"${name}"|${name})\\s*:\\s*"([^"]+)"`, 'u')
          .exec(bindings ?? '')?.[1]
      const token = field('token')
      bytes.fill(0)
      expect(token).toMatch(/^[a-f0-9]{64}$/u)
      channel = createServiceRendererModels({
        homeDir: f.homeDir,
        profileId: f.profileId,
        documents: f.bootstrap.documentAuthority()!,
        bootstrap: f.bootstrap,
        catalog: async () => {
          catalogReads++
          return [{ providerId: 'codex', pluginId: 'fixture', models: [{ id: 'model-a', label: 'A', aliases: [] }] }]
        },
      })
      const request = JSON.stringify({ version: 1, requestId: 'startup', token, authorizationRequestId: 'auth-1' })
      const response = await f.sessions.call(f.invocation, 'fixture-write', request) as any
      expect(response).toMatchObject({
        status: 'ok',
        value: { ok: true, value: { ok: policy === 'allow-persistent' } },
      })
      expect(catalogReads).toBe(policy === 'allow-persistent' ? 1 : 0)
      if (policy !== 'deny-persistent') {
        const binding = {
          source: field('source')!,
          pluginId: field('pluginId')!,
          moduleGeneration: field('moduleGeneration')!,
          token: token!,
        }
        const identity = { id: binding.pluginId, source: binding.source }
        const item = f.lifecycle.snapshot().active.plugins.find(plugin => plugin.id === identity.id)!
        const staged = await loadStagedPluginPackage(f.homeDir, item.digest)
        const declared = withDeclaredRuntimeAskPolicies(
          [],
          f.profileId,
          { id: identity.id, source: staged.identitySource },
          staged.manifest.runtimeManifest,
        ).find(isPermissionPolicyRecordV2)!
        const projected = {
          ...declared,
          key: { ...declared.key, identity: { pluginId: identity.id, source: identity.source } },
          policy: 'allow-persistent' as const,
        }
        const modelChannel = channel
        const journal = new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
        const onceChannel = createServiceRendererPermissionOnce({
          homeDir: f.homeDir,
          profileId: f.profileId,
          bootstrap: f.bootstrap,
          proof,
          journal,
        })
        const forward = (target: ManagerRendererChannel, receive: (payload: string) => void) => (payload: string) => {
          channel = target
          const requestId = (JSON.parse(payload) as { requestId: string }).requestId
          void f.sessions.call(f.invocation, 'fixture-write', payload).then(reply => {
            receive(JSON.stringify(
              reply.status === 'ok' ? reply.value : { requestId, ok: false },
            ))
          })
        }
        globalThis.__cordisxPlatformModelsRequestV1 = forward(
          modelChannel,
          value => globalThis.__cordisxPlatformModelsReceiveV1?.(value),
        )
        globalThis.__cordisxPermissionOnceRequestV1 = forward(
          onceChannel,
          value => globalThis.__cordisxPermissionOnceReceiveV1?.(value),
        )
        const once = BrowserPermissionOnceBinding.connect(STANDALONE_PERMISSION_BINDING_MARKER)!
        const bridge = BrowserPlatformModelsBridge.connect()!
        const documents = new CordisXOwnerDocumentBroker(undefined, [binding], bridge)
        const prompt = standalonePermissionPrompt({
          request: async plan => {
            const view = new PermissionAuthorizationViewModel(plan)
            view.select('models.read', 'allow-once')
            const choice = view.confirm()
            return choice.status === 'confirmed' && choice.decision.schemaVersion === 2 ? choice.decision : undefined
          },
        }, { isReviewing: () => false, dispose() {}, cancelV3() {}, isDomLeaseVisible: () => true } as never)
        prompt.bindRuntimeDecision(async (plan, decision, artifact) =>
          await once.authorizeWebRuntime(signer, artifact, plan, decision)
        )
        const broker = new PermissionBroker(
          new MemoryPermissionPolicyStore([], policy === 'allow-persistent' ? [projected] : []),
          { request: async () => 'deny' },
          () => new Date(),
          30_000,
          f.profileId,
          f.generation,
          undefined,
          undefined,
          prompt,
        )
        const root = new Context()
        let authorizationRequestId = ''
        const fiber = root.plugin(CordisXPlatformService, {
          adapter: new UnavailablePlatformAdapter(),
          broker,
          listOwnerModels: async (owner, generation, requestId, input) => {
            authorizationRequestId = requestId
            return await documents.listModels(owner, generation, requestId, input)
          },
        })
        try {
          broker.register(
            identity,
            normalizePluginManifest(staged.manifest.runtimeManifest, identity.id),
            { pluginId: identity.id, moduleGeneration: binding.moduleGeneration },
            undefined,
            { version: staged.manifest.version, integrity: staged.artifactIntegrity ?? staged.digest },
          )
          await fiber
          const ctx = root.extend({ [CORDISX_PLUGIN_ID]: identity.id, [CORDISX_PLUGIN_SOURCE]: identity.source })
          const call = await ctx.platform.models.list({ providerIds: ['codex'] })
          expect(call).toMatchObject({
            ok: true,
            value: { models: [{ ref: { providerId: 'codex', modelId: 'model-a' } }] },
          })
          if (policy === 'ask') {
            expect(await documents.listModels(identity, binding.moduleGeneration, authorizationRequestId, {}))
              .toMatchObject({ ok: false })
            expect(await journal.recent([declared])).toMatchObject([{
              entry: { client: 'web' },
              committedAt: expect.any(String),
            }])
          }
        } finally {
          await fiber.dispose()
          broker.dispose()
          documents.dispose()
          once.dispose()
          delete globalThis.__cordisxPlatformModelsRequestV1
          delete globalThis.__cordisxPlatformModelsReceiveV1
          delete globalThis.__cordisxPermissionOnceRequestV1
          delete globalThis.__cordisxPermissionOnceReceiveV1
        }
      }
      // A denied read does not fence the session or prevent normal admission.
      const poll = f.sessions.poll(f.invocation, 3000)
      const admitting = f.sessions.admit(f.invocation)
      const command = (await poll as any).value.command
      await f.sessions.acknowledge(f.invocation, {
        id: command.id,
        sequence: command.sequence,
        ok: true,
        value: { active: command.payload.active, registryEpoch: command.payload.registryEpoch },
      })
      expect(await admitting).toMatchObject({ status: 'ok', value: { admitted: true } })
    } finally {
      signer.close()
      proof.close()
      await f.close()
    }
  },
  60_000,
)

it.each(['allow-once', 'allow-persistent'] as const)(
  'routes a verified installed plugin model request with %s to the one service catalog',
  async decision => {
    let f!: Awaited<ReturnType<typeof fixture>>
    let channel!: ManagerRendererChannel
    const proof = new ManagerPermissionProofAuthority({
      profileId: 'default',
      generation: 'fixture-owner',
      isCurrent: context => f.participants.peer(context.rendererId) !== undefined,
    })
    f = await fixture({
      optionalModelsPlugin: true,
      installedPermissionPolicy: true,
      browserManagement: true,
      coordinateLifecycle: true,
      protectProfileInputs: true,
      permissionProof: proof,
      writeDispatch: async (context, payload) => await channel.prepare(payload, context).dispatch(),
    })
    const signer = await createStandalonePermissionSigner({
      rendererId: f.handle.rendererId,
      profileId: f.profileId,
      generation: f.generation,
    }, { crypto: webcrypto as unknown as Crypto })
    let once: BrowserPermissionOnceBinding | undefined
    let broker: PermissionBroker | undefined
    let documents: CordisXOwnerDocumentBroker | undefined
    let fiber: Awaited<ReturnType<Context['plugin']>> | undefined
    let policyStore: BindingPermissionPolicyStore | undefined
    let consumers: ServiceOwnerPermissionConsumers | undefined
    try {
      const prepared = await f.sessions.call(f.invocation, 'manager-bootstrap', { action: 'prepare' }) as any
      expect(prepared.status).toBe('ok')
      const graph = prepared.value.privateGraphs[0]
      const baseUrl = `http://127.0.0.1:43123/api/renderer/graphs/${randomBytes(32).toString('hex')}/`
      const result = await f.sessions.call(f.invocation, 'manager-bootstrap', {
        action: 'complete',
        managerOrigin: 'http://127.0.0.1:43123',
        permissionPublicKey: signer.publicKey,
        graphs: [{
          leaseId: randomBytes(32).toString('hex'),
          pluginId: graph.pluginId,
          moduleGeneration: graph.moduleGeneration,
          baseUrl,
          entryUrl: baseUrl + graph.entryUrl.slice(graph.baseUrl.length),
          initialStyleUrls: graph.initialStyleUrls.map((url: string) => baseUrl + url.slice(graph.baseUrl.length)),
        }],
      }) as any
      expect(result.status).toBe('ok')
      const bytes = await decodeManagerRendererBundle(result.value.bundle)
      const match = /ownerDocumentBindings\s*:\s*(\[[^\]]*\])/u.exec(bytes.toString('utf8'))
      if (!match) throw new Error('fixture owner bindings missing')
      const object = /\{([^{}]*)\}/u.exec(match[1]!)?.[1]
      const field = (name: string) => new RegExp(`(?:"${name}"|${name})\\s*:\\s*"([^"]+)"`, 'u').exec(object ?? '')?.[1]
      const bindings = [{
        source: field('source')!,
        pluginId: field('pluginId')!,
        moduleGeneration: field('moduleGeneration')!,
        token: field('token')!,
      }]
      bytes.fill(0)
      const binding = bindings.find(item => item.pluginId === 'permission-v4')!
      const identity = { id: binding.pluginId, source: binding.source }
      const poll = f.sessions.poll(f.invocation, 3000)
      const admitting = f.sessions.admit(f.invocation)
      const command = (await poll as any).value.command
      expect(
        await f.sessions.acknowledge(f.invocation, {
          id: command.id,
          sequence: command.sequence,
          ok: true,
          value: { active: command.payload.active, registryEpoch: command.payload.registryEpoch },
        }),
      ).toMatchObject({ status: 'ok' })
      expect(await admitting).toMatchObject({ status: 'ok', value: { admitted: true } })
      const journal = new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
      const onceChannel = createServiceRendererPermissionOnce({
        homeDir: f.homeDir,
        profileId: f.profileId,
        bootstrap: f.bootstrap,
        proof,
        journal,
      })
      consumers = new ServiceOwnerPermissionConsumers({
        profileId: f.profileId,
        generation: f.generation,
        participants: f.participants,
        lifecycle: f.lifecycle,
        ownerCurrent: () => true,
        loadPolicies: async () =>
          (await loadHomeConfig(f.configPath)).permissions.filter(item => item.key.profileId === f.profileId),
      })
      const policyChannel = createServiceRendererPermissionChannel({
        profileId: f.profileId,
        configPath: f.configPath,
        bootstrap: f.bootstrap,
        proof,
        participants: f.participants,
        lifecycle: f.lifecycle,
        sessions: () => f.sessions,
        decisionJournal: journal,
        reserveOtherConsumers: async (origin, evidence) => {
          const reservation = consumers!.reserve(origin, {
            identity: evidence.ownerIdentity,
            moduleGeneration: evidence.moduleGeneration,
            kind: evidence.kind,
            artifact: evidence.artifact,
            isCurrent: () => f.bootstrap.permissionAccess.isCurrentEvidence(evidence),
          })
          await reservation.prepare()
          return reservation
        },
      })
      const modelsChannel = createServiceRendererModels({
        homeDir: f.homeDir,
        profileId: f.profileId,
        documents: f.bootstrap.documentAuthority()!,
        bootstrap: f.bootstrap,
        catalog: async () => [
          { providerId: 'codex', pluginId: 'fixture', models: [{ id: 'model-a', label: 'Model A', aliases: [] }] },
          { providerId: 'other', pluginId: 'fixture', models: [{ id: 'model-b', label: 'Model B', aliases: [] }] },
        ],
      })
      const forward = (target: ManagerRendererChannel, receive: (payload: string) => void) => (payload: string) => {
        const requestId = (JSON.parse(payload) as { requestId: string }).requestId
        channel = target
        void f.sessions.call(f.invocation, 'fixture-write', payload).then(response =>
          receive(JSON.stringify(
            response.status === 'ok' ? response.value : { requestId, ok: false },
          ))
        )
      }
      globalThis.__cordisxPermissionOnceRequestV1 = forward(
        onceChannel,
        value => globalThis.__cordisxPermissionOnceReceiveV1?.(value),
      )
      globalThis.__cordisxPlatformModelsRequestV1 = forward(
        modelsChannel,
        value => globalThis.__cordisxPlatformModelsReceiveV1?.(value),
      )
      globalThis.__cordisxPermissionPolicyRequestV1 = forward(
        policyChannel,
        value => globalThis.__cordisxPermissionPolicyReceiveV1?.(value),
      )
      once = BrowserPermissionOnceBinding.connect(STANDALONE_PERMISSION_BINDING_MARKER)
      const modelBridge = BrowserPlatformModelsBridge.connect()
      expect(once).toBeDefined()
      expect(modelBridge).toBeDefined()
      documents = new CordisXOwnerDocumentBroker(undefined, bindings, modelBridge)
      policyStore = BindingPermissionPolicyStore.connect(STANDALONE_PERMISSION_BINDING_MARKER, [], {
        sign: signer.sign,
      })
      const prompt = standalonePermissionPrompt(
        {
          request: async plan => {
            const view = new PermissionAuthorizationViewModel(plan)
            view.select('models.read', decision)
            const choice = view.confirm()
            return choice.status === 'confirmed' && choice.decision.schemaVersion === 2 ? choice.decision : undefined
          },
        },
        { isReviewing: () => false, dispose() {}, cancelV3() {}, isDomLeaseVisible: () => true } as never,
        () => true,
      )
      prompt.bindRuntimeDecision(async (plan, choice, artifact) =>
        decision === 'allow-persistent'
          ? signer.noteRuntimeDecision(plan, choice, artifact) ?? false
          : await once!.authorizeWebRuntime(signer, artifact, plan, choice)
      )
      broker = new PermissionBroker(
        policyStore,
        { request: async () => 'deny' },
        () => new Date(),
        30_000,
        f.profileId,
        f.generation,
        undefined,
        undefined,
        prompt,
      )
      const installed = f.lifecycle.snapshot().active.plugins.find(item => item.id === identity.id)!
      const staged = await loadStagedPluginPackage(f.homeDir, installed.digest)
      broker.register(
        identity,
        normalizePluginManifest(staged.manifest.runtimeManifest, identity.id),
        { pluginId: identity.id, moduleGeneration: binding.moduleGeneration },
        undefined,
        { version: staged.manifest.version, integrity: staged.artifactIntegrity ?? staged.digest },
      )
      const root = new Context()
      let consumed = ''
      fiber = root.plugin(CordisXPlatformService, {
        adapter: new UnavailablePlatformAdapter(),
        broker,
        listOwnerModels: async (owner, generation, requestId, input) => {
          consumed = requestId
          return await documents!.listModels(owner, generation, requestId, input)
        },
      })
      await fiber
      const ctx = root.extend({ [CORDISX_PLUGIN_ID]: identity.id, [CORDISX_PLUGIN_SOURCE]: identity.source })
      const requesting = ctx.platform.models.list({ providerIds: ['codex'] })
      if (decision === 'allow-persistent') {
        const pending = f.sessions.poll(f.invocation, 5_000)
        const update = (await pending as any).value.command
        expect(update.method).toBe('permission-policy')
        expect(await broker.adoptOwnerRuntimePolicies({ ...update.payload, onUnknown: () => {} })).toBe(true)
        expect(
          await f.sessions.acknowledge(f.invocation, {
            id: update.id,
            sequence: update.sequence,
            ok: true,
            value: {
              rendererId: f.handle.rendererId,
              ownerGeneration: f.generation,
              handoffId: update.payload.handoffId,
              requestId: update.payload.requestId,
              moduleGeneration: binding.moduleGeneration,
              adopted: true,
            },
          }),
        ).toMatchObject({ status: 'ok' })
      }
      const models = await requesting
      expect(models).toMatchObject({
        ok: true,
        value: { models: [{ ref: { providerId: 'codex', modelId: 'model-a' } }] },
      })
      expect(consumed).not.toBe('')
      expect(await documents.listModels(identity, binding.moduleGeneration, consumed, { providerIds: ['codex'] }))
        .toMatchObject({ ok: decision === 'allow-persistent' })
      if (decision === 'allow-persistent') {
        const policies = (await loadHomeConfig(f.configPath)).permissions
        expect(await journal.recent(policies)).toMatchObject([{
          entry: { client: 'web', changes: [{ capability: 'models.read', policy: 'allow-persistent' }] },
          committedAt: expect.any(String),
        }])
      }
    } finally {
      await fiber?.dispose()
      broker?.dispose()
      documents?.dispose()
      once?.dispose()
      policyStore?.dispose()
      consumers?.close()
      delete globalThis.__cordisxPermissionOnceRequestV1
      delete globalThis.__cordisxPermissionOnceReceiveV1
      delete globalThis.__cordisxPermissionPolicyRequestV1
      delete globalThis.__cordisxPermissionPolicyReceiveV1
      delete globalThis.__cordisxPlatformModelsRequestV1
      delete globalThis.__cordisxPlatformModelsReceiveV1
      signer.close()
      proof.close()
      await f.close()
    }
  },
  60_000,
)
