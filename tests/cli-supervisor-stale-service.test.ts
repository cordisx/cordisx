import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseCordisXCli } from '../packages/cli/src/cli/parse.js'
import { runSupervisorCommand } from '../packages/cli/src/cli/supervisor-command.js'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  processStartIdentity,
  readSupervisorState,
  supervisorPaths,
  writeSupervisorState,
} from '../packages/cli/src/cli/supervisor-state.js'

const cliVersion = JSON.parse(await readFile(new URL('../packages/cli/package.json', import.meta.url), 'utf8'))
  .version as string

async function fixture(version: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-stale-service-'))
  await ensureHomeConfig({ env: { CORDISX_HOME: root } })
  const child = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' })
  await once(child, 'exit')
  const paths = supervisorPaths(root, 'codex', 'default')
  const state = {
    schemaVersion: 1 as const,
    mode: 'service' as const,
    appId: 'codex',
    profileId: 'default',
    phase: 'ready' as const,
    pid: child.pid!,
    processStartedAt: 'Mon Jan  1 00:00:00 2001',
    instanceToken: 'a'.repeat(64),
    createdAt: new Date().toISOString(),
    version,
    effectiveConfig: 'service',
  }
  await writeSupervisorState(paths, state)
  const sentinel = path.join(root, 'preserved-state.json')
  await writeFile(sentinel, '{"pending":"unknown"}\n')
  return { root, paths, state, sentinel }
}

const recoveryMessage = 'Confirm its child processes have stopped, then run `cordisx stop --mode service`'

describe.skipIf(process.platform === 'win32')('stale ready service records', () => {
  it.each(['older-version', cliVersion])('does not report or replace a dead service owner (%s)', async version => {
    const f = await fixture(version)
    const before = await readFile(f.paths.state, 'utf8')
    const spawnSupervisor = vi.fn()
    const output = vi.fn()
    try {
      await expect(runSupervisorCommand(parseCordisXCli(['start', '--mode', 'service', '--json']), {
        env: { CORDISX_HOME: f.root },
        stdout: output,
        internalSpawnSupervisor: spawnSupervisor,
      })).rejects.toThrow(recoveryMessage)
      expect(output).not.toHaveBeenCalled()
      expect(spawnSupervisor).not.toHaveBeenCalled()
      expect(await readFile(f.paths.state, 'utf8')).toBe(before)
      expect(await readFile(f.sentinel, 'utf8')).toBe('{"pending":"unknown"}\n')
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  })

  it('does not signal a still-running separately recorded Host', async () => {
    const f = await fixture('older-version')
    const startedAt = await processStartIdentity(process.pid)
    expect(startedAt).toBeDefined()
    await writeSupervisorState(f.paths, { ...f.state, hostPid: process.pid, hostProcessStartedAt: startedAt })
    const before = await readFile(f.paths.state, 'utf8')
    const spawnSupervisor = vi.fn()
    try {
      await expect(runSupervisorCommand(parseCordisXCli(['start', '--mode', 'service']), {
        env: { CORDISX_HOME: f.root },
        internalSpawnSupervisor: spawnSupervisor,
      })).rejects.toThrow(recoveryMessage)
      expect(spawnSupervisor).not.toHaveBeenCalled()
      expect(await readFile(f.paths.state, 'utf8')).toBe(before)
      expect(process.kill(process.pid, 0)).toBe(true)
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  })

  it('still permits an explicit stop to remove the stale record without touching other state', async () => {
    const f = await fixture('older-version')
    try {
      await runSupervisorCommand(parseCordisXCli(['stop', '--mode', 'service']), {
        env: { CORDISX_HOME: f.root },
        stdout: () => undefined,
      })
      expect(await readSupervisorState(f.paths)).toBeUndefined()
      expect(await readFile(f.sentinel, 'utf8')).toBe('{"pending":"unknown"}\n')
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  })
})
