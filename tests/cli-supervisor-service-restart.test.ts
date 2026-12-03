import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
