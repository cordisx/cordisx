import { createHash } from 'node:crypto'
import { access, realpath } from 'node:fs/promises'
import path from 'node:path'
import { type ShortcutRecord, type ShortcutRuntime } from './model.js'
import { isMissing, readPrivateJson } from './store.js'

/** Only a private descriptor from this registry can become a rollback target. */
async function previousDescriptor(registry: string, file: string): Promise<ShortcutRuntime | undefined> {
  if (
    typeof file !== 'string' || path.dirname(file) !== registry
    || !/^runtime-[0-9a-f]{16}\.json$/u.test(path.basename(file))
  ) return
  const v = await readPrivateJson(file).catch(error => {
    if (isMissing(error)) return undefined
    throw error
  }) as Partial<ShortcutRuntime> | undefined
  if (
    v?.schemaVersion !== 1 || typeof v.node !== 'string' || !path.isAbsolute(v.node)
    || typeof v.cli !== 'string' || !path.isAbsolute(v.cli) || path.basename(v.cli) !== 'cli.js'
    || v.entryScript !== path.join(path.dirname(v.cli), 'cli', 'shortcut-entry.js')
  ) return
  const packageRoot = path.resolve(path.dirname(v.cli), '../..')
  const key = createHash('sha256').update(packageRoot).digest('hex').slice(0, 16)
  if (path.basename(file) !== `runtime-${key}.json`) return
  return { schemaVersion: 1, node: v.node, cli: v.cli, entryScript: v.entryScript }
}

function digest(r: ShortcutRuntime) {
  return createHash('sha256').update(JSON.stringify([r.node, r.cli, r.entryScript])).digest('hex')
}

export async function captureShortcutRuntime(
  registry: string,
  record: ShortcutRecord | undefined,
  selected: string,
): Promise<ShortcutRecord['previousRuntime']> {
  if (!record || record.runtimePath === selected) return record?.previousRuntime
  const previous = await previousDescriptor(registry, record.runtimePath)
  if (previous) return { path: record.runtimePath, digest: digest(previous), replacedBy: selected }
}

export async function rollbackShortcutRuntime(registry: string, record: ShortcutRecord): Promise<string> {
  const saved = record.previousRuntime
  if (!saved || saved.replacedBy !== record.runtimePath) throw new Error('No previous runtime for this shortcut')
  const runtime = await previousDescriptor(registry, saved.path)
  if (!runtime || digest(runtime) !== saved.digest) throw new Error('The saved shortcut runtime has changed')
  await Promise.all([access(runtime.node), access(runtime.cli), access(runtime.entryScript)])
  if (await realpath(runtime.cli) !== runtime.cli) throw new Error('The saved shortcut installation has moved')
  return saved.path
}
