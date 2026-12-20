import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachServiceOwnerWatchdog,
  DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS,
  isEsbuildActive,
  markEsbuildActive,
  resetEsbuildActiveForTests,
  resolveServiceOwnerEntryPath,
  startServiceOwnerWatchdog,
  stopEsbuildIfActive,
} from '../packages/cli/src/cli/service-owner-watchdog.js'
import { type DiagnosticEvent, withDiagnostics } from '../packages/cli/src/diagnostics/context.js'

function enoent(targetPath: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: no such file or directory, stat '${targetPath}'`), { code: 'ENOENT' })
}

function transientError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: transient error`), { code })
}

describe('service-owner watchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetEsbuildActiveForTests()
  })

  afterEach(() => {
    resetEsbuildActiveForTests()
    vi.useRealTimers()
  })

  it('ignores a single transient ENOENT miss and resets when the path reappears', async () => {
    const homeDir = path.resolve('/tmp/cordisx-watchdog-home')
    const entryPath = path.resolve('/tmp/cordisx-watchdog-dist/cli.js')
    const missing = new Set<string>()
    const onIntegrityLost = vi.fn()
    const watchdog = startServiceOwnerWatchdog({
      homeDir,
      entryPath,
      intervalMs: DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS,
      statPath: async targetPath => {
        if (missing.has(targetPath)) throw enoent(targetPath)
      },
      onIntegrityLost,
    })
    try {
      missing.add(homeDir)
      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS)
      expect(onIntegrityLost).not.toHaveBeenCalled()

      // Atomic swap completes before the next check.
      missing.delete(homeDir)
      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS)
      expect(onIntegrityLost).not.toHaveBeenCalled()

      // A later single ENOENT must start counting from 0 again.
      missing.add(homeDir)
      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS)
      expect(onIntegrityLost).not.toHaveBeenCalled()
    } finally {
      watchdog.stop()
    }
  })

  it('triggers shutdown exactly once after 2 consecutive ENOENT misses on homeDir', async () => {
    const homeDir = path.resolve('/tmp/cordisx-watchdog-missing-home')
    const entryPath = path.resolve('/tmp/cordisx-watchdog-present/cli.js')
    const onIntegrityLost = vi.fn()
    const watchdog = startServiceOwnerWatchdog({
      homeDir,
      entryPath,
      statPath: async targetPath => {
        if (targetPath === homeDir) throw enoent(targetPath)
      },
      onIntegrityLost,
    })
    try {
      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS)
      expect(onIntegrityLost).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS)
      expect(onIntegrityLost).toHaveBeenCalledTimes(1)
      expect(onIntegrityLost).toHaveBeenCalledWith({
        label: 'home',
        path: homeDir,
        consecutiveMisses: 2,
      })

      // Additional ticks or manual checks must not re-fire shutdown.
      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS * 3)
      await watchdog.checkNow()
      expect(onIntegrityLost).toHaveBeenCalledTimes(1)
    } finally {
      watchdog.stop()
    }
  })

  it('triggers shutdown exactly once after 2 consecutive ENOENT misses on entry script', async () => {
    const homeDir = path.resolve('/tmp/cordisx-watchdog-present-home')
    const entryPath = path.resolve('/tmp/cordisx-watchdog-removed-preview/cli.js')
    const onIntegrityLost = vi.fn()
    const watchdog = startServiceOwnerWatchdog({
      homeDir,
      entryPath,
      statPath: async targetPath => {
        if (targetPath === entryPath) throw enoent(targetPath)
      },
      onIntegrityLost,
    })
    try {
      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS)
      expect(onIntegrityLost).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS)
      expect(onIntegrityLost).toHaveBeenCalledTimes(1)
      expect(onIntegrityLost).toHaveBeenCalledWith({
        label: 'entry',
        path: entryPath,
        consecutiveMisses: 2,
      })
    } finally {
      watchdog.stop()
    }
  })

  it('ignores non-ENOENT filesystem errors gracefully without crashing or shutting down', async () => {
    const homeDir = path.resolve('/tmp/cordisx-watchdog-eagain-home')
    const entryPath = path.resolve('/tmp/cordisx-watchdog-emfile-entry/cli.js')
    const onIntegrityLost = vi.fn()
    const watchdog = startServiceOwnerWatchdog({
      homeDir,
      entryPath,
      statPath: async targetPath => {
        throw transientError(targetPath === homeDir ? 'EAGAIN' : 'EMFILE')
      },
      onIntegrityLost,
    })
    try {
      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS * 5)
      expect(onIntegrityLost).not.toHaveBeenCalled()
    } finally {
      watchdog.stop()
    }
  })

  it('does not double-count overlapping ticks while a stat call is still pending', async () => {
    const homeDir = path.resolve('/tmp/cordisx-watchdog-slow-home')
    const onIntegrityLost = vi.fn()
    let rejectStat: ((error: unknown) => void) | undefined
    let statCalls = 0
    const watchdog = startServiceOwnerWatchdog({
      homeDir,
      statPath: async () => {
        statCalls += 1
        await new Promise((_, reject) => {
          rejectStat = reject
        })
      },
      onIntegrityLost,
    })
    try {
      const first = watchdog.checkNow()
      const overlapping = watchdog.checkNow()
      expect(statCalls).toBe(1)
      rejectStat!(enoent(homeDir))
      await Promise.all([first, overlapping])
      expect(onIntegrityLost).not.toHaveBeenCalled()
    } finally {
      watchdog.stop()
    }
  })

  it('clears the timer cleanly when stopped and skips stdin/empty entry paths', async () => {
    expect(resolveServiceOwnerEntryPath(undefined)).toBeUndefined()
    expect(resolveServiceOwnerEntryPath('')).toBeUndefined()
    expect(resolveServiceOwnerEntryPath('   ')).toBeUndefined()
    expect(resolveServiceOwnerEntryPath('-')).toBeUndefined()
    expect(resolveServiceOwnerEntryPath('./packages/cli/dist/src/cli.js')).toBe(
      path.resolve('./packages/cli/dist/src/cli.js'),
    )

    const statPath = vi.fn(async () => {
      throw enoent('/tmp/missing')
    })
    const onIntegrityLost = vi.fn()
    const watchdog = startServiceOwnerWatchdog({
      homeDir: '/tmp/cordisx-watchdog-stop-home',
      entryPath: '-',
      statPath,
      onIntegrityLost,
    })
    watchdog.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS * 4)
    expect(statPath).not.toHaveBeenCalled()
    expect(onIntegrityLost).not.toHaveBeenCalled()
  })

  it('emits a structured diagnostic event before triggering shutdown when attached', async () => {
    const events: DiagnosticEvent[] = []
    const onShutdown = vi.fn()
    const missingHome = '/tmp/definitely-missing-cordisx-home-watchdog-test'
    const watchdog = withDiagnostics(
      { emit: event => events.push(event) },
      () =>
        attachServiceOwnerWatchdog(missingHome, onShutdown, '', {
          statPath: async targetPath => {
            throw enoent(targetPath)
          },
        }),
    )
    try {
      await vi.advanceTimersByTimeAsync(DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS * 2)
      expect(onShutdown).toHaveBeenCalledTimes(1)
      expect(events).toContainEqual({
        event: 'service-owner-watchdog-shutdown',
        reason: 'home-missing',
        target: 'home',
        consecutiveMisses: 2,
      })
    } finally {
      watchdog.stop()
    }
  })

  it('stops esbuild only when marked active and never eagerly loads it otherwise', async () => {
    const stop = vi.fn(async () => undefined)
    const loadStop = vi.fn(async () => stop)

    expect(isEsbuildActive()).toBe(false)
    await expect(stopEsbuildIfActive(loadStop)).resolves.toBe(false)
    expect(loadStop).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()

    markEsbuildActive()
    expect(isEsbuildActive()).toBe(true)
    await expect(stopEsbuildIfActive(loadStop)).resolves.toBe(true)
    expect(loadStop).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(isEsbuildActive()).toBe(false)

    // Calling again after stopping is a no-op.
    await expect(stopEsbuildIfActive(loadStop)).resolves.toBe(false)
    expect(loadStop).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('swallows esbuild stop errors safely without failing shutdown', async () => {
    markEsbuildActive()
    await expect(stopEsbuildIfActive(async () => {
      throw new Error('esbuild unavailable')
    })).resolves.toBe(false)
    expect(isEsbuildActive()).toBe(false)
  })
})
