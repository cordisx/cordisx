import { startPluginManagementRpcServer } from '../packages/cli/src/launcher/management-rpc.js'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { parseCordisXCli } from '../packages/cli/src/cli/parse.js'
import {
  runSupervisorCommand as runDefaultSupervisor,
  waitForState,
} from '../packages/cli/src/cli/supervisor-command.js'
import {
  acquireSupervisorStartLock,
  clientSupervisorPaths,
  processStartIdentity,
  readSupervisorState,
  supervisorPaths,
  writeSupervisorState,
} from '../packages/cli/src/cli/supervisor-state.js'
import { requestSupervisorStop, startSupervisorControlServer } from '../packages/cli/src/cli/supervisor-control.js'
import { resolveOwningPackageVersion } from '../packages/cli/src/launcher/package-version.js'
import { shortcutKey } from '../packages/cli/src/shortcuts/model.js'

const cliVersion = JSON.parse(
  await readFile(new URL('../packages/cli/package.json', import.meta.url), 'utf8'),
) as { readonly version: string }

// The general supervisor tests also cover the retained legacy App owner.
const runSupervisorCommand: typeof runDefaultSupervisor = (invocation, runtime, onState) =>
  runDefaultSupervisor(invocation, { ...runtime, internalSupervisorLegacyAppOwner: true }, onState)

describe('supervisor management commands', () => {
  it('starts a replacement service after a completed dead shutdown instead of waiting on stopping', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'completed-service-start-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    let publication: Promise<void> | undefined
    let spawned = 0
    try {
      await writeSupervisorState(paths, {
        schemaVersion: 1,
        mode: 'service',
        appId: 'codex',
        profileId: 'default',
        phase: 'stopping',
        serviceCleanup: 'completed',
        pid: process.pid,
        processStartedAt: 'Mon Jan  1 00:00:00 2001',
        instanceToken: 'a'.repeat(32),
        createdAt: new Date().toISOString(),
        version: cliVersion.version,
        effectiveConfig: 'service',
      })
      const result = await runDefaultSupervisor(parseCordisXCli(['start', '--mode', 'service', '--json']), {
        env: { CORDISX_HOME: root },
        stdout: () => undefined,
        internalSpawnSupervisor: () => {
          spawned++
          publication = (async () => {
            for (;;) {
              const state = await readSupervisorState(paths)
              if (state && state.instanceToken !== 'a'.repeat(32)) {
                await writeSupervisorState(paths, { ...state, phase: 'ready', serviceCleanup: 'pending' })
                return
              }
              await new Promise(resolve => setTimeout(resolve, 5))
            }
          })()
          return { pid: process.pid, unref: () => undefined }
        },
      })
      await publication
      expect(spawned).toBe(1)
      expect(result?.state).toMatchObject({ mode: 'service', phase: 'ready' })
      expect(result?.state.instanceToken).not.toBe('a'.repeat(32))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not signal a live PID or remove its state when legacy identity is uncertain', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-legacy-locale-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    await writeSupervisorState(paths, {
      schemaVersion: 1,
      appId: 'codex',
      profileId: 'default',
      phase: 'ready',
      pid: process.pid,
      processStartedAt: 'unsupported locale',
      instanceToken: 'a'.repeat(32),
      createdAt: new Date().toISOString(),
      version: cliVersion.version,
      effectiveConfig: 'old',
    })
    try {
      await expect(runSupervisorCommand(parseCordisXCli(['stop']), {
        env: { CORDISX_HOME: root },
      })).rejects.toThrow('unable to verify the CordisX supervisor process identity')
      expect((await readSupervisorState(paths))?.processStartedAt).toBe('unsupported locale')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('emits stable status JSON and marks a stale starting record failed instead of trusting its PID', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const output: string[] = []
    await runSupervisorCommand(parseCordisXCli(['status', '--json']), {
      env: { CORDISX_HOME: root },
      stdout: value => output.push(value),
    })
    expect(JSON.parse(output.pop()!)).toEqual({
      app: 'codex',
      profile: 'default',
      status: 'stopped',
      pid: null,
      uptime: 0,
      version: cliVersion.version,
      cdpEndpoint: null,
    })
    const paths = supervisorPaths(root, 'codex', 'default')
    await writeSupervisorState(paths, {
      schemaVersion: 1,
      appId: 'codex',
      profileId: 'default',
      phase: 'ready',
      pid: process.pid,
      processStartedAt: 'Mon Jan  1 00:00:00 2001',
      instanceToken: 'a'.repeat(32),
      createdAt: new Date().toISOString(),
      version: cliVersion.version,
      effectiveConfig: 'old',
    })
    await runSupervisorCommand(parseCordisXCli(['status', '--json']), {
      env: { CORDISX_HOME: root },
      stdout: value => output.push(value),
    })
    expect(JSON.parse(output.pop()!)).toMatchObject({
      status: 'failed',
      pid: null,
      failure: 'CordisX background supervisor exited before renderer readiness',
    })
  })

  it('does not report an exited service client as connected', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-failed-client-status-'))
    const output: string[] = []
    try {
      await writeSupervisorState(clientSupervisorPaths(root, 'codex', 'default'), {
        schemaVersion: 1,
        appId: 'codex',
        profileId: 'default',
        clientOfService: true,
        clientConnection: 'connected',
        phase: 'failed',
        pid: process.pid,
        processStartedAt: (await processStartIdentity(process.pid))!,
        instanceToken: 'a'.repeat(32),
        createdAt: new Date().toISOString(),
        version: cliVersion.version,
        effectiveConfig: 'fixture',
        failure: 'fixture failed',
        failedAt: new Date().toISOString(),
      })
      await runDefaultSupervisor(parseCordisXCli(['status', '--json']), {
        env: { CORDISX_HOME: root },
        stdout: value => output.push(value),
      })
      expect(JSON.parse(output.pop()!)).toMatchObject({
        status: 'failed',
        connection: 'disconnected',
        pid: null,
        failure: 'fixture failed',
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects an idempotent start whose effective configuration differs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const startedAt = await processStartIdentity(process.pid)
    const paths = supervisorPaths(root, 'codex', 'default')
    await writeSupervisorState(paths, {
      schemaVersion: 1,
      appId: 'codex',
      profileId: 'default',
      phase: 'ready',
      pid: process.pid,
      processStartedAt: startedAt!,
      instanceToken: 'b'.repeat(32),
      createdAt: new Date().toISOString(),
      version: cliVersion.version,
      effectiveConfig: 'different',
    })
    await expect(runSupervisorCommand(parseCordisXCli(['start']), { env: { CORDISX_HOME: root } }))
      .rejects.toThrow('run `cordisx restart` explicitly')
  })

  it('serializes concurrent starts and returns the one ready instance without a duplicate spawn', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    let spawned = 0
    const output: string[] = []
    const waits: unknown[] = []
    const rpc = await startPluginManagementRpcServer({
      homeDir: root,
      appId: 'codex',
      profileId: 'default',
      configPath: path.join(root, 'config.json'),
      generation: 'test-startup',
      processStartedAt: (await processStartIdentity(process.pid))!,
      service: {} as never,
      terminalProvider: async request => {
        waits.push(request)
        expect(request).toMatchObject({ kind: 'wait', providerId: 'aiden', model: 'gpt-model' })
        return { kind: 'ready' }
      },
    })
    try {
      const runtime = {
        env: { CORDISX_HOME: root },
        stdout: (line: string) => output.push(line),
        internalSpawnSupervisor: (input: { args: readonly string[] }) => {
          expect(input.args).toContain('--service')
          expect(input.args).toContain('aiden')
          expect(input.args).toContain('--model')
          expect(input.args).toContain('gpt-model')
          spawned++
          void (async () => {
            for (;;) {
              const state = await readSupervisorState(paths)
              if (state !== undefined) {
                await writeSupervisorState(paths, { ...state, phase: 'ready', cdpEndpoint: 'http://127.0.0.1:49999' })
                return
              }
              await new Promise(resolve => setTimeout(resolve, 5))
            }
          })()
          return { pid: process.pid, unref: () => undefined }
        },
      }
      await Promise.all([
        runSupervisorCommand(parseCordisXCli(['start', '-s', 'aiden', '-m', 'gpt-model', '--json']), runtime),
        runSupervisorCommand(parseCordisXCli(['start', '-s', 'aiden', '-m', 'gpt-model', '--json']), runtime),
      ])
      expect(waits).toHaveLength(2)
      expect(spawned).toBe(1)
      expect(output.map(line => JSON.parse(line))).toEqual([
        expect.objectContaining({ status: 'ready', pid: process.pid, cdpEndpoint: 'http://127.0.0.1:49999' }),
        expect.objectContaining({ status: 'ready', pid: process.pid, cdpEndpoint: 'http://127.0.0.1:49999' }),
      ])
    } finally {
      await rpc.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('publishes the owned Host identity before renderer readiness', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    const startedAt = await processStartIdentity(process.pid)
    const phases: string[] = []
    const presentationJobs: unknown[] = []
    await runSupervisorCommand(parseCordisXCli(['start', '--json']), {
      env: { CORDISX_HOME: root },
      stdout: () => undefined,
      internalScheduleShortcutPresentation: job => {
        presentationJobs.push(job)
      },
      internalSpawnSupervisor: () => {
        void (async () => {
          for (;;) {
            const state = await readSupervisorState(paths)
            if (state !== undefined) {
              await writeSupervisorState(paths, {
                ...state,
                hostPid: process.pid,
                hostProcessStartedAt: startedAt!,
              })
              await new Promise(resolve => setTimeout(resolve, 75))
              await writeSupervisorState(paths, {
                ...state,
                phase: 'ready',
                hostPid: process.pid,
                hostProcessStartedAt: startedAt!,
                cdpEndpoint: 'http://127.0.0.1:49998',
              })
              return
            }
            await new Promise(resolve => setTimeout(resolve, 5))
          }
        })()
        return { pid: process.pid, unref: () => undefined }
      },
    }, (_ready, phase) => {
      phases.push(phase)
    })
    expect(phases).toEqual(['host-launched', 'ready'])
    if (process.platform === 'darwin') {
      expect(presentationJobs).toEqual([expect.objectContaining({
        updateShortcut: true,
        output: {
          directory: path.join(await realpath(root), 'presentation', 'profiles'),
          registry: path.join(await realpath(root), 'presentation', 'records'),
        },
        launchIdentity: expect.objectContaining({ hostPid: process.pid }),
      })])
    }
  })

  it('derives private Dock ownership for an ordinary managed start and rejects caller metadata', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    let childEnvironment: NodeJS.ProcessEnv | undefined
    await runSupervisorCommand(parseCordisXCli(['start']), {
      env: {
        CORDISX_HOME: root,
        CORDISX_DOCK_ENTRY: 'a'.repeat(32),
        CORDISX_DOCK_RECORD: path.join(root, `${'a'.repeat(32)}.json`),
      },
      stdout: () => {},
      internalSpawnSupervisor: input => {
        childEnvironment = input.env
        void (async () => {
          for (;;) {
            const state = await readSupervisorState(paths)
            if (state !== undefined) {
              await writeSupervisorState(paths, { ...state, phase: 'ready', cdpEndpoint: 'http://127.0.0.1:49997' })
              return
            }
            await new Promise(resolve => setTimeout(resolve, 5))
          }
        })()
        return { pid: process.pid, unref: () => undefined }
      },
    })
    if (process.platform === 'darwin') {
      const entryId = shortcutKey(await realpath(root), 'codex', 'default', 'shared')
      expect(childEnvironment?.CORDISX_DOCK_ENTRY).toBe(entryId)
      expect(childEnvironment?.CORDISX_DOCK_RECORD).toBe(
        path.join(await realpath(root), 'presentation', 'records', `${entryId}.json`),
      )
    } else {
      expect(childEnvironment).not.toHaveProperty('CORDISX_DOCK_ENTRY')
      expect(childEnvironment).not.toHaveProperty('CORDISX_DOCK_RECORD')
    }
  })

  it('returns a newly ready Host when background Dock presentation cannot be scheduled', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    const entryId = shortcutKey(await realpath(root), 'codex', 'default', 'shared')
    const stderr = new PassThrough()
    let diagnostics = ''
    stderr.on('data', chunk => diagnostics += String(chunk))
    await expect(runSupervisorCommand(parseCordisXCli(['start']), {
      env: { CORDISX_HOME: root },
      stdout: () => {},
      stderr,
      internalShortcutDockRecordPath: path.join(root, `${entryId}.json`),
      internalScheduleShortcutPresentation: () => {
        throw new Error('background worker unavailable')
      },
      internalSpawnSupervisor: () => {
        void (async () => {
          for (;;) {
            const state = await readSupervisorState(paths)
            if (state !== undefined) {
              await writeSupervisorState(paths, { ...state, phase: 'ready', cdpEndpoint: 'http://127.0.0.1:49996' })
              return
            }
            await new Promise(resolve => setTimeout(resolve, 5))
          }
        })()
        return { pid: process.pid, unref: () => undefined }
      },
    })).resolves.toMatchObject({ state: { phase: 'ready' } })
    expect(diagnostics).toContain('Host is ready; shortcut presentation will retry on the next launch')
    await expect(readSupervisorState(paths)).resolves.toMatchObject({
      phase: 'ready',
      pid: process.pid,
      cdpEndpoint: 'http://127.0.0.1:49996',
    })
  })

  it('lets stop cancel a published starting generation without a late ready overwrite', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' })
    const startOutput: string[] = []
    const stopOutput: string[] = []
    try {
      const start = runSupervisorCommand(parseCordisXCli(['start', '--json']), {
        env: { CORDISX_HOME: root },
        stdout: line => startOutput.push(line),
        internalSpawnSupervisor: () => child,
      })
      let state
      for (;;) {
        state = await readSupervisorState(paths)
        if (state !== undefined) break
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      const stop = runSupervisorCommand(parseCordisXCli(['stop', '--json']), {
        env: { CORDISX_HOME: root },
        stdout: line => stopOutput.push(line),
        internalSupervisorReadinessTimeoutMs: 2_000,
      })
      await expect(start).rejects.toThrow(
        /background supervisor (exited before renderer readiness|state was stopped or removed)/u,
      )
      await stop
      expect(startOutput).toEqual([])
      expect(JSON.parse(stopOutput[0]!)).toEqual({ app: 'codex', profile: 'default', status: 'stopped' })
      await expect(readSupervisorState(paths)).resolves.toBeUndefined()
      expect(() => process.kill(child.pid!, 0)).toThrow()
    } finally {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch { /* already stopped */ }
    }
  }, 15_000)

  it('reports the failure published by the detached supervisor instead of a generic exit', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' })
    const failure = 'Codex profile launch lock owner 4242 has exited, but the profile is still used by process 4343'
    const output: string[] = []
    try {
      const start = runSupervisorCommand(parseCordisXCli(['start', '--json']), {
        env: { CORDISX_HOME: root },
        stdout: line => output.push(line),
        internalSpawnSupervisor: () => child,
      })
      let state
      for (;;) {
        state = await readSupervisorState(paths)
        if (state !== undefined) break
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      // The supervisor child publishes why it is exiting, as markFailed does.
      await writeSupervisorState(paths, { ...state, phase: 'failed', failure, failedAt: new Date().toISOString() })
      await expect(start).rejects.toThrow(failure)
      expect(output).toEqual([])
      await runSupervisorCommand(parseCordisXCli(['status', '--json']), {
        env: { CORDISX_HOME: root },
        stdout: line => output.push(line),
      })
      expect(JSON.parse(output.pop()!)).toMatchObject({ status: 'failed', pid: null, failure })
    } finally {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch { /* already stopped */ }
    }
  }, 15_000)

  it('reads the final diagnosis when the supervisor fails after the initial state snapshot', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-supervisor-exit-race-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { stdio: 'ignore' })
    const exited = once(child, 'exit')
    const failure = 'managed backend packages require a canonical HTTPS source'
    try {
      const startedAt = await processStartIdentity(child.pid!)
      await writeSupervisorState(paths, {
        schemaVersion: 1,
        appId: 'codex',
        profileId: 'default',
        phase: 'starting',
        pid: child.pid!,
        processStartedAt: startedAt!,
        hostPid: child.pid!,
        hostProcessStartedAt: startedAt!,
        instanceToken: 'a'.repeat(64),
        createdAt: new Date().toISOString(),
        version: cliVersion.version,
        effectiveConfig: 'test',
      })
      await expect(waitForState(paths, 1_000, async state => {
        await writeSupervisorState(paths, { ...state, phase: 'failed', failure })
        child.kill()
        await exited
      })).rejects.toThrow(failure)
    } finally {
      child.kill()
      await exited
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports startup-operation contention instead of renderer readiness timeout', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const release = await acquireSupervisorStartLock(supervisorPaths(root, 'codex', 'default'))
    try {
      await expect(runSupervisorCommand(parseCordisXCli(['start']), {
        env: { CORDISX_HOME: root },
        internalSupervisorReadinessTimeoutMs: 75,
      })).rejects.toThrow('timed out waiting for another CordisX startup operation')
    } finally {
      await release()
    }
  })

  it('refuses to start over invalid supervisor state', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    await mkdir(paths.directory, { recursive: true })
    await writeFile(paths.state, '{not-json')
    let spawned = 0
    await expect(runSupervisorCommand(parseCordisXCli(['start']), {
      env: { CORDISX_HOME: root },
      internalSpawnSupervisor: () => {
        spawned++
        return { pid: process.pid, unref: () => undefined }
      },
    })).rejects.toThrow('supervisor state is invalid')
    expect(spawned).toBe(0)
    await expect(runSupervisorCommand(parseCordisXCli(['status']), {
      env: { CORDISX_HOME: root },
    })).rejects.toThrow('supervisor state is invalid')
  })

  it('cleans transient files when stop finds no published state', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    await mkdir(paths.directory, { recursive: true })
    await writeFile(paths.bootstrapToken, 'abandoned')
    await writeFile(paths.socket, 'abandoned')
    const output: string[] = []
    await runSupervisorCommand(parseCordisXCli(['stop', '--json']), {
      env: { CORDISX_HOME: root },
      stdout: line => output.push(line),
    })
    expect(JSON.parse(output[0]!)).toEqual({ app: 'codex', profile: 'default', status: 'stopped' })
    await expect(readFile(paths.bootstrapToken, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(paths.socket, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lets restart cancel a pre-handoff start and creates one replacement generation', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    const children = [
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' }),
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' }),
    ]
    let spawned = 0
    const output: string[] = []
    const runtime = {
      env: { CORDISX_HOME: root },
      stdout: (line: string) => output.push(line),
      internalSupervisorReadinessTimeoutMs: 2_000,
      internalSpawnSupervisor: () => children[spawned++]!,
    }
    try {
      const start = runSupervisorCommand(parseCordisXCli(['start', '--json']), runtime)
      const startResult = start.then(
        () => ({ status: 'resolved' as const }),
        error => ({ status: 'rejected' as const, error }),
      )
      let first
      for (;;) {
        first = await readSupervisorState(paths)
        if (first !== undefined) break
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      const restart = runSupervisorCommand(parseCordisXCli(['restart', '--json']), runtime)
      let replacement
      for (;;) {
        replacement = await readSupervisorState(paths)
        if (replacement !== undefined && replacement.instanceToken !== first.instanceToken) break
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      await writeSupervisorState(paths, {
        ...replacement,
        phase: 'ready',
        cdpEndpoint: 'http://127.0.0.1:49995',
      })
      await restart
      const original = await startResult
      expect(original.status).toBe('rejected')
      if (original.status === 'rejected') {
        expect(original.error.message).toMatch(
          /background supervisor (exited before renderer readiness|state was stopped or removed|generation was replaced)/u,
        )
      }
      expect(spawned).toBe(2)
      expect(() => process.kill(children[0]!.pid!, 0)).toThrow()
      expect(JSON.parse(output.at(-1)!)).toMatchObject({ status: 'ready', pid: children[1]!.pid })
    } finally {
      for (const child of children) {
        try {
          process.kill(-child.pid!, 'SIGKILL')
        } catch { /* already stopped */ }
      }
    }
  }, 15_000)

  it('terminates a timed-out detached startup and leaves an inspectable failed state', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' })
    const output: string[] = []
    try {
      await expect(runSupervisorCommand(parseCordisXCli(['start']), {
        env: { CORDISX_HOME: root },
        internalSupervisorReadinessTimeoutMs: 75,
        internalSpawnSupervisor: () => child,
      })).rejects.toThrow('timed out waiting for CordisX renderer readiness')

      const failed = await readSupervisorState(paths)
      expect(failed).toMatchObject({
        phase: 'failed',
        pid: child.pid,
        failure: 'timed out waiting for CordisX renderer readiness',
      })
      await expect(runSupervisorCommand(parseCordisXCli(['status', '--json']), {
        env: { CORDISX_HOME: root },
        stdout: line => output.push(line),
      })).resolves.toBeUndefined()
      expect(JSON.parse(output.pop()!)).toMatchObject({ status: 'failed', pid: null })
      await expect(readSupervisorState(paths)).resolves.toMatchObject({ phase: 'failed' })
      expect(() => process.kill(child.pid!, 0)).toThrow()
    } finally {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch { /* timeout cleanup already stopped it */ }
    }
  }, 15_000)

  it('follows new log bytes until the owned caller cancels', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const paths = supervisorPaths(root, 'codex', 'default')
    await mkdir(paths.directory, { recursive: true })
    await writeFile(paths.log, 'first\n', { flag: 'a' })
    const controller = new AbortController()
    const lines: string[] = []
    const pending = runSupervisorCommand(parseCordisXCli(['logs', '--follow']), {
      env: { CORDISX_HOME: root },
      stdout: line => lines.push(line),
      internalSignal: controller.signal,
    })
    await new Promise(resolve => setTimeout(resolve, 130))
    await writeFile(paths.log, 'second\n', { flag: 'a' })
    await new Promise(resolve => setTimeout(resolve, 130))
    controller.abort()
    await pending
    expect(lines).toEqual(['first', 'second'])
  })

  it('requires the instance token on the private Unix control socket', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-control-'))
    const socket = path.join(root, 'control.sock')
    let stopped = false
    const server = await startSupervisorControlServer({
      socketPath: socket,
      token: 'c'.repeat(64),
      stop: () => {
        stopped = true
      },
    })
    try {
      expect(await requestSupervisorStop(socket, 'wrong')).toBe(false)
      expect(stopped).toBe(false)
      expect(await requestSupervisorStop(socket, 'c'.repeat(64))).toBe(true)
      expect(stopped).toBe(true)
    } finally {
      await server.close()
    }
  })

  it.each(['completed', 'failed', 'unconfirmed', 'replaced', 'bad-completion', 'legacy', 'legacy-failed'] as const)(
    'reports the service cleanup receipt when it is %s',
    async outcome => {
      // Unix socket paths have a small platform limit; keep this fixture root short.
      const root = await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'cx-stop-receipt-'))
      const paths = supervisorPaths(root, 'codex', 'default')
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' })
      const token = 'a'.repeat(64)
      let stopWork: Promise<void> | undefined
      let control: Awaited<ReturnType<typeof startSupervisorControlServer>> | undefined
      try {
        const state = {
          schemaVersion: 1 as const,
          mode: 'service' as const,
          appId: 'codex',
          profileId: 'default',
          phase: 'ready' as const,
          pid: child.pid!,
          processStartedAt: (await processStartIdentity(child.pid!))!,
          instanceToken: token,
          createdAt: new Date().toISOString(),
          version: cliVersion.version,
          effectiveConfig: 'service',
          ...(outcome.startsWith('legacy') ? {} : { serviceCleanup: 'pending' as const }),
        }
        expect(state.processStartedAt).toBeDefined()
        await writeSupervisorState(paths, state)
        control = await startSupervisorControlServer({
          socketPath: paths.socket,
          token,
          stop: () => {
            stopWork = (async () => {
              try {
                if (outcome === 'completed') {
                  await writeSupervisorState(paths, { ...state, phase: 'stopping', serviceCleanup: 'completed' })
                } else if (outcome === 'bad-completion') {
                  await writeSupervisorState(paths, { ...state, serviceCleanup: 'completed' })
                } else if (outcome === 'failed' || outcome === 'legacy-failed') {
                  await writeSupervisorState(paths, {
                    ...state,
                    phase: 'failed',
                    ...(outcome === 'failed' ? { serviceCleanup: 'failed' as const } : {}),
                    failure: 'synthetic cleanup failure',
                    failedAt: new Date().toISOString(),
                  })
                } else if (outcome === 'replaced') {
                  await writeSupervisorState(paths, { ...state, instanceToken: 'b'.repeat(64) })
                }
              } finally {
                child.kill('SIGTERM')
              }
            })()
            void stopWork.catch(() => undefined)
          },
        })
        const output: string[] = []
        const stopped = runSupervisorCommand(
          parseCordisXCli(['stop', '--mode', 'service', 'codex', 'default', '--json']),
          {
            env: { CORDISX_HOME: root },
            stdout: line => output.push(line),
          },
        )
        if (outcome === 'completed' || outcome === 'legacy') {
          await stopped
          expect(JSON.parse(output[0]!)).toMatchObject({ status: 'stopped' })
          await expect(readSupervisorState(paths)).resolves.toBeUndefined()
        } else {
          await expect(stopped).rejects.toThrow(/service cleanup/i)
          expect(output).toEqual([])
          expect(await readSupervisorState(paths)).toMatchObject({
            instanceToken: outcome === 'replaced' ? 'b'.repeat(64) : token,
          })
        }
        await stopWork
      } finally {
        await control?.close()
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await rm(root, { recursive: true, force: true })
      }
    },
    15_000,
  )

  it('stops only the fenced detached process group for the selected instance', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' })
    const host = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' })
    const paths = supervisorPaths(root, 'codex', 'default')
    try {
      const startedAt = await processStartIdentity(child.pid!)
      const hostStartedAt = await processStartIdentity(host.pid!)
      await writeSupervisorState(paths, {
        schemaVersion: 1,
        appId: 'codex',
        profileId: 'default',
        phase: 'ready',
        pid: child.pid!,
        processStartedAt: startedAt!,
        instanceToken: 'd'.repeat(32),
        createdAt: new Date().toISOString(),
        version: cliVersion.version,
        effectiveConfig: 'current',
        hostPid: host.pid!,
        hostProcessStartedAt: hostStartedAt!,
      })
      const output: string[] = []
      await runSupervisorCommand(parseCordisXCli(['stop', '--json']), {
        env: { CORDISX_HOME: root },
        stdout: line => output.push(line),
      })
      expect(JSON.parse(output[0]!)).toEqual({ app: 'codex', profile: 'default', status: 'stopped' })
      await expect(readSupervisorState(paths)).resolves.toBeUndefined()
      expect(() => process.kill(host.pid!, 0)).toThrow()
    } finally {
      try {
        process.kill(-child.pid!, 'SIGTERM')
      } catch { /* already stopped */ }
      try {
        process.kill(-host.pid!, 'SIGTERM')
      } catch { /* already stopped */ }
    }
  })

  it(
    'restarts a ready instance by stopping it and spawning a replacement instead of echoing the stopped record',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-supervisor-command-'))
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { detached: true, stdio: 'ignore' })
      const paths = supervisorPaths(root, 'codex', 'default')
      try {
        const startedAt = await processStartIdentity(child.pid!)
        await writeSupervisorState(paths, {
          schemaVersion: 1,
          appId: 'codex',
          profileId: 'default',
          phase: 'ready',
          pid: child.pid!,
          processStartedAt: startedAt!,
          instanceToken: 'e'.repeat(32),
          createdAt: new Date().toISOString(),
          version: cliVersion.version,
          effectiveConfig: 'previous-launch',
          cdpEndpoint: 'http://127.0.0.1:40000',
        })
        let spawned = 0
        const output: string[] = []
        await runSupervisorCommand(parseCordisXCli(['restart', '--json']), {
          env: { CORDISX_HOME: root },
          stdout: line => output.push(line),
          internalSpawnSupervisor: () => {
            spawned++
            void (async () => {
              for (;;) {
                const state = await readSupervisorState(paths)
                if (state !== undefined && state.instanceToken !== 'e'.repeat(32)) {
                  await writeSupervisorState(paths, { ...state, phase: 'ready', cdpEndpoint: 'http://127.0.0.1:49998' })
                  return
                }
                await new Promise(resolve => setTimeout(resolve, 5))
              }
            })()
            return { pid: process.pid, unref: () => undefined }
          },
        })
        expect(spawned).toBe(1)
        expect(() => process.kill(child.pid!, 0)).toThrow()
        expect(JSON.parse(output.at(-1)!)).toMatchObject({
          status: 'ready',
          pid: process.pid,
          cdpEndpoint: 'http://127.0.0.1:49998',
        })
      } finally {
        try {
          process.kill(-child.pid!, 'SIGTERM')
        } catch { /* already stopped */ }
      }
    },
    15_000,
  )

  it('resolves the owning version from source and packaged dist paths', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-package-version-'))
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'cordisx', version: '9.8.7-beta.6' }))
    const sourceUrl = pathToFileURL(path.join(root, 'src', 'cli', 'supervisor-command.ts'))
    const distUrl = pathToFileURL(path.join(root, 'dist', 'src', 'cli', 'supervisor-command.js'))
    await expect(resolveOwningPackageVersion(sourceUrl.href, 'cordisx')).resolves.toBe('9.8.7-beta.6')
    await expect(resolveOwningPackageVersion(distUrl.href, 'cordisx')).resolves.toBe('9.8.7-beta.6')
  })
})
