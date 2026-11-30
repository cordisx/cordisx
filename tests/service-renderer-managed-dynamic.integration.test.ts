import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { allowedDecisionV4 } from '../packages/cli/src/launcher/plugin-lifecycle-model.js'
import { removeStagedPluginPackage } from '../packages/cli/src/launcher/plugin-package.js'
import { RendererAttachmentRejected } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import { isServiceRendererManagedManifest } from '../packages/cli/src/cli/service-renderer-managed-manifest.js'
import type { ServiceRendererPrivateGraph } from '../packages/cli/src/cli/service-renderer-projection.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'
import { stageServiceModePlugin } from './fixtures/service-mode-plugin.js'
import { request } from './suites/plugin-lifecycle.fixtures.js'

const secret = () => randomBytes(32).toString('hex')
const origin = 'http://127.0.0.1:43123'
function graph(value: ServiceRendererPrivateGraph) {
  const baseUrl = `${origin}/api/renderer/graphs/${secret()}/`
  return {
    leaseId: secret(),
    pluginId: value.pluginId,
    moduleGeneration: value.moduleGeneration,
    baseUrl,
    entryUrl: baseUrl + value.entryUrl.slice(value.baseUrl.length),
    initialStyleUrls: value.initialStyleUrls.map(url => baseUrl + url.slice(value.baseUrl.length)),
  }
}

it.each(['commit', 'rollback'] as const)(
  'keeps an attached Web renderer consistent when enabling a service plugin ends in %s',
  async outcome => {
    const projectionErrors: string[] = []
    const f = await fixture({
      managedBackend: true,
      protectProfileInputs: true,
      browserManagement: true,
      coordinateLifecycle: true,
      dynamicManagedServiceUI: true,
      onProjectionError: error => projectionErrors.push(String((error as Error)?.stack ?? error)),
    })
    let pump: Promise<void> | undefined
    let candidateRead = false
    let stageAlias = ''
    let candidateBinding: unknown
    let candidateSubscription = ''
    let candidateClosed: Promise<unknown> | undefined
    let candidateGeneration = ''
    let offlineHome: string | undefined
    const methods: string[] = []
    const acknowledgements: unknown[] = []
    const peerErrors: string[] = []
    let failPublication = false
    let pumpError = ''
    try {
      const prepared = await f.call({ action: 'prepare' }) as any
      expect(prepared.status).toBe('ok')
      expect(
        await f.call({
          action: 'complete',
          managerOrigin: origin,
          graphs: prepared.value.privateGraphs.map(graph),
        }),
      ).toMatchObject({ status: 'ok' })
      let current: any = f.lifecycle.snapshot().active
      let epoch = f.lifecycle.snapshot().registryEpoch
      let staged: any
      const peer = f.participants.peer(f.handle.rendererId)!
      const peerRequest = peer.request.bind(peer)
      vi.spyOn(peer, 'request').mockImplementation(async (method, payload) => {
        try {
          const result = await peerRequest(method, payload)
          if (method === 'publish' && failPublication) {
            failPublication = false
            throw new RendererAttachmentRejected()
          }
          return result
        } catch (error) {
          peerErrors.push(`${method}: ${String((error as Error)?.stack ?? error)}`)
          throw error
        }
      })
      pump = (async () => {
        while (true) {
          const response = await f.sessions.poll(f.invocation, 2_000) as any
          if (response.status !== 'ok') return
          const command = response.value.command
          if (!command) continue
          methods.push(command.method)
          const payload = command.payload
          let value: unknown
          if (command.method === 'synchronize') {
            current = payload.active
            epoch = payload.registryEpoch
            value = { active: current, registryEpoch: epoch }
          } else if (command.method === 'prepare') value = payload
          else if (command.method === 'stage') {
            staged = payload
            const capability = payload.managedServiceUICapabilities[0]
            if (capability) {
              stageAlias = capability.token
              candidateGeneration = capability.pluginGeneration
              expect(stageAlias).not.toBe(f.managed.capabilities()[0]?.token)
              const read = JSON.stringify({
                version: 1,
                token: stageAlias,
                requestId: 'candidate-get',
                operation: 'get',
                serviceId: 'gateway',
                scope: {
                  profileId: f.profileId,
                  runtimeGeneration: f.generation,
                  pluginGeneration: capability.pluginGeneration,
                },
              })
              const got = await f.sessions.call(f.invocation, 'managed-service-ui', read) as any
              expect(got).toMatchObject({ status: 'ok', value: { ok: true, value: { status: 'available' } } })
              candidateBinding = got.value.value.service.binding
              const subscribe = JSON.stringify({
                ...JSON.parse(read),
                requestId: 'candidate-subscribe',
                operation: 'subscribe',
                binding: candidateBinding,
                afterSequence: 0,
              })
              const subscribed = await f.sessions.call(f.invocation, 'managed-service-ui', subscribe) as any
              expect(subscribed).toMatchObject({ status: 'ok', value: { ok: true, value: { status: 'subscribed' } } })
              candidateSubscription = subscribed.value.value.subscription.subscriptionId
              candidateClosed = f.sessions.call(
                f.invocation,
                'managed-service-ui',
                JSON.stringify({
                  ...JSON.parse(read),
                  requestId: 'candidate-closed',
                  operation: 'closed',
                  binding: candidateBinding,
                  subscriptionId: candidateSubscription,
                }),
              )
              candidateRead = true
            }
            value = {
              transactionId: payload.transactionId,
              transactionEpoch: payload.transactionEpoch,
              expectedRegistryEpoch: payload.expectedRegistryEpoch,
              afterRegistryEpoch: payload.afterRegistryEpoch,
              observation: payload.candidate,
              affectedPluginIds: payload.affectedPluginIds,
            }
          } else if (command.method === 'publish') {
            current = staged.candidate
            epoch = staged.afterRegistryEpoch
            value = {
              transactionId: staged.transactionId,
              transactionEpoch: staged.transactionEpoch,
              registryEpoch: epoch,
              active: current,
              retiring: staged.previous,
              notificationErrors: [],
            }
          } else if (command.method === 'complete') {
            value = {
              transactionId: staged.transactionId,
              transactionEpoch: staged.transactionEpoch,
              registryEpoch: epoch,
              active: current,
              disposedAfter: staged.previous,
            }
          } else if (command.method === 'finalize') {
            const { transactionId: _discard, ...candidate } = staged.candidate
            void _discard
            current = { ...candidate, recordKind: 'active', lastGoodRevision: candidate.revision }
            value = { transactionId: payload.transactionId }
          } else if (command.method === 'rollback') {
            current = staged.previous
            epoch = staged.afterRegistryEpoch + 1
            value = payload.expected
          } else throw new Error(`unexpected lifecycle command ${command.method}`)
          acknowledgements.push(
            await f.sessions.acknowledge(
              f.invocation,
              { id: command.id, sequence: command.sequence, ok: true, value },
            ),
          )
        }
      })().catch(error => {
        pumpError = String(error?.stack ?? error)
      })
      expect(await f.sessions.admit(f.invocation)).toEqual({ status: 'ok', value: { admitted: true } })
      const revision = f.lifecycle.snapshot().active.revision
      const disablePlan = await f.coordinator.handle({
        ...request({ kind: 'disable', pluginId: 'fixture-service', impactToken: 'probe' }, revision, f.generation),
        profileId: f.profileId,
      })
      expect(disablePlan.outcome).toBe('planned')
      const disabled = await f.coordinator.handle({
        ...request(
          { kind: 'disable', pluginId: 'fixture-service', impactToken: disablePlan.impactToken! },
          revision,
          f.generation,
        ),
        profileId: f.profileId,
      })
      expect(disabled, JSON.stringify({ disabled, methods, acknowledgements, pumpError, projectionErrors, peerErrors }))
        .toMatchObject({ outcome: 'applied' })
      expect(await f.call({ action: 'status' })).toMatchObject({ value: { current: true } })
      const review = {
        requestId: 'enable-fixture',
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        expectedRevision: disabled.revision,
        target: { kind: 'enable' as const, pluginId: 'fixture-service' },
      }
      const plan = (await f.coordinator.permissionReviewPlanV4(review))!
      failPublication = outcome === 'rollback'
      const enabled = await f.coordinator.applyPermissionReviewV4({ ...review, decision: allowedDecisionV4(plan) })
        .catch(error => error)
      expect(enabled, JSON.stringify({ enabled, methods, acknowledgements, pumpError, projectionErrors, peerErrors }))
        .toMatchObject({ outcome: outcome === 'commit' ? 'applied' : 'rolled-back' })
      expect(candidateRead).toBe(true)
      expect(stageAlias).not.toBe(f.managed.capabilities()[0]?.token)
      expect(await f.call({ action: 'status' })).toMatchObject({ value: { current: true } })
      if (outcome === 'rollback') {
        expect(await candidateClosed).toMatchObject({ status: 'unavailable' })
        expect(f.lifecycle.snapshot().active.plugins.find(item => item.id === 'fixture-service')?.enabled).toBe(false)
        return
      }
      expect(
        await f.sessions.call(
          f.invocation,
          'managed-service-ui',
          JSON.stringify({
            version: 1,
            token: stageAlias,
            requestId: 'candidate-unsubscribe',
            operation: 'unsubscribe',
            serviceId: 'gateway',
            scope: { profileId: f.profileId, runtimeGeneration: f.generation, pluginGeneration: candidateGeneration },
            binding: candidateBinding,
            subscriptionId: candidateSubscription,
          }),
        ),
      ).toMatchObject({ status: 'ok', value: { ok: true } })
      expect(await candidateClosed).toMatchObject({ status: 'ok', value: { ok: true } })
      offlineHome = path.join(f.root, 'offline-package-home')
      await mkdir(offlineHome)
      await stageServiceModePlugin(
        f.root,
        offlineHome,
        f.profileId,
        true,
        'https://example.test/new-service',
        'export function apply() {}',
        { pluginId: 'fixture-extra', requiredModels: true, optionalAgent: true },
      )
      const runtimeManifest = JSON.parse(await readFile(path.join(f.root, 'fixture-extra', 'runtime.json'), 'utf8'))
      expect(isServiceRendererManagedManifest(runtimeManifest, 'fixture-extra')).toBe(true)
      expect(isServiceRendererManagedManifest({
        ...runtimeManifest,
        capabilities: runtimeManifest.capabilities.map((value: any) =>
          value.name === 'approvals.request' ? { ...value, required: true } : value
        ),
      }, 'fixture-extra')).toBe(false)
      const installRevision = f.lifecycle.snapshot().active.revision
      const inspected = await f.coordinator.handle({
        ...request(
          { kind: 'inspect-local', sourceDirectory: path.join(f.root, 'fixture-extra') },
          installRevision,
          f.generation,
        ),
        profileId: f.profileId,
      })
      expect(inspected.outcome).toBe('planned')
      const installReview = {
        requestId: 'install-fixture-extra',
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        expectedRevision: installRevision,
        target: { kind: 'candidate' as const, candidateId: inspected.candidateId! },
      }
      const installPlan = (await f.coordinator.permissionReviewPlanV4(installReview))!
      expect(installPlan.declarations).toEqual(expect.arrayContaining([
        expect.objectContaining({ capability: 'models.read', required: true, decisionRequired: true }),
      ]))
      expect(installPlan.declarations.some(item => item.capability === 'approvals.request')).toBe(false)
      const installed = await f.coordinator.applyPermissionReviewV4({
        ...installReview,
        decision: {
          ...allowedDecisionV4(installPlan),
          decisions: allowedDecisionV4(installPlan).decisions.map(choice => ({ ...choice, decision: 'allow-once' })),
        },
      }).catch(error => error)
      expect(
        installed,
        JSON.stringify({ installed, methods, acknowledgements, pumpError, projectionErrors, peerErrors }),
      )
        .toMatchObject({ outcome: 'applied' })
      expect(f.lifecycle.snapshot().active.plugins.find(item => item.id === 'fixture-extra')?.enabled).toBe(true)
      expect(await f.call({ action: 'status' })).toMatchObject({ value: { current: true } })
      expect(
        await f.sessions.call(
          f.invocation,
          'managed-service-ui',
          JSON.stringify({
            version: 1,
            token: stageAlias,
            requestId: 'installed-unsubscribe',
            operation: 'unsubscribe',
            serviceId: 'gateway',
            scope: { profileId: f.profileId, runtimeGeneration: f.generation, pluginGeneration: candidateGeneration },
            binding: candidateBinding,
            subscriptionId: candidateSubscription,
          }),
        ),
      ).toMatchObject({ status: 'ok', value: { ok: true } })
      expect(await candidateClosed).toMatchObject({ status: 'ok', value: { ok: true } })
    } finally {
      if (offlineHome) {
        const digests = await readdir(path.join(offlineHome, 'packages', 'sha256')).catch(() => [])
        await Promise.all(
          digests.map(async digest => await removeStagedPluginPackage(offlineHome!, `sha256:${digest}`)),
        )
      }
      await f.close()
      await pump
    }
  },
  30_000,
)
