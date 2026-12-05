import { bundle as builtinAdapter } from '@cordisx/codex-adapter'
import { extractFile, listPackage } from '@electron/asar'
import { lstatSync } from 'node:fs'
import path from 'node:path'
import { initSync, parse } from 'es-module-lexer'
import { literal, parseNativeSource } from './native-source-structure.js'
import type { NativeScriptResource } from './native-submission-structure.js'
import { nativeChunkPaths } from '@cordisx/codex-adapter'

function nativeWebviewArchive(contents: string): string {
  const split = path.join(contents, 'Resources', 'webview.asar')
  try {
    // Newer Desktop builds split the webview from the main-process archive.
    // Never fall back from a present but invalid split archive to stale resources.
    if (!lstatSync(split).isFile()) throw new Error('Native resource discovery: webview archive is not a regular file')
    return split
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return path.join(contents, 'Resources', 'app.asar')
  }
}

/** Read installed resources without extracting, modifying, or launching the App. */
export function readNativeSubmissionResources(
  contents: string,
  resourceHints?: readonly (readonly string[])[],
): readonly NativeScriptResource[] {
  resourceHints ??= builtinAdapter.resourceHints
  const archive = nativeWebviewArchive(contents)
  const packageEntries = listPackage(archive, { isPack: false })
  const assets = new Set(
    packageEntries.filter(entry => /^\/webview\/assets\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9._-]+\.js$/u.test(entry)),
  )
  const entries = packageEntries.includes('/webview/index.html')
    ? [...extractFile(archive, 'webview/index.html').toString('utf8').matchAll(/<script\b[^>]*>/giu)]
      .flatMap(([tag]) => {
        const src = /\bsrc\s*=\s*(["'])(.*?)\1/iu.exec(tag)?.[2]
        if (!src || !/^\.?\/?assets\//u.test(src)) return []
        const entry = path.posix.resolve('/webview', src.startsWith('/') ? `.${src}` : src)
        return assets.has(entry) ? [entry] : []
      })
    : [...assets].filter(entry => /^\/webview\/assets\/app-(?:initial|primary|shared)-[^/]+\.js$/u.test(entry))
  if (entries.length === 0) throw new Error('Native resource discovery: no local application entry scripts')
  initSync()
  const discovered = new Set(entries)
  const resources: NativeScriptResource[] = []
  // Follow static and literal dynamic imports, regardless of how the bundler names chunks.
  for (const entry of discovered) {
    const source = extractFile(archive, entry.slice(1)).toString('utf8')
    // Only capability-bearing modules need the heavier syntax analysis. A dependency
    // graph can include unrelated tool/browser bundles with thousands of chunks.
    if (
      entries.includes(entry) || /^\/webview\/assets\/app-shared-[^/]+\.js$/u.test(entry)
      || resourceHints.some(keys => keys.every(key => source.includes(key)))
    ) {
      resources.push({ url: `app://-${entry.slice('/webview'.length)}`, source })
    }
    for (const chunk of nativeChunkPaths(source)) {
      const target = `/webview/${chunk}`
      if (assets.has(target)) discovered.add(target)
    }
    const [imports] = parse(source)
    for (const dependency of imports) {
      const expression = source.slice(dependency.s, dependency.e)
      const specifier = dependency.n ?? (dependency.d >= 0 && expression.startsWith('`') && !expression.includes('${')
        ? literal(parseNativeSource(`(${expression})`).body[0]?.expression)
        : undefined)
      if (typeof specifier !== 'string' || !specifier.startsWith('.')) continue
      const target = path.posix.resolve(path.posix.dirname(entry), specifier)
      if (!assets.has(target) || discovered.has(target)) continue
      discovered.add(target)
    }
  }
  return resources
}
