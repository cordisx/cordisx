import { randomBytes, webcrypto } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import { loadConfig } from '../packages/cli/src/launcher/config.js'
import { persistPermissionPolicies } from '../packages/cli/src/launcher/permission-rpc.js'
import { decodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { withDeclaredRuntimeAskPolicies } from '../packages/cli/src/cli/permission-decision-history.js'
import { createServiceRendererModels } from '../packages/cli/src/cli/service-renderer-models.js'
import { createServiceRendererPermissionOnce } from '../packages/cli/src/cli/service-renderer-permission-once.js'
import type { ManagerRendererChannel } from '../packages/cli/src/cli/manager-renderer-sessions.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { CordisXOwnerDocumentBroker } from '../packages/cli/src/renderer/owner-documents.js'
import { BrowserPermissionOnceBinding } from '../packages/cli/src/renderer/permission-once-binding.js'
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
import { configuredManagerPlugin } from './fixtures/configured-manager-plugin.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'

it.each(['allow-persistent', 'deny-persistent', 'ask'] as const)(
  'uses the owner %s policy for a configured plugin model read during startup',
  async policy => {
    let f!: Awaited<ReturnType<typeof fixture>>
    let models!: ManagerRendererChannel
    let onceChannel!: ManagerRendererChannel
    const proof = new ManagerPermissionProofAuthority({
      profileId: 'default',
      generation: 'fixture-owner',
      isCurrent: context => f.participants.peer(context.rendererId) !== undefined,
    })
    f = await fixture({
      protectProfileInputs: true,
      browserManagement: true,
      coordinateLifecycle: true,
      configuredPluginPermissionPolicy: true,
      permissionProof: proof,
      extraChannels: () => [
        ['fixture-models', { prepare: (payload, context) => models.prepare(payload, context) }],
        ['fixture-once', { prepare: (payload, context) => onceChannel.prepare(payload, context) }],
        ['fixture-documents', {
          prepare: (payload, context) => f.bootstrap.documentChannel()!.prepare(payload, context),
        }],
      ],
    })
    const signer = await createStandalonePermissionSigner({
      rendererId: f.handle.rendererId,
      profileId: f.profileId,
      generation: f.generation,
    }, { crypto: webcrypto as unknown as Crypto })
    try {
      const plugin = await configuredManagerPlugin(f.root, 'configured-model', { modelRead: true })
      await updateHomeConfigAtomic(
        config => ({ ...config, plugins: [{ id: 'configured-model', entry: plugin.archive }] }),
        f.configPath,
      )
      const loaded = (await loadConfig(f.configPath, { profileId: f.profileId, projectRoot: f.homeDir })).plugins[0]!
      const declared = withDeclaredRuntimeAskPolicies(
        [],
        f.profileId,
        { id: loaded.id, source: loaded.source! },
        loaded.manifest,
      ).find(record => record.key.capability === 'models.read')!
      if (policy !== 'ask') await persistPermissionPolicies({ configPath: f.configPath }, [{ ...declared, policy }])
      const prepared = await f.call({ action: 'prepare' }) as any
      expect(prepared.status).toBe('ok')
      const graph = prepared.value.privateGraphs[0]
      expect(graph.pluginId).toBe('configured-model')
      const baseUrl = `http://127.0.0.1:43123/api/renderer/graphs/${randomBytes(32).toString('hex')}/`
      const completed = await f.call({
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
      expect(completed.status).toBe('ok')
      const bytes = await decodeManagerRendererBundle(completed.value.bundle)
      const bindings = /ownerDocumentBindings\s*:\s*(\[[^\]]*\])/u.exec(bytes.toString('utf8'))?.[1]
      const field = (name: string) =>
        new RegExp(`(?:"${name}"|${name})\\s*:\\s*"([^"]+)"`, 'u')
          .exec(bindings ?? '')?.[1]
      const token = field('token')
      bytes.fill(0)
      expect(token).toMatch(/^[a-f0-9]{64}$/u)
      models = createServiceRendererModels({
        homeDir: f.homeDir,
        profileId: f.profileId,
        bootstrap: f.bootstrap,
        documents: f.bootstrap.documentAuthority()!,
        catalog: async () => [{
          providerId: 'codex',
          pluginId: 'fixture',
          models: [{ id: 'model-a', label: 'A', aliases: [] }],
        }],
      })
      const result = await f.sessions.call(
        f.invocation,
        'fixture-models',
        JSON.stringify({
          version: 1,
          requestId: 'configured-startup',
          token,
          authorizationRequestId: 'auth-1',
        }),
      ) as any
      expect(result).toMatchObject({ status: 'ok', value: { ok: true, value: { ok: policy === 'allow-persistent' } } })
      if (policy === 'ask') {
        const binding = {
          source: field('source')!,
          pluginId: field('pluginId')!,
          moduleGeneration: field('moduleGeneration')!,
          token: token!,
        }
        const identity = { id: binding.pluginId, source: binding.source }
        const journal = new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
        onceChannel = createServiceRendererPermissionOnce({
          homeDir: f.homeDir,
          profileId: f.profileId,
          bootstrap: f.bootstrap,
          proof,
          journal,
        })
        const forward = (channel: string, receive: (payload: string) => void) => (payload: string) => {
          const requestId = (JSON.parse(payload) as { requestId: string }).requestId
          void f.sessions.call(f.invocation, channel, payload).then(reply => {
            receive(JSON.stringify(reply.status === 'ok' ? reply.value : { requestId, ok: false }))
          })
        }
        globalThis.__cordisxPlatformModelsRequestV1 = forward(
          'fixture-models',
          value => globalThis.__cordisxPlatformModelsReceiveV1?.(value),
        )
        globalThis.__cordisxPermissionOnceRequestV1 = forward(
          'fixture-once',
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
          new MemoryPermissionPolicyStore([], []),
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
            normalizePluginManifest(loaded.manifest!, identity.id),
            { pluginId: identity.id, moduleGeneration: binding.moduleGeneration },
            undefined,
            loaded.distributionArtifact,
          )
          await fiber
          const ctx = root.extend({ [CORDISX_PLUGIN_ID]: identity.id, [CORDISX_PLUGIN_SOURCE]: identity.source })
          expect(await ctx.platform.models.list({ providerIds: ['codex'] })).toMatchObject({
            ok: true,
            value: { models: [{ ref: { providerId: 'codex', modelId: 'model-a' } }] },
          })
          expect(await documents.listModels(identity, binding.moduleGeneration, authorizationRequestId, {}))
            .toMatchObject({ ok: false })
          expect(await journal.recent([declared])).toMatchObject([{
            entry: { client: 'web' },
            committedAt: expect.any(String),
          }])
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
      // A model-only principal does not acquire document access.
      const documents = await f.sessions.call(
        f.invocation,
        'fixture-documents',
        JSON.stringify({
          version: 1,
          requestId: 'document-probe',
          token,
          operation: 'load',
          documentId: 'settings',
        }),
      ) as any
      expect(documents.value.value.status).toBe('unavailable')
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
      const admittedRead = await f.sessions.call(
        f.invocation,
        'fixture-models',
        JSON.stringify({ version: 1, requestId: 'configured-admitted', token, authorizationRequestId: 'auth-2' }),
      ) as any
      expect(admittedRead).toMatchObject({
        status: 'ok',
        value: { ok: true, value: { ok: policy === 'allow-persistent' } },
      })
      const admittedDocuments = await f.sessions.call(
        f.invocation,
        'fixture-documents',
        JSON.stringify({
          version: 1,
          requestId: 'admitted-document-probe',
          token,
          operation: 'load',
          documentId: 'settings',
        }),
      ) as any
      expect(admittedDocuments.value.value.status).toBe('unavailable')
    } finally {
      signer.close()
      proof.close()
      await f.close()
    }
  },
  60_000,
)

it('does not load a configured model graph when the owner policy bridge is unavailable', async () => {
  const f = await fixture({ protectProfileInputs: true, browserManagement: true, coordinateLifecycle: true })
  try {
    const plugin = await configuredManagerPlugin(f.root, 'configured-model', { modelRead: true })
    await updateHomeConfigAtomic(
      config => ({ ...config, plugins: [{ id: 'configured-model', entry: plugin.archive }] }),
      f.configPath,
    )
    const prepared = await f.call({ action: 'prepare' }) as any
    expect(prepared.status).toBe('ok')
    expect(prepared.value.privateGraphs).toHaveLength(0)
  } finally {
    await f.close()
  }
}, 60_000)
