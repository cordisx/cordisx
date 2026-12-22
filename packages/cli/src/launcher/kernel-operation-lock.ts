import { spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'

export class KernelOperationBusyError extends Error {}

export interface KernelLockBackend {
  readonly command: string
  readonly args: readonly string[]
}

export function kernelOperationLockSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || platform === 'linux' || platform === 'android'
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveKernelLockBackend(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isExecutable: (candidate: string) => boolean = isExecutableFile,
): KernelLockBackend {
  if (platform === 'darwin') {
    return { command: '/usr/bin/lockf', args: ['-s', '-t', '0', '3'] }
  }
  if (platform === 'linux' || platform === 'android') {
    const args = ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3']
    const prefix = env.PREFIX?.trim()
    if (prefix && path.posix.isAbsolute(prefix)) {
      const prefixFlock = path.posix.join(prefix, 'bin', 'flock')
      if (isExecutable(prefixFlock)) {
        return { command: prefixFlock, args }
      }
    }
    if (isExecutable('/usr/bin/flock')) {
      return { command: '/usr/bin/flock', args }
    }
    return { command: 'flock', args }
  }
  throw new Error(`CordisX operation locking is unsupported on ${platform}: no kernel lock backend`)
}

/** The pathname must remain stable: never unlink or rename a kernel mutex. */
export async function acquireKernelOperationLock(mutex: string): Promise<() => Promise<void>> {
  const { command, args } = resolveKernelLockBackend()
  const handle = await open(mutex, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    await handle.chmod(0o600)
    const locked = spawnSync(command, [...args], {
      stdio: ['ignore', 'ignore', 'pipe', handle.fd],
      encoding: 'utf8',
    })
    if (locked.error !== undefined) throw locked.error
    if (locked.status === 75) throw new KernelOperationBusyError('another CordisX operation is already in progress')
    if (locked.status !== 0) {
      throw new Error(
        `failed to acquire CordisX operation lock (${
          locked.status ?? locked.signal ?? 'unknown'
        }): ${locked.stderr.trim()}`,
      )
    }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    await handle.close()
  }
}
