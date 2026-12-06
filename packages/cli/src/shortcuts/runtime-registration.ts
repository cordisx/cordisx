import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CordisXDataMode } from '../cli/parse.js'
import { shortcutKey, type ShortcutRuntime, validRecord } from './model.js'
import { captureShortcutRuntime, rollbackShortcutRuntime } from './runtime-history.js'
import { inspectBundle, nativeOperation } from './native.js'
import { entryLock, isMissing, readPrivateJson, writePrivateJson } from './store.js'

function installationPath(relative: string): string {
  return fileURLToPath(new URL(relative, import.meta.url))
}

async function runtimeRegistration(registry: string) {
  const root = await realpath(installationPath('../../..'))
  if (root.includes(`${path.sep}_npx${path.sep}`)) {
    throw new Error('Install CordisX in a stable location before refreshing a shortcut')
  }
  const key = createHash('sha256').update(root).digest('hex').slice(0, 16)
  const runtime: ShortcutRuntime = {
    schemaVersion: 1,
    node: await realpath(process.execPath),
    cli: installationPath('../cli.js'),
    entryScript: installationPath('../cli/shortcut-entry.js'),
  }
  return { file: path.join(registry, `runtime-${key}.json`), runtime }
}

export async function writeShortcutRuntime(registry: string): Promise<string> {
  const { file, runtime } = await runtimeRegistration(registry)
  await writePrivateJson(file, runtime)
  return file
}

/** Rebind only an existing, identity-checked shortcut, independently of Dock appearance and the running App. */
export async function refreshShortcutRuntime(input: {
  home: string
  appId: string
  profileId: string
  dataMode: CordisXDataMode
  registry: string
  restorePrevious?: boolean
  current?: () => Promise<boolean>
}): Promise<'missing' | 'current' | 'updated' | 'restored' | 'stale'> {
  const home = await realpath(input.home)
  const id = shortcutKey(home, input.appId, input.profileId, input.dataMode)
  const file = path.join(input.registry, `${id}.json`)
  try {
    await readPrivateJson(file)
  } catch (error) {
    if (isMissing(error)) return 'missing'
    throw error
  }
  const directory = await lstat(input.registry)
  if (
    !directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.()
    || (directory.mode & 0o077) !== 0
  ) {
    throw new Error('Unsafe shortcut registry')
  }
  const release = await entryLock(file)
  try {
    const record = await readPrivateJson(file)
    if (
      !validRecord(record) || record.entryId !== id || record.cordisxHome !== home || record.appId !== input.appId
      || record.profileId !== input.profileId || record.dataMode !== input.dataMode
    ) throw new Error('Shortcut record does not match the selected profile')
    const bundle = await nativeOperation<{ path: string }>({ operation: 'resolve', bookmark: record.bookmark })
    if (bundle.path.split(path.sep).some(part => part === '.Trash' || part === '.Trashes')) {
      throw new Error('Shortcut is in Trash; restore it before updating')
    }
    const identity = await inspectBundle(bundle.path)
    if (identity.entryId !== id || identity.recordPath !== file) throw new Error('Shortcut bundle identity changed')
    if (input.restorePrevious) {
      const runtimePath = await rollbackShortcutRuntime(input.registry, record)
      const { previousRuntime: _previous, ...saved } = record
      await writePrivateJson(file, { ...saved, runtimePath })
      return 'restored'
    }
    const { file: runtimePath, runtime } = await runtimeRegistration(input.registry)
    if (record.runtimePath === runtimePath) {
      const existing = await readPrivateJson(runtimePath).catch(error => {
        if (isMissing(error)) return undefined
        throw error
      }) as ShortcutRuntime | undefined
      if (
        existing?.schemaVersion === 1 && existing.node === runtime.node && existing.cli === runtime.cli
        && existing.entryScript === runtime.entryScript
      ) return 'current'
    }
    if (input.current && !await input.current()) return 'stale'
    await writePrivateJson(runtimePath, runtime)
    const previousRuntime = await captureShortcutRuntime(input.registry, record, runtimePath)
    if (input.current && !await input.current()) return 'stale'
    await writePrivateJson(file, { ...record, runtimePath, previousRuntime })
    return 'updated'
  } finally {
    await release()
  }
}
