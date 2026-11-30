import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCordisXCli } from '../packages/cli/src/cli/run-command.js'
import { openProductionPluginManagementComposition } from '../packages/cli/src/cli/production-plugin-management.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import type { DesktopOwnerRendererLifecycle } from '../packages/cli/src/cli/desktop-owner-renderer-lifecycle.js'
import { ServiceRendererParticipants } from '../packages/cli/src/cli/service-renderer-participant.js'
import { PluginLifecycleCoordinator } from '../packages/cli/src/launcher/plugin-lifecycle.js'
import type { PluginLifecycleRuntime } from '../packages/cli/src/launcher/plugin-lifecycle.js'
import { attachmentHomeDigest } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import { PackageLifecycleAuthority } from '../packages/cli/src/launcher/packages/authority.js'
import { removeStagedPluginPackage } from '../packages/cli/src/launcher/plugin-package.js'
import { processStartIdentity } from '../packages/cli/src/cli/supervisor-state.js'
import { decision, localPackage, request } from './suites/plugin-lifecycle.fixtures.js'
import {
  pluginManagementRpcPaths,
  readPluginManagementRpcEndpoint,
  requestPluginManagementRpc,
} from '../packages/cli/src/launcher/management-rpc.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async root => await rm(root, { recursive: true, force: true })))
})

async function fixture(): Promise<{ readonly homeDir: string; readonly configPath: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-production-management-'))
  roots.push(root)
  const homeDir = path.join(root, 'home')
  await runCordisXCli(['setup'], { env: { CORDISX_HOME: homeDir }, stdout: () => undefined })
  return { homeDir, configPath: path.join(homeDir, 'config.json') }
}

function runtime(): PluginLifecycleRuntime {
  return {
    stage: async () => undefined,
    commit: async () => undefined,
    abort: async () => undefined,
    reload: async () => undefined,
  }
}

describe('production plugin management composition', () => {
  it('routes CLI switch submission and status to the service-owned operation journal', async () => {
    const { homeDir, configPath } = await fixture()
    const runtimeGeneration = 'production-operation-generation'
    const coordinator = new PluginLifecycleCoordinator({
      homeDir,
      profileId: 'default',
      runtimeGeneration,
      permissionPolicies: [],
      runtime: runtime(),
      headless: true,
    })
    await coordinator.recover()
    await coordinator.store.bindRuntimeGeneration()
    const sourceDirectory = await localPackage({ root: homeDir, id: 'fixture-plugin' })
    const planned = await coordinator.handle({
      ...request({ kind: 'inspect-local', sourceDirectory }, 0, runtimeGeneration),
      profileId: 'default',
    })
    expect(planned.outcome).toBe('planned')
    const installed = await coordinator.handle({
      ...request(
        {
          kind: 'install',
          candidateId: planned.candidateId!,
          authorizationDecision: decision(planned.authorizationPlan!),
        },
        0,
        runtimeGeneration,
      ),
      profileId: 'default',
    })
    expect(installed.outcome).toBe('applied')
    const digest = (await coordinator.store.loadActive()).plugins[0]!.digest
    const composition = await openProductionPluginManagementComposition({
      mode: 'service',
      configPath,
      homeDir,
      appId: 'codex',
      profileId: 'default',
      runtimeGeneration,
      token: 'renderer-token',
      coordinator,
      processStartedAt: (await processStartIdentity(process.pid))!,
    })
    try {
      const output: string[] = []
      await runCordisXCli(['plugin', 'disable', 'fixture-plugin', '--async', '--yes', '--json'], {
        env: { CORDISX_HOME: homeDir },
        stdout: line => output.push(line),
      })
      const submitted = JSON.parse(output[0]!) as { operationId: string; status: string }
      expect(submitted).toMatchObject({ status: 'accepted', operationId: expect.stringMatching(/^plugin-operation-/u) })
      await vi.waitFor(async () =>
        expect(await composition.handler.service.queryPluginOperation!(submitted.operationId))
          .toMatchObject({ status: 'applied', current: { enabled: false } })
      )
      const readback: string[] = []
      await runCordisXCli(['plugin', 'operation', submitted.operationId, '--json'], {
        env: { CORDISX_HOME: homeDir },
        stdout: line => readback.push(line),
      })
      expect(JSON.parse(readback[0]!)).toMatchObject({ status: 'applied', pluginId: 'fixture-plugin', source: 'cli' })
    } finally {
      await composition.close()
      await removeStagedPluginPackage(homeDir, digest)
    }
  })
  it('binds Desktop lifecycle coordination to the exact owner registry', async () => {
    const { homeDir, configPath } = await fixture()
    const profileId = 'default'
    const runtimeGeneration = 'desktop-generation'
    const coordinator = new PluginLifecycleCoordinator({
      homeDir,
      profileId,
      runtimeGeneration,
      permissionPolicies: [],
      runtime: runtime(),
    })
    const scope = {
      homeDigest: attachmentHomeDigest(homeDir),
      ownerAppId: 'codex',
      profileId,
      generation: runtimeGeneration,
    }
    const lifecycle = { snapshot: () => ({}), attach: async () => {} } as unknown as DesktopOwnerRendererLifecycle
    const participants = new ServiceRendererParticipants(scope)
    const other = new ServiceRendererParticipants(scope)
    participants.bind(lifecycle)
    other.bind(lifecycle)
    const participant = participants.participant
    const input = {
      configPath,
      homeDir,
      appId: 'codex',
      profileId,
      runtimeGeneration,
      token: 'renderer-token',
      coordinator,
      processStartedAt: 'test-owner',
      rendererParticipant: participant,
      rendererDesktopLifecycle: { participant, participants, lifecycle },
    }
    const composition = await openProductionPluginManagementComposition(input)
    try {
      expect(composition.lifecycleParticipants?.matchesDesktop?.(participants, lifecycle)).toBe(true)
      expect(composition.lifecycleParticipants?.matchesDesktop?.(other, lifecycle)).toBe(false)
    } finally {
      await composition.close()
    }
    await expect(openProductionPluginManagementComposition({
      ...input,
      rendererParticipant: other.participant,
    })).rejects.toThrow('manager-consumer-fence-scope-invalid')
    await expect(openProductionPluginManagementComposition({ ...input, mode: 'service' })).rejects.toThrow(
      'manager-consumer-fence-scope-invalid',
    )
    const proof = new ManagerPermissionProofAuthority({
      profileId,
      generation: runtimeGeneration,
      isCurrent: () => true,
    })
    try {
      await expect(openProductionPluginManagementComposition({
        ...input,
        rendererPermissionPolicy: {
          bootstrap: {} as never,
          proof,
          reserveOtherConsumers: async () => {
            throw new Error('unexpected reservation')
          },
        },
      })).rejects.toThrow('manager-consumer-fence-scope-invalid')
    } finally {
      proof.close()
    }
  })

  it('shares the active lifecycle coordinator across renderer and RPC access', async () => {
    const { homeDir, configPath } = await fixture()
    const runtimeGeneration = 'production-generation'
    const openAuthority = vi.spyOn(PackageLifecycleAuthority, 'open')
    try {
      const coordinator = new PluginLifecycleCoordinator({
        homeDir,
        profileId: 'default',
        runtimeGeneration,
        permissionPolicies: [],
        runtime: runtime(),
      })
      const loadActive = vi.spyOn(coordinator.store, 'loadActive')
      const composition = await openProductionPluginManagementComposition({
        configPath,
        homeDir,
        appId: 'codex',
        profileId: 'default',
        runtimeGeneration,
        token: 'renderer-token',
        coordinator,
        processStartedAt: 'test-owner',
      })
      const paths = pluginManagementRpcPaths(homeDir, 'codex', 'default')
      try {
        expect(composition.handler).toMatchObject({
          token: 'renderer-token',
          profileId: 'default',
          generation: runtimeGeneration,
        })
        await expect(composition.handler.service.query()).resolves.toMatchObject({
          profileId: 'default',
          runtime: { kind: 'active', runtimeGeneration },
        })
        const endpoint = await readPluginManagementRpcEndpoint(paths)
        expect(endpoint).toMatchObject({
          appId: 'codex',
          profileId: 'default',
          generation: runtimeGeneration,
        })
        await expect(requestPluginManagementRpc(paths, endpoint!, { kind: 'query' })).resolves.toMatchObject({
          runtime: { kind: 'active', runtimeGeneration },
        })
        expect(loadActive).toHaveBeenCalledTimes(2)
        expect(openAuthority).not.toHaveBeenCalled()
      } finally {
        await composition.close()
      }
      await expect(access(paths.state)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(access(paths.socket)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      openAuthority.mockRestore()
    }
  })

  it('does not publish management state during a production dry-run', async () => {
    const { homeDir, configPath } = await fixture()
    const before = await readFile(configPath, 'utf8')
    await runCordisXCli(['codex', '--dry-run', '--executable', process.execPath], {
      env: { CORDISX_HOME: homeDir },
      internalBuildRendererBundle: async () => 'production-renderer-source',
      stdout: () => undefined,
    })
    const paths = pluginManagementRpcPaths(homeDir, 'codex', 'default')
    expect(await readFile(configPath, 'utf8')).toBe(before)
    await expect(access(paths.state)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(paths.socket)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('publishes the same active service to the production Host and CLI endpoint', async () => {
    const { homeDir } = await fixture()
    const paths = pluginManagementRpcPaths(homeDir, 'codex', 'default')
    await runCordisXCli(['codex', '--executable', process.execPath], {
      env: { CORDISX_HOME: homeDir },
      internalBuildRendererBundle: async () => 'production-renderer-source',
      internalSharedHomeDir: path.join(homeDir, 'shared-home'),
      internalRunInjectedHost: async input => {
        const handler = input.pluginManagement
        expect(handler).toBeDefined()
        const rendererSnapshot = await handler!.service.query()
        expect(rendererSnapshot.runtime).toEqual({
          kind: 'active',
          runtimeGeneration: handler!.generation,
        })
        const endpoint = await readPluginManagementRpcEndpoint(paths)
        expect(endpoint).toMatchObject({ generation: handler!.generation })
        await expect(requestPluginManagementRpc(paths, endpoint!, { kind: 'query' })).resolves.toMatchObject({
          runtime: { kind: 'active', runtimeGeneration: handler!.generation },
        })
      },
      stdout: () => undefined,
    })
    await expect(access(paths.state)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(paths.socket)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
