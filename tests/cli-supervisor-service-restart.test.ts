import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { parseCordisXCli } from '../packages/cli/src/cli/parse.js'
import { runSupervisorCommand } from '../packages/cli/src/cli/supervisor-command.js'
import { startSupervisorControlServer } from '../packages/cli/src/cli/supervisor-control.js'
import {
  clientSupervisorPaths,
  processStartIdentity,
  readSupervisorState,
  supervisorPaths,
  writeSupervisorState,
} from '../packages/cli/src/cli/supervisor-state.js'

vi.mock('../packages/cli/src/cli/startup-caller-wait.js', () => ({ waitForStartupCaller: async () => {} }))

it('restarts an old shared service before starting a replacement desktop client', async () => {
  const root = await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'cx-restart-client-'))
  const ownerPaths = supervisorPaths(root, 'codex', 'default')
  const clientPaths = clientSupervisorPaths(root, 'codex', 'default')
  const oldService = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  const oldClient = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  const token = 'a'.repeat(64)
  const launches: string[] = []
  let control: Awaited<ReturnType<typeof startSupervisorControlServer>> | undefined
  try {
    await writeFile(path.join(root, 'config.json'), JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
    const service = {
      schemaVersion: 1 as const,
      mode: 'service' as const,
      appId: 'codex',
      profileId: 'default',
      phase: 'ready' as const,
      pid: oldService.pid!,
      processStartedAt: (await processStartIdentity(oldService.pid!))!,
      instanceToken: token,
      createdAt: new Date().toISOString(),
      version: 'old-version',
      effectiveConfig: 'service',
      serviceCleanup: 'pending' as const,
    }
    await writeSupervisorState(ownerPaths, service)
    await writeSupervisorState(clientPaths, {
      ...service,
      mode: undefined,
      clientOfService: true,
      clientConnection: 'connected',
      pid: oldClient.pid!,
      processStartedAt: (await processStartIdentity(oldClient.pid!))!,
      instanceToken: 'b'.repeat(64),
      serviceCleanup: undefined,
      effectiveConfig: 'old-client',
    })
    control = await startSupervisorControlServer({
      socketPath: ownerPaths.socket,
      token,
      stop: () => {
        void (async () => {
          await writeSupervisorState(ownerPaths, { ...service, phase: 'stopping', serviceCleanup: 'completed' })
          process.kill(-oldService.pid!, 'SIGTERM')
        })()
      },
    })
    const output: string[] = []
    await runSupervisorCommand(parseCordisXCli(['restart', '--json']), {
      env: { CORDISX_HOME: root },
      stdout: line => output.push(line),
      internalSupervisorReadinessTimeoutMs: 5_000,
      internalSpawnSupervisor: input => {
        const isService = input.args.includes('service-owner')
        launches.push(isService ? 'service' : 'client')
        const paths = isService ? ownerPaths : clientPaths
        void (async () => {
          for (let attempt = 0; attempt < 500; attempt++) {
            const current = await readSupervisorState(paths)
            if (current && current.pid === process.pid && current.phase === 'starting') {
              await writeSupervisorState(paths, {
                ...current,
                phase: 'ready',
                ...(isService ? {} : { clientConnection: 'connected' as const }),
              })
              return
            }
            await new Promise(resolve => setTimeout(resolve, 5))
          }
        })()
        return { pid: process.pid, unref: () => {} }
      },
    })
    expect(launches).toEqual(['service', 'client'])
    expect(() => process.kill(oldService.pid!, 0)).toThrow()
    expect(() => process.kill(oldClient.pid!, 0)).toThrow()
    expect(await readSupervisorState(ownerPaths)).toMatchObject({ mode: 'service', phase: 'ready' })
    expect(await readSupervisorState(clientPaths)).toMatchObject({
      clientOfService: true,
      clientConnection: 'connected',
    })
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ status: 'ready', connection: 'connected' })
  } finally {
    await control?.close()
    for (const child of [oldService, oldClient]) {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch { /* already stopped */ }
    }
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

it('restarts only the client after checking the running service is compatible', async () => {
  const root = await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'cx-restart-app-'))
  const ownerPaths = supervisorPaths(root, 'codex', 'default')
  const clientPaths = clientSupervisorPaths(root, 'codex', 'default')
  const oldService = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  const oldClient = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  try {
    await writeFile(path.join(root, 'config.json'), JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
    const version = JSON.parse(await readFile(new URL('../packages/cli/package.json', import.meta.url), 'utf8')).version
    const service = {
      schemaVersion: 1 as const,
      mode: 'service' as const,
      appId: 'codex',
      profileId: 'default',
      phase: 'ready' as const,
      pid: oldService.pid!,
      processStartedAt: (await processStartIdentity(oldService.pid!))!,
      instanceToken: 'a'.repeat(64),
      createdAt: new Date().toISOString(),
      version: 'old-version',
      effectiveConfig: 'service',
      serviceCleanup: 'pending' as const,
    }
    const client = {
      ...service,
      mode: undefined,
      clientOfService: true as const,
      clientConnection: 'connected' as const,
      pid: oldClient.pid!,
      processStartedAt: (await processStartIdentity(oldClient.pid!))!,
      instanceToken: 'b'.repeat(64),
      serviceCleanup: undefined,
      effectiveConfig: 'old-client',
    }
    await writeSupervisorState(ownerPaths, service)
    await writeSupervisorState(clientPaths, client)
    const launches: string[] = []
    const runtime = {
      env: { CORDISX_HOME: root },
      stdout: () => {},
      internalSupervisorReadinessTimeoutMs: 5_000,
      internalSpawnSupervisor: (input: { args: readonly string[] }) => {
        launches.push(input.args.includes('service-owner') ? 'service' : 'client')
        void (async () => {
          for (let attempt = 0; attempt < 500; attempt++) {
            const current = await readSupervisorState(clientPaths)
            if (current && current.pid === process.pid && current.phase === 'starting') {
              await writeSupervisorState(clientPaths, { ...current, phase: 'ready', clientConnection: 'connected' })
              return
            }
            await new Promise(resolve => setTimeout(resolve, 5))
          }
        })()
        return { pid: process.pid, unref: () => {} }
      },
    }
    const invocation = parseCordisXCli(['restart', '--mode', 'app', '--json'])
    await expect(runSupervisorCommand(invocation, runtime)).rejects.toThrow(
      'version or effective configuration differs',
    )
    expect(() => process.kill(oldClient.pid!, 0)).not.toThrow()
    expect(() => process.kill(oldService.pid!, 0)).not.toThrow()
    expect(launches).toEqual([])

    await writeSupervisorState(ownerPaths, { ...service, version })
    await runSupervisorCommand(invocation, runtime)
    expect(launches).toEqual(['client'])
    expect(() => process.kill(oldClient.pid!, 0)).toThrow()
    expect(() => process.kill(oldService.pid!, 0)).not.toThrow()
    expect(await readSupervisorState(ownerPaths)).toMatchObject({
      pid: oldService.pid,
      instanceToken: service.instanceToken,
    })
    expect(await readSupervisorState(clientPaths)).toMatchObject({
      clientOfService: true,
      clientConnection: 'connected',
      phase: 'ready',
    })
  } finally {
    for (const child of [oldService, oldClient]) {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch { /* already stopped */ }
    }
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

it('does not stop a legacy App that owns its service on a client-only restart', async () => {
  const root = await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'cx-restart-legacy-'))
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  try {
    await writeFile(path.join(root, 'config.json'), JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
    await writeSupervisorState(supervisorPaths(root, 'codex', 'default'), {
      schemaVersion: 1,
      appId: 'codex',
      profileId: 'default',
      phase: 'ready',
      pid: owner.pid!,
      processStartedAt: (await processStartIdentity(owner.pid!))!,
      instanceToken: 'c'.repeat(64),
      createdAt: new Date().toISOString(),
      version: 'old-version',
      effectiveConfig: 'old-client',
    })
    await expect(runSupervisorCommand(parseCordisXCli(['restart', '--mode', 'app']), {
      env: { CORDISX_HOME: root },
      stdout: () => {},
    })).rejects.toThrow('owns its service')
    expect(() => process.kill(owner.pid!, 0)).not.toThrow()
  } finally {
    try {
      process.kill(-owner.pid!, 'SIGKILL')
    } catch { /* already stopped */ }
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

it('starts a missing service before restarting its client', async () => {
  const root = await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'cx-restart-missing-'))
  const ownerPaths = supervisorPaths(root, 'codex', 'default')
  const clientPaths = clientSupervisorPaths(root, 'codex', 'default')
  try {
    await writeFile(path.join(root, 'config.json'), JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
    const launches: string[] = []
    await runSupervisorCommand(parseCordisXCli(['restart', '--mode', 'app', '--json']), {
      env: { CORDISX_HOME: root },
      stdout: () => {},
      internalSupervisorReadinessTimeoutMs: 5_000,
      internalSpawnSupervisor: input => {
        const service = input.args.includes('service-owner')
        launches.push(service ? 'service' : 'client')
        const paths = service ? ownerPaths : clientPaths
        void (async () => {
          for (let attempt = 0; attempt < 500; attempt++) {
            const current = await readSupervisorState(paths)
            if (current && current.pid === process.pid && current.phase === 'starting') {
              await writeSupervisorState(paths, {
                ...current,
                phase: 'ready',
                ...(service ? {} : { clientConnection: 'connected' as const }),
              })
              return
            }
            await new Promise(resolve => setTimeout(resolve, 5))
          }
        })()
        return { pid: process.pid, unref: () => {} }
      },
    })
    expect(launches).toEqual(['service', 'client'])
    expect(await readSupervisorState(ownerPaths)).toMatchObject({ mode: 'service', phase: 'ready' })
    expect(await readSupervisorState(clientPaths)).toMatchObject({
      clientOfService: true,
      clientConnection: 'connected',
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
