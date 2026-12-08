import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import path from 'node:path'

interface ManagedResourceMode {
  readonly path: `./${string}`
  readonly mode: 'data' | 'executable'
}

export function collectManagedResourceDirectories(resources: readonly ManagedResourceMode[]): ReadonlySet<string> {
  const directories = new Set<string>()
  for (const resource of resources) {
    let directory = path.posix.dirname(resource.path.slice(2))
    while (directory !== '.') {
      directories.add(directory)
      directory = path.posix.dirname(directory)
    }
  }
  return directories
}

async function ensureMode(file: string, mode: number, directory = false): Promise<void> {
  const stored = await lstat(file)
  if ((directory ? stored.isDirectory() : stored.isFile()) && (stored.mode & 0o7777) === mode) return
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (directory ? !info.isDirectory() : !info.isFile()) throw new Error('invalid managed resource mode target')
    if ((info.mode & 0o7777) !== mode) await handle.chmod(mode)
  } finally {
    await handle.close()
  }
}

export async function repairManagedServiceResourceModes(
  directory: string,
  resources: readonly ManagedResourceMode[],
): Promise<void> {
  if (process.platform === 'win32' || resources.length === 0) return
  await Promise.all([
    ensureMode(path.join(directory, 'managed-service-resources.json'), 0o444),
    ...resources.map(resource =>
      ensureMode(path.join(directory, resource.path.slice(2)), resource.mode === 'executable' ? 0o500 : 0o444)
    ),
    ...[...collectManagedResourceDirectories(resources)]
      .sort((left, right) => right.length - left.length)
      .map(relative => ensureMode(path.join(directory, relative), 0o555, true)),
  ])
  await ensureMode(directory, 0o555, true)
}
