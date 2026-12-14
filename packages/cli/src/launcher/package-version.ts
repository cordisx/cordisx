import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const versionCache = new Map<string, Promise<string>>()

export function resolveOwningPackageVersion(
  moduleUrl: string,
  packageName: string,
): Promise<string> {
  const key = `${moduleUrl}\0${packageName}`
  const cached = versionCache.get(key)
  if (cached !== undefined) return cached
  const pending = (async () => {
    let directory = path.dirname(fileURLToPath(moduleUrl))
    while (true) {
      const packagePath = path.join(directory, 'package.json')
      try {
        const manifest = JSON.parse(await readFile(packagePath, 'utf8')) as { name?: unknown; version?: unknown }
        if (manifest.name === packageName && typeof manifest.version === 'string') return manifest.version
      } catch {
        // Keep walking until the owning package manifest is found.
      }
      const parent = path.dirname(directory)
      if (parent === directory) throw new Error(`${packageName} package version could not be resolved`)
      directory = parent
    }
  })()
  versionCache.set(key, pending)
  void pending.catch(() => {
    if (versionCache.get(key) === pending) versionCache.delete(key)
  })
  return pending
}
