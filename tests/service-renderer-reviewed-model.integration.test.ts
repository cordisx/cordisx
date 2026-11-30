import { createHash, webcrypto } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { ServiceOwnerPermissionConsumers } from '../packages/cli/src/cli/service-owner-permission-consumers.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { createServiceRendererLifecycleReview } from '../packages/cli/src/cli/service-renderer-lifecycle-review.js'
import { createServiceRendererLifecyclePolicy } from '../packages/cli/src/cli/service-renderer-lifecycle-policy.js'
import { createServiceRendererModels } from '../packages/cli/src/cli/service-renderer-models.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import { loadHomeConfig } from '../packages/cli/src/config/home-config.js'
import { PLUGIN_PACKAGE_SCHEMA_V13 } from '../packages/cli/src/launcher/packages/manifest.js'
import { removeStagedPluginPackage } from '../packages/cli/src/launcher/plugin-package.js'
import type { ManagerRendererChannel } from '../packages/cli/src/cli/manager-renderer-sessions.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { BrowserPlatformModelsBridge } from '../packages/cli/src/renderer/platform-models-binding.js'
import { BrowserPlatformTasksBridge } from '../packages/cli/src/renderer/platform-tasks-binding.js'
import { CordisXOwnerDocumentBroker } from '../packages/cli/src/renderer/owner-documents.js'
import {
  CordisXPlatformService,
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
  UnavailablePlatformAdapter,
} from '../packages/cli/src/renderer/platform.js'
import { CORDISX_PLUGIN_ID, CORDISX_PLUGIN_SOURCE } from '../packages/cli/src/renderer/service.js'
import type { DeferredPermissionDecision } from '../packages/cli/src/permission-deferral.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'
import { stageServiceModePlugin } from './fixtures/service-mode-plugin.js'
import { localPackageV4, localPackageV5 } from './suites/plugin-lifecycle.fixtures.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { UnavailableAgentSessionTransport } from '../packages/cli/src/renderer/codex-desktop-agent-session-transport.js'

async function localModelPackageV13(root: string, requiredAgent = false): Promise<string> {
  const source = await localPackageV4(root)
  const runtimeFile = path.join(source, 'runtime.json')
  const runtime = JSON.parse(await readFile(runtimeFile, 'utf8'))
  const text = JSON.stringify({
    ...runtime,
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
    schemaVersion: 13,
    capabilities: [
      ...runtime.capabilities,
      {
        name: 'sessions.get',
        required: false,
        scope: { sessionIds: { kind: 'host-route-param', routeId: 'session.timeline', param: 'sessionId' } },
      },
      {
        name: 'agents.create',
        required: requiredAgent,
        scope: requiredAgent
          ? {}
          : { sessionIds: { kind: 'host-route-param', routeId: 'session.timeline', param: 'sessionId' } },
      },
      {
        name: 'approvals.answer',
        required: false,
        scope: { sessionIds: { kind: 'host-route-param', routeId: 'session.timeline', param: 'sessionId' } },
      },
      {
        name: 'ui.extension-points.interact',
        required: false,
        scope: { extensionPoints: ['composer.frame.overlay'], events: ['drag'] },
      },
      { name: 'usage.read', required: false, scope: { profile: 'current' } },
    ],
  })
  const packageFile = path.join(source, 'cordisx-package.json')
  const manifest = JSON.parse(await readFile(packageFile, 'utf8'))
  manifest.$schema = PLUGIN_PACKAGE_SCHEMA_V13
  manifest.schemaVersion = 13
  manifest.compatibility.protocolSchemas = [CORDISX_PLUGIN_MANIFEST_SCHEMA_V13]
  manifest.runtimeManifest.schema = CORDISX_PLUGIN_MANIFEST_SCHEMA_V13
  manifest.runtimeManifest.digest = `sha256:${createHash('sha256').update(text).digest('hex')}`
  await writeFile(runtimeFile, text)
  await writeFile(packageFile, JSON.stringify(manifest))
  return source
}

async function localModelAndTaskPackage(
  root: string,
  capability: 'tasks.catalog.read' | 'tasks.create' | 'tasks.control',
): Promise<string> {
  const source = await localPackageV5(root, false, false)
  const runtimeFile = path.join(source, 'runtime.json')
  const runtime = JSON.parse(await readFile(runtimeFile, 'utf8'))
  runtime.capabilities.push({
    name: capability,
    required: true,
    scope: capability === 'tasks.create'
      ? { providers: ['codex'], cwdRoots: [root] }
      : capability === 'tasks.control'
      ? { sessions: [{ providerId: 'codex', remoteSessionId: 'allowed' }] }
      : { providers: ['codex'] },
  })
  const text = JSON.stringify(runtime)
  const packageFile = path.join(source, 'cordisx-package.json')
  const manifest = JSON.parse(await readFile(packageFile, 'utf8'))
  manifest.runtimeManifest.digest = `sha256:${createHash('sha256').update(text).digest('hex')}`
  await writeFile(runtimeFile, text)
  await writeFile(packageFile, JSON.stringify(manifest))
  return source
}

it.each(
  [
    { choice: 'allow-once', failAdoption: false, version: 5 },
    { choice: 'allow-persistent', failAdoption: false, version: 5 },
    { choice: 'allow-persistent', failAdoption: true, version: 5 },
    { choice: 'allow-once', failAdoption: false, version: 4 },
    { choice: 'allow-persistent', failAdoption: false, version: 4 },
    { choice: 'allow-once', failAdoption: false, version: 13 },
    { choice: 'allow-persistent', failAdoption: false, version: 13 },
    { choice: 'allow-once', failAdoption: false, version: 13, requiredAgent: true },
    { choice: 'allow-once', failAdoption: false, version: 15 },
    { choice: 'allow-persistent', failAdoption: false, version: 15 },
    {
      choice: 'allow-persistent',
      taskChoice: 'allow-once',
      taskCapability: 'tasks.create',
      failAdoption: false,
      version: 15,
    },
    {
      choice: 'allow-persistent',
      taskChoice: 'allow-persistent',
      taskCapability: 'tasks.create',
      failAdoption: false,
      version: 15,
    },
    { choice: 'allow-once', taskChoice: 'allow-once', failAdoption: false, version: 5 },
    { choice: 'allow-persistent', taskChoice: 'allow-persistent', failAdoption: false, version: 5 },
    { choice: 'allow-persistent', taskChoice: 'allow-once', failAdoption: false, version: 5 },
    { choice: 'allow-persistent', taskChoice: 'allow-once', taskDuringStage: false, failAdoption: false, version: 5 },
    {
      choice: 'allow-persistent',
      taskChoice: 'allow-once',
      taskCapability: 'tasks.create',
      failAdoption: false,
      version: 5,
    },
    {
      choice: 'allow-persistent',
      taskChoice: 'allow-persistent',
      taskCapability: 'tasks.create',
      failAdoption: false,
      version: 5,
    },
    {
      choice: 'allow-persistent',
      taskChoice: 'allow-once',
      taskCapability: 'tasks.control',
      failAdoption: false,
      version: 5,
    },
  ] as const,
)(
  'reviews model $choice and task $taskChoice $taskCapability grants, adoption failure $failAdoption and manifest v$version',
  async scenario => {
    const { choice, failAdoption, version } = scenario
    const taskChoice = 'taskChoice' in scenario ? scenario.taskChoice : undefined
    const taskCapability = 'taskCapability' in scenario ? scenario.taskCapability : 'tasks.catalog.read'
    const taskDuringStage = !('taskDuringStage' in scenario) || scenario.taskDuringStage
    const optionalTask = version !== 5 && taskChoice === undefined
    let f!: Awaited<ReturnType<typeof fixture>>
    let modelChannel!: ManagerRendererChannel
    let taskChannel!: ManagerRendererChannel
    let action!: (context: any, payload: any) => Promise<unknown>
    let activeBroker: PermissionBroker | undefined
    let disposeRendering: (() => Promise<void>) | undefined
    let runPlatformCreate: (() => Promise<unknown>) | undefined
    let runPlatformControl: (() => Promise<unknown>) | undefined
    let offlineHome: string | undefined
    const proof = new ManagerPermissionProofAuthority({
      profileId: 'default',
      generation: 'fixture-owner',
      isCurrent: context => f.participants.peer(context.rendererId) !== undefined,
    })
    f = await fixture({
      protectProfileInputs: true,
      permissionProof: proof,
      installedPermissionPolicy: true,
      browserManagement: true,
      coordinateLifecycle: true,
      dynamicManagedServiceUI: version === 15,
      writeDispatch: async (context, payload) => await action(context, payload),
      extraChannels: () => [
        ['fixture-models', { prepare: (payload, context) => modelChannel.prepare(payload, context) }],
        ['fixture-tasks', { prepare: (payload, context) => taskChannel.prepare(payload, context) }],
      ],
    })
    const signer = await createStandalonePermissionSigner({
      rendererId: f.handle.rendererId,
      profileId: f.profileId,
      generation: f.generation,
    }, { crypto: webcrypto as unknown as Crypto })
    const journal = new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
    const consumers = new ServiceOwnerPermissionConsumers({
      profileId: f.profileId,
      generation: f.generation,
      participants: f.participants,
      lifecycle: f.lifecycle,
      ownerCurrent: () => true,
      loadPolicies: async () =>
        (await loadHomeConfig(f.configPath)).permissions.filter(
          record => record.key.profileId === f.profileId,
        ),
    })
    try {
      expect((await f.call({ action: 'prepare' }) as any).status).toBe('ok')
      expect(
        (await f.call({
          action: 'complete',
          managerOrigin: 'http://127.0.0.1:43123',
          graphs: [],
          permissionPublicKey: signer.publicKey,
        }) as any).status,
      ).toBe('ok')
      const firstPoll = f.sessions.poll(f.invocation, 3000)
      const admission = f.sessions.admit(f.invocation)
      const synchronize = (await firstPoll as any).value.command
      await f.sessions.acknowledge(f.invocation, {
        id: synchronize.id,
        sequence: synchronize.sequence,
        ok: true,
        value: { active: synchronize.payload.active, registryEpoch: synchronize.payload.registryEpoch },
      })
      expect(await admission).toMatchObject({ status: 'ok', value: { admitted: true } })

      if (version === 15) {
        offlineHome = path.join(f.root, 'review-managed-offline')
        await mkdir(offlineHome)
        await stageServiceModePlugin(
          f.root,
          offlineHome,
          f.profileId,
          true,
          'https://example.test/review-managed',
          'export function apply() {}',
          {
            pluginId: 'review-managed',
            requiredModels: true,
            optionalAgent: true,
            requiredTask: taskChoice !== undefined,
          },
        )
      }
      const staged = await f.coordinator.stagePackageSource({
        kind: 'local-directory',
        location: pathToFileURL(
          await (version === 15
            ? path.join(f.root, 'review-managed')
            : taskChoice
            ? localModelAndTaskPackage(f.root, taskCapability)
            : version === 13
            ? localModelPackageV13(f.root, 'requiredAgent' in scenario && scenario.requiredAgent)
            : optionalTask
            ? localPackageV4(f.root)
            : localPackageV5(f.root, false, false)),
        ).href,
      })
      const candidate = await f.coordinator.inspectStagedPackage(staged, 'inspect-model')
      const ownerPlan = (await f.coordinator.permissionReviewPlanV7({
        requestId: 'review-model',
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        expectedRevision: 0,
        target: { kind: 'candidate', candidateId: candidate.candidateId! },
      }))!
      if (optionalTask) {
        expect(ownerPlan.declarations.filter(item => item.decisionRequired).map(item => item.capability))
          .toEqual(['models.read'])
      }
      const intent = {
        kind: 'plugin-plan-marketplace' as const,
        pluginId: staged.manifest.id,
        sourceUrl: 'https://example.test/catalog',
        version: staged.manifest.version,
        expectedCanonicalSource: staged.identitySource,
        expectedArtifactIntegrity: staged.digest,
      }
      const management = f.management!
      const reviewer = createServiceRendererLifecycleReview({
        homeDir: f.homeDir,
        profileId: f.profileId,
        generation: f.generation,
        coordinator: f.coordinator,
        journal,
        proof,
        bootstrap: f.bootstrap,
        service: management,
        commitPolicy: createServiceRendererLifecyclePolicy({
          profileId: f.profileId,
          configPath: f.configPath,
          bootstrap: f.bootstrap,
          participants: f.participants,
          lifecycle: f.lifecycle,
          sessions: () => f.sessions,
          reserveOtherConsumers: async (origin, evidence) => {
            const reserved = consumers.reserve(origin, {
              identity: evidence.ownerIdentity,
              moduleGeneration: evidence.moduleGeneration,
              kind: evidence.kind,
              artifact: evidence.artifact,
              isCurrent: () => f.bootstrap.permissionAccess.isCurrentEvidence(evidence),
            })
            await reserved.prepare()
            return reserved
          },
        }),
      })
      action = async (context, payload) => {
        if (payload.kind === 'issue') {
          const snapshot = await management.query()
          return await f.bootstrap.managementEntry(context)!.restricted!.plans.issueReview({
            intent,
            managementRevision: snapshot.revision,
            activationRevision: snapshot.activationRevision,
            ownerPlan,
          })
        }
        return await reviewer(payload.operation, 'apply-model', context)
      }
      const issuedResponse = await f.sessions.call(f.invocation, 'fixture-write', { kind: 'issue' }) as any
      expect(issuedResponse.status).toBe('ok')
      const issued = issuedResponse.value
      expect(issued?.plan).toBeDefined()
      const decision: DeferredPermissionDecision = {
        $schema:
          'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-decision.v7.schema.json',
        schemaVersion: 7,
        origin: 'explicit-user',
        planId: issued.plan.planId,
        operation: issued.plan.operation,
        profileId: issued.plan.profileId,
        identity: issued.plan.identity,
        binding: issued.plan.binding,
        decisions: issued.plan.declarations.filter((value: any) => value.decisionRequired).map((item: any) => ({
          capability: item.capability,
          scope: item.scope,
          securityFingerprint: item.securityFingerprint,
          decision: item.capability === taskCapability ? taskChoice : choice,
        })),
      }
      const signed = await signer.signLifecycle('apply-model', issued.token, issued.plan, decision)
      modelChannel = createServiceRendererModels({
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
      let creations = 0
      let controls = 0
      const session = {
        ref: { providerId: 'codex', remoteSessionId: 'allowed' },
        model: { providerId: 'codex', modelId: 'model-a' },
        cwd: f.root,
      }
      const taskPlatform = {
        listModels: async () => ({
          ok: true,
          value: {
            models: [
              { ref: { providerId: 'codex', modelId: 'model-a' } },
            ],
          },
        }),
        createTask: async (input: any) => {
          creations++
          return {
            ok: true,
            value: {
              ref: { providerId: 'codex', remoteSessionId: `created-${creations}` },
              model: input.model,
              cwd: input.cwd,
            },
          }
        },
        readTask: async () => ({ ok: true, value: { ...session, turns: [] } }),
        controlTask: async () => {
          controls++
          return { ok: true, value: { action: 'archive', session: { ...session, state: 'archived' } } }
        },
        withExactProviderGeneration: async (_provider: string, execute: (adapter: any) => Promise<unknown>) =>
          await execute(taskPlatform),
        listTasks: async () => ({
          ok: true,
          value: {
            contract: 'cordisx.platform-session-page/v1',
            schemaVersion: 1,
            query: { providerIds: ['codex'] },
            snapshotId: 'fixture-page',
            sessions: [
              { ref: { providerId: 'codex', remoteSessionId: 'allowed' }, cwd: '/work' },
              { ref: { providerId: 'other', remoteSessionId: 'hidden' }, cwd: '/work' },
            ],
          },
        }),
      }
      taskChannel = createServiceRendererTasks({
        homeDir: f.homeDir,
        profileId: f.profileId,
        bootstrap: f.bootstrap,
        documents: f.bootstrap.documentAuthority()!,
        platform: taskPlatform as never,
      })
      let done = false
      const applying = f.sessions.call(f.invocation, 'fixture-write', {
        kind: 'apply',
        operation: { kind: 'plugin-review-apply', reviewToken: issued.token, decision, proof: signed },
      }).finally(() => {
        done = true
      })
      let stagedCommand: any
      let stagedToken = ''
      let observedModel = false
      for (let count = 0; count < 20 && !done; count++) {
        const response = await f.sessions.poll(f.invocation, 1000) as any
        const command = response.value?.command
        if (!command) continue
        const payload = command.payload
        let value: unknown
        if (command.method === 'prepare') value = payload
        else if (command.method === 'stage') {
          stagedCommand = payload
          const binding = payload.ownerDocumentBindings.find((entry: any) => entry.pluginId === staged.manifest.id)
          stagedToken = binding.token
          const identity = { id: binding.pluginId, source: binding.source }
          globalThis.__cordisxPlatformModelsRequestV1 = request => {
            const requestId = (JSON.parse(request) as { requestId: string }).requestId
            void f.sessions.call(f.invocation, 'fixture-models', request).then(reply =>
              globalThis.__cordisxPlatformModelsReceiveV1?.(JSON.stringify(
                reply.status === 'ok' ? reply.value : { requestId, ok: false },
              ))
            )
          }
          globalThis.__cordisxPlatformTasksRequestV1 = request => {
            const requestId = (JSON.parse(request) as { requestId: string }).requestId
            void f.sessions.call(f.invocation, 'fixture-tasks', request).then(reply =>
              globalThis.__cordisxPlatformTasksReceiveV1?.(JSON.stringify(
                reply.status === 'ok' ? reply.value : { requestId, ok: false },
              ))
            )
          }
          const bridge = BrowserPlatformModelsBridge.connect()!
          const taskBridge = BrowserPlatformTasksBridge.connect()!
          const documents = new CordisXOwnerDocumentBroker(undefined, [binding], bridge, taskBridge)
          const broker = new PermissionBroker(
            new MemoryPermissionPolicyStore(),
            { request: async () => 'deny' },
            () => new Date(),
            30_000,
            f.profileId,
            f.generation,
          )
          activeBroker = broker
          const root = new Context()
          let authorizationRequestId = ''
          const fiber = root.plugin(CordisXPlatformService, {
            adapter: new UnavailablePlatformAdapter(),
            broker,
            listOwnerModels: async (owner, generation, requestId, input) => {
              authorizationRequestId = requestId
              return await documents.listModels(owner, generation, requestId, input)
            },
            createOwnerTask: async (owner, generation, requestId, input) =>
              await documents.runTask(owner, generation, requestId, 'create', input),
            controlOwnerTask: async (owner, generation, requestId, input) =>
              await documents.runTask(owner, generation, requestId, 'control-task', input),
          })
          disposeRendering = async () => {
            await fiber.dispose()
            documents.dispose()
            delete globalThis.__cordisxPlatformModelsRequestV1
            delete globalThis.__cordisxPlatformModelsReceiveV1
            delete globalThis.__cordisxPlatformTasksRequestV1
            delete globalThis.__cordisxPlatformTasksReceiveV1
          }
          let keepRendering = false
          try {
            broker.register(
              identity,
              normalizePluginManifest(payload.package.manifest.runtimeManifest, identity.id),
              { pluginId: identity.id, moduleGeneration: binding.moduleGeneration },
              undefined,
              { version: staged.manifest.version, integrity: staged.artifactIntegrity ?? staged.digest },
            )
            await broker.authorizeActivationV7(identity, payload.authorizationDecision, 'install')
            if ('requiredAgent' in scenario && scenario.requiredAgent) {
              expect(await new UnavailableAgentSessionTransport().create()).toEqual({
                status: 'unavailable',
                code: 'host-unavailable',
              })
              expect(
                await broker.authorizeAgentRuntime({
                  identity,
                  capability: 'agents.create',
                  sessionId: 'new-session',
                  scopeSource: { kind: 'host-create', reservedSessionId: 'new-session' },
                  connection: { connectionId: 'missing', generation: 1 },
                }),
              ).toEqual({ authorized: false })
            }
            if (version === 15) {
              const connection = { connectionId: 'web-fixture', generation: 1 }
              const scopeSource = {
                kind: 'host-route' as const,
                active: true as const,
                owner: { source: identity.source, pluginId: identity.id },
                routeId: 'room',
                routeInstanceId: 'web-room',
                path: '/room/:sessionId',
                params: { sessionId: 'web-session' },
              }
              broker.replaceAgentRuntimeConnection(connection)
              broker.replaceAgentRuntimeRouteScope(scopeSource)
              expect(
                await broker.authorizeAgentRuntime({
                  identity,
                  capability: 'approvals.request',
                  sessionId: 'web-session',
                  scopeSource,
                  connection,
                }),
              ).toEqual({ authorized: false })
            }
            if (version === 13) {
              expect(await broker.authorizeUsage(identity)).toBe(false)
              const connection = { connectionId: 'fixture', generation: 1 }
              const route = {
                kind: 'host-route' as const,
                active: true as const,
                owner: { source: identity.source, pluginId: identity.id },
                routeId: 'session.timeline',
                routeInstanceId: 'fixture-route',
                path: '/session/:sessionId',
                params: { sessionId: 'fixture-session' },
              }
              broker.replaceAgentRuntimeConnection(connection)
              broker.replaceAgentRuntimeRouteScope(route)
              for (const capability of ['agents.create', 'approvals.answer'] as const) {
                expect(
                  await broker.authorizeAgentRuntime({
                    identity,
                    capability,
                    sessionId: route.params.sessionId,
                    scopeSource: {
                      kind: 'host-route',
                      routeInstanceId: route.routeInstanceId,
                      routeId: route.routeId,
                      path: route.path,
                      params: route.params,
                    },
                    connection,
                  }),
                ).toEqual({ authorized: false })
              }
            }
            await fiber
            const ctx = root.extend({ [CORDISX_PLUGIN_ID]: identity.id, [CORDISX_PLUGIN_SOURCE]: identity.source })
            if (optionalTask) expect(ctx.platform.status().supportedCapabilities).not.toContain('tasks.control')
            expect(await ctx.platform.models.list({ providerIds: ['codex'] })).toMatchObject({
              ok: true,
              value: { models: [{ ref: { providerId: 'codex', modelId: 'model-a' } }] },
            })
            expect(await documents.listModels(identity, binding.moduleGeneration, authorizationRequestId, {}))
              .toMatchObject({ ok: false })
            if (taskChoice && (taskCapability === 'tasks.create' || taskCapability === 'tasks.control')) {
              const request = JSON.stringify({
                version: 1,
                requestId: 'candidate-create',
                token: binding.token,
                authorizationRequestId: 'activation-task',
                operation: taskCapability === 'tasks.create' ? 'create' : 'control-task',
                input: taskCapability === 'tasks.create'
                  ? { cwd: f.root, model: { providerId: 'codex', modelId: 'model-a' } }
                  : { session: session.ref, action: 'archive' },
              })
              expect(await f.sessions.call(f.invocation, 'fixture-tasks', request)).toEqual({ status: 'unavailable' })
              expect(creations).toBe(0)
              expect(controls).toBe(0)
              runPlatformCreate = async () =>
                await ctx.platform.tasks.create({ cwd: f.root, model: { providerId: 'codex', modelId: 'model-a' } })
              runPlatformControl = async () =>
                await ctx.platform.tasks.control({ session: session.ref, action: 'archive' })
              keepRendering = true
            } else if (taskChoice && taskDuringStage) {
              const request = (requestId: string) =>
                JSON.stringify({
                  version: 1,
                  requestId,
                  token: binding.token,
                  authorizationRequestId: 'activation-task',
                  operation: 'list',
                  input: {},
                })
              expect(await f.sessions.call(f.invocation, 'fixture-tasks', request('task-list'))).toMatchObject({
                status: 'ok',
                value: {
                  ok: true,
                  value: { ok: true, value: { sessions: [{ ref: { remoteSessionId: 'allowed' } }] } },
                },
              })
              expect(await f.sessions.call(f.invocation, 'fixture-tasks', request('task-replay'))).toMatchObject({
                status: 'ok',
                value: { ok: true, value: { ok: false } },
              })
            }
          } finally {
            if (!keepRendering) {
              await disposeRendering()
              disposeRendering = undefined
            }
          }
          observedModel = true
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
            transactionId: stagedCommand.transactionId,
            transactionEpoch: stagedCommand.transactionEpoch,
            registryEpoch: stagedCommand.afterRegistryEpoch,
            active: stagedCommand.candidate,
            retiring: stagedCommand.previous,
            notificationErrors: [],
          }
        } else if (command.method === 'complete') {
          value = {
            transactionId: stagedCommand.transactionId,
            transactionEpoch: stagedCommand.transactionEpoch,
            registryEpoch: stagedCommand.afterRegistryEpoch,
            active: stagedCommand.candidate,
            disposedAfter: stagedCommand.previous,
          }
        } else if (command.method === 'finalize') value = { transactionId: payload.transactionId }
        else if (command.method === 'permission-policy') {
          expect(choice).toBe('allow-persistent')
          expect(payload.origin).toBe(false)
          if (!failAdoption) expect(await activeBroker!.adoptOwnerRuntimePolicies(payload)).toBe(true)
          value = {
            rendererId: payload.rendererId,
            ownerGeneration: payload.ownerGeneration,
            handoffId: payload.handoffId,
            requestId: payload.requestId,
            moduleGeneration: payload.moduleGeneration,
            adopted: !failAdoption,
          }
        } else throw new Error(`unexpected lifecycle command: ${command.method}`)
        const acknowledgment = await f.sessions.acknowledge(f.invocation, {
          id: command.id,
          sequence: command.sequence,
          ok: true,
          value,
        })
        expect(acknowledgment).toMatchObject({ status: 'ok' })
      }
      const result = await applying
      if (failAdoption) {
        expect(result).toEqual({ status: 'unknown' })
        const history = await journal.recentLifecycle({ id: staged.manifest.id, source: staged.identitySource })
        expect(history).toMatchObject([{ client: 'web', decisions: [{ decision: choice }] }])
        expect(history[0]?.committedAt).toBeUndefined()
        return
      }
      expect(result).toMatchObject({ status: 'ok', value: { ok: true, value: { status: 'applied' } } })
      expect(observedModel).toBe(true)
      const policies = (await loadHomeConfig(f.configPath)).permissions
      expect(policies.some(record => record.key.capability === 'models.read' && record.policy === 'allow-persistent'))
        .toBe(choice === 'allow-persistent')
      if (taskChoice) {
        expect(
          policies.some(record => record.key.capability === taskCapability && record.policy === 'allow-persistent'),
        ).toBe(taskChoice === 'allow-persistent')
        const activeTask = (requestId: string) =>
          f.sessions.call(
            f.invocation,
            'fixture-tasks',
            JSON.stringify({
              version: 1,
              requestId,
              token: stagedToken,
              authorizationRequestId: 'active-task',
              operation: taskCapability === 'tasks.create' ? 'create' : 'list',
              input: taskCapability === 'tasks.create'
                ? { cwd: f.root, model: { providerId: 'codex', modelId: 'model-a' } }
                : {},
            }),
          )
        if (taskCapability === 'tasks.create') {
          const created = await runPlatformCreate!()
          expect(created, JSON.stringify(created)).toMatchObject({ ok: true, value: { status: 'created' } })
          expect(await runPlatformCreate!()).toMatchObject({ ok: taskChoice === 'allow-persistent' })
          expect(creations).toBe(taskChoice === 'allow-persistent' ? 2 : 1)
        } else if (taskCapability === 'tasks.control') {
          const controlled = await runPlatformControl!()
          expect(controlled, JSON.stringify(controlled)).toMatchObject({ ok: true, value: { action: 'archive' } })
          expect(await runPlatformControl!()).toMatchObject({ ok: false })
          expect(controls).toBe(1)
        } else {
          expect(await activeTask('active-task-1')).toMatchObject({
            status: 'ok',
            value: {
              ok: true,
              value: { ok: taskChoice === 'allow-persistent' || !taskDuringStage },
            },
          })
          expect(await activeTask('active-task-2')).toMatchObject({
            status: 'ok',
            value: { ok: true, value: { ok: taskChoice === 'allow-persistent' } },
          })
        }
      }
      const activeRead = await f.sessions.call(
        f.invocation,
        'fixture-models',
        JSON.stringify({
          version: 1,
          requestId: 'active-model',
          token: stagedToken,
          authorizationRequestId: 'active-authorization',
        }),
      ) as any
      expect(activeRead).toMatchObject({
        status: 'ok',
        value: { ok: true, value: { ok: choice === 'allow-persistent' } },
      })
      expect(await journal.recentLifecycle({ id: staged.manifest.id, source: staged.identitySource })).toMatchObject([{
        client: 'web',
        operation: 'install',
        decisions: [
          { capability: 'models.read', decision: choice },
          ...(taskChoice ? [{ capability: taskCapability, decision: taskChoice }] : []),
        ],
        committedAt: expect.any(String),
      }])
    } finally {
      await disposeRendering?.()
      activeBroker?.dispose()
      consumers.close()
      signer.close()
      proof.close()
      if (offlineHome) {
        const digests = await readdir(path.join(offlineHome, 'packages', 'sha256')).catch(() => [])
        await Promise.all(
          digests.map(async digest => await removeStagedPluginPackage(offlineHome!, `sha256:${digest}`)),
        )
      }
      await f.close()
    }
  },
  60_000,
)
