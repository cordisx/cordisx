import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { create as createTar } from 'tar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginLifecycleCoordinator } from '../packages/cli/src/launcher/plugin-lifecycle.js'
import { noDeferredPermissionDecision } from '../packages/cli/src/permission-deferral.js'
import { MemoryPermissionPolicyStore, PermissionBroker } from '../packages/cli/src/renderer/platform.js'
import {
  exactCertification,
  FormalRuntime,
  localPackageV5,
  registerCleanup,
  workspace,
} from './suites/plugin-lifecycle.fixtures.js'

registerCleanup()
afterEach(() => vi.useRealTimers())

describe('certified Host policy through plugin lifecycle', () => {
  it.each(['none', 'before', 'during'] as const)(
    'rechecks certification before applying a no-review plan (revocation=%s)',
    async (revoke) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
      const { root, home } = await workspace()
      const source = await localPackageV5(root, true)
      const packagePath = path.join(source, 'cordisx-package.json')
      const manifest = JSON.parse(await readFile(packagePath, 'utf8')) as Record<string, unknown>
      manifest.canonicalSource = 'https://github.com/example/certified-permission-v5'
      await writeFile(packagePath, JSON.stringify(manifest))
      const archive = path.join(root, 'certified.tgz')
      await createTar({ cwd: source, file: archive, gzip: true }, ['.'])
      const integrity = `sha256:${createHash('sha256').update(await readFile(archive)).digest('hex')}` as const
      let certified = true
      const runtime = new FormalRuntime()
      if (revoke === 'during') {
        const stage = runtime.stage.bind(runtime)
        vi.spyOn(runtime, 'stage').mockImplementation(async input => {
          const result = await stage(input)
          certified = false
          return result
        })
      }
      const coordinator = new PluginLifecycleCoordinator({
        homeDir: home,
        profileId: 'work',
        runtimeGeneration: 'runtime-1',
        permissionPolicies: [],
        runtime,
        certifiedPermissionForArtifact: async artifact => certified ? exactCertification(artifact) : undefined,
      })
      const staged = await coordinator.stagePackageSource({
        kind: 'downloaded-tarball',
        location: pathToFileURL(archive).href,
        downloadedFrom: 'https://registry.example/certified.tgz',
        distributionIntegrity: integrity,
      })
      const realBroker = new PermissionBroker(
        new MemoryPermissionPolicyStore(),
        { request: async () => 'deny' },
        () => new Date(),
        100,
        'work',
        'runtime-1',
      )
      const actualCertification = exactCertification({
        source: staged.identitySource,
        pluginId: staged.manifest.id,
        version: staged.manifest.version,
        integrity,
      })
      realBroker.replaceCertifiedPermissionSnapshot({ revision: 1, projections: [actualCertification] })
      const originalStage = runtime.stage.bind(runtime)
      vi.spyOn(runtime, 'stage').mockImplementation(async mutation => {
        const authorization = mutation.authorizationDecision
        if (!authorization || authorization.schemaVersion !== 8) throw new Error('expected owner v8 decision')
        const plugin = { source: staged.identitySource, id: staged.manifest.id }
        realBroker.register(
          plugin,
          staged.manifest.runtimeManifest,
          {
            pluginId: plugin.id,
            moduleGeneration: authorization.binding.moduleGeneration,
          },
          undefined,
          { version: staged.manifest.version, integrity },
        )
        await realBroker.authorizeActivationV7(plugin, authorization, mutation.operation as 'install')
        return await originalStage(mutation)
      })
      const planned = await coordinator.inspectStagedPackage(staged, 'inspect-certified')
      const request = {
        requestId: 'review-certified',
        profileId: 'work',
        runtimeGeneration: 'runtime-1',
        expectedRevision: 0,
        target: { kind: 'candidate' as const, candidateId: planned.candidateId! },
      }
      const plan = await coordinator.permissionReviewPlanV7(request)
      expect(plan?.schemaVersion).toBe(8)
      expect(plan?.declarations.every(item => !item.decisionRequired)).toBe(true)
      const decision = noDeferredPermissionDecision(plan!)
      expect(decision).toMatchObject({ schemaVersion: 8, origin: 'host-no-decision', decisions: [] })
      if (revoke === 'before') certified = false
      if (revoke !== 'none') {
        await expect(coordinator.applyPermissionReviewV7({ ...request, decision })).rejects.toThrow()
        if (revoke === 'before') expect(runtime.lastStaged).toBeUndefined()
        expect((await coordinator.store.loadActive()).revision).toBe(0)
      } else {
        expect((await coordinator.applyPermissionReviewV7({ ...request, decision })).outcome).toBe('applied')
        expect(runtime.lastStaged?.authorizationDecision).toEqual(decision)
      }
      realBroker.dispose()
    },
  )
})
