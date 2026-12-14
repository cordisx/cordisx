import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { compressBrotliText } from '../packages/cli/src/cli/manager-bundle-encoding.js'
import { rendererRuntimeImport } from '../packages/cli/src/launcher/bundle.js'
import { compileStandaloneHostBundleWithMetafile } from '../packages/cli/src/launcher/standalone-runtime-bundle.js'
import { getManagerCollectionUnicodeTables } from '../packages/cli/src/renderer/manager-collection-unicode-17.generated.js'
import { normalizeManagerCollectionSearch } from '../packages/cli/src/renderer/manager-collection-normalization.js'
import { getRegisteredLazyManagerPageFiles } from '../packages/cli/src/renderer/manager/lazy-pages-registry.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MANAGER_PAGES_DIR = path.join(REPO_ROOT, 'packages/cli/src/renderer/manager/pages')

/**
 * Maximum allowed standalone Web Manager `host-*.js` entry chunk size.
 * Baseline before Wave 2 Track B: 5,573.1 KiB raw / 1,290.1 KiB Brotli-6.
 * Slimmed baseline: ~1,710 KiB raw / ~401 KiB Brotli-6.
 */
const MAX_HOST_ENTRY_RAW_BYTES = 1_950 * 1024
const MAX_HOST_ENTRY_BROTLI_BYTES = 460 * 1024

/**
 * Maximum allowed total initial synchronous JS graph (`host-*.js` + every
 * transitive non-dynamic `import` chunk, including `react-dom`).
 * Baseline before Wave 2 Track B: 5,769.0 KiB raw / 1,347.9 KiB Brotli-6.
 * Slimmed baseline: ~3,413 KiB raw / ~831 KiB Brotli-6.
 */
const MAX_INITIAL_SYNC_GRAPH_RAW_BYTES = 3_800 * 1024
const MAX_INITIAL_SYNC_GRAPH_BROTLI_BYTES = 920 * 1024

/**
 * Heavy subsystems that must remain lazy-loaded or externally served and
 * contribute 0 bytes to the initial synchronous Web Manager JS graph.
 */
const FORBIDDEN_INITIAL_SYNC_SUBSTRINGS = [
  'node_modules/react-markdown/',
  'node_modules/rehype-raw/',
  'node_modules/rehype-sanitize/',
  'node_modules/parse5/',
  'node_modules/@shikitor/core/',
  'node_modules/@shikijs/',
  'node_modules/oniguruma-to-es/',
  'node_modules/@oneworks/avatar-react/dist/renderer.js',
  'node_modules/@oneworks/avatar-react/dist/chunks/',
  'node_modules/sortablejs/',
  'node_modules/tdesign-react/dist/tdesign.css',
  'packages/cli/src/renderer/host-ui/conversation/AgentConversationRenderer',
  'packages/cli/src/renderer/host-ui/conversation/styles',
] as const

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB (${bytes} B)`
}

function normalizePosix(filePath: string): string {
  return filePath.split(path.sep).join('/')
}

function formatTopContributors(
  inputsByPath: ReadonlyMap<string, number>,
  limit = 15,
): string {
  return [...inputsByPath.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, limit)
    .map(([inputPath, bytes], index) => `${String(index + 1).padStart(2, ' ')}. ${formatKiB(bytes)} — ${inputPath}`)
    .join('\n')
}

describe('standalone Web Manager host-*.js bundle budget & lazy-page governance', () => {
  it(
    'enforces raw + Brotli budgets, lazy-only Settings pages, and zero-bloat initial sync chunks',
    async () => {
      const compiled = await compileStandaloneHostBundleWithMetafile(rendererRuntimeImport())
      const { entry, chunks, metafile, outdir } = compiled
      const entryBytes = chunks.get(entry)
      expect(entryBytes).toBeDefined()

      const outdirRelative = normalizePosix(path.relative(REPO_ROOT, outdir))
      const entryMetaKey = `${outdirRelative}/${entry}`
      expect(metafile.outputs[entryMetaKey]).toBeDefined()

      // Walk the static synchronous ESM import graph reachable from `host-*.js`
      // (ignoring `dynamic-import` edges, which load lazily on demand).
      const syncMetaKeys = new Set<string>()
      const queue = [entryMetaKey]
      while (queue.length > 0) {
        const current = queue.shift()!
        if (syncMetaKeys.has(current)) continue
        const output = metafile.outputs[current]
        if (!output) continue
        syncMetaKeys.add(current)
        for (const imported of output.imports) {
          if (imported.kind !== 'dynamic-import' && !imported.external) {
            queue.push(imported.path)
          }
        }
      }

      const entryInputs = new Map<string, number>()
      for (const [inputPath, info] of Object.entries(metafile.outputs[entryMetaKey]!.inputs)) {
        if (info.bytesInOutput > 0) entryInputs.set(normalizePosix(inputPath), info.bytesInOutput)
      }

      const syncInputs = new Map<string, number>()
      const lazyInputs = new Map<string, number>()
      let syncRawBytes = 0
      let syncBrotliBytes = 0

      for (const [outputKey, outputMeta] of Object.entries(metafile.outputs)) {
        const chunkName = path.posix.basename(outputKey)
        const rawChunk = chunks.get(chunkName)
        expect(rawChunk).toBeDefined()
        const isSync = syncMetaKeys.has(outputKey)
        if (isSync) {
          syncRawBytes += rawChunk!.byteLength
          const brotli = await compressBrotliText(Buffer.from(rawChunk!))
          syncBrotliBytes += brotli.byteLength
        }
        const targetMap = isSync ? syncInputs : lazyInputs
        for (const [inputPath, info] of Object.entries(outputMeta.inputs)) {
          if (info.bytesInOutput <= 0) continue
          const normalized = normalizePosix(inputPath)
          targetMap.set(normalized, (targetMap.get(normalized) ?? 0) + info.bytesInOutput)
        }
      }

      const entryRawBytes = entryBytes!.byteLength
      const entryBrotliBytes = (await compressBrotliText(Buffer.from(entryBytes!))).byteLength
      const entryCulprits = formatTopContributors(entryInputs)
      const syncCulprits = formatTopContributors(syncInputs)

      expect(
        entryRawBytes,
        `Standalone entry ${entry} raw size ${formatKiB(entryRawBytes)} exceeded budget ${
          formatKiB(MAX_HOST_ENTRY_RAW_BYTES)
        }.\nTop contributors in ${entry}:\n${entryCulprits}`,
      ).toBeLessThanOrEqual(MAX_HOST_ENTRY_RAW_BYTES)

      expect(
        entryBrotliBytes,
        `Standalone entry ${entry} Brotli-6 size ${formatKiB(entryBrotliBytes)} exceeded budget ${
          formatKiB(MAX_HOST_ENTRY_BROTLI_BYTES)
        }.\nTop contributors in ${entry}:\n${entryCulprits}`,
      ).toBeLessThanOrEqual(MAX_HOST_ENTRY_BROTLI_BYTES)

      expect(
        syncRawBytes,
        `Initial synchronous JS graph raw size ${formatKiB(syncRawBytes)} exceeded budget ${
          formatKiB(MAX_INITIAL_SYNC_GRAPH_RAW_BYTES)
        }.\nTop contributors in initial sync graph:\n${syncCulprits}`,
      ).toBeLessThanOrEqual(MAX_INITIAL_SYNC_GRAPH_RAW_BYTES)

      expect(
        syncBrotliBytes,
        `Initial synchronous JS graph Brotli-6 size ${formatKiB(syncBrotliBytes)} exceeded budget ${
          formatKiB(MAX_INITIAL_SYNC_GRAPH_BROTLI_BYTES)
        }.\nTop contributors in initial sync graph:\n${syncCulprits}`,
      ).toBeLessThanOrEqual(MAX_INITIAL_SYNC_GRAPH_BROTLI_BYTES)

      // Keep synchronous chunk fanout well below manager-resource-worker's 256 concurrent request ceiling.
      expect(syncMetaKeys.size).toBeLessThan(128)

      // Structural Lazy-Only Settings Pages Governance:
      // 1. Every file registered in `MANAGER_LAZY_PAGES` must exist on disk and emit ONLY into lazy chunks.
      const diskPageFiles = new Set(
        readdirSync(MANAGER_PAGES_DIR).filter(file => file.endsWith('.tsx')),
      )
      const registeredLazyPages = getRegisteredLazyManagerPageFiles()
      expect(registeredLazyPages.size).toBeGreaterThanOrEqual(20)
      for (const pageFile of registeredLazyPages) {
        expect(
          diskPageFiles.has(pageFile),
          `Registered lazy page "${pageFile}" does not exist in packages/cli/src/renderer/manager/pages/`,
        ).toBe(true)
        const stem = `renderer/manager/pages/${pageFile.replace(/\.tsx$/u, '')}`
        const leakedSync = [...syncInputs.keys()].filter(key => key.includes(`${stem}.`))
        expect(
          leakedSync,
          `Lazy Manager page "${pageFile}" leaked into the initial synchronous Host bundle: ${leakedSync.join(', ')}`,
        ).toEqual([])
        const foundLazy = [...lazyInputs.keys()].some(key => key.includes(`${stem}.`))
        expect(
          foundLazy,
          `Registered lazy Manager page "${pageFile}" was missing from lazy output chunks`,
        ).toBe(true)
      }

      // 2. Dynamic directory scan: NO file anywhere under `renderer/manager/pages/**`
      //    other than `ManagerContentPage` may appear in `host-*.js` or any initial sync chunk.
      const leakedPageModules = [...syncInputs.keys()].filter(inputPath =>
        inputPath.includes('renderer/manager/pages/')
        && !/renderer\/manager\/pages\/ManagerContentPage\.(?:ts|tsx|js|jsx)$/u.test(inputPath)
      )
      expect(
        leakedPageModules,
        `Non-initial Manager page modules leaked into synchronous startup JS (register routed pages via defineLazyManagerPage in lazy-pages-registry.tsx):\n${
          leakedPageModules.join('\n')
        }`,
      ).toEqual([])

      // 3. Every top-level `*Page.tsx` on disk that is bundled anywhere in the Host graph
      //    (excluding `ManagerContentPage.tsx`) MUST be registered in `defineLazyManagerPage`.
      for (const diskFile of diskPageFiles) {
        if (diskFile === 'ManagerContentPage.tsx' || !diskFile.endsWith('Page.tsx')) continue
        const stem = `renderer/manager/pages/${diskFile.replace(/\.tsx$/u, '')}.`
        const bundledAnywhere = [...syncInputs.keys(), ...lazyInputs.keys()].some(key => key.includes(stem))
        if (bundledAnywhere) {
          expect(
            registeredLazyPages.has(diskFile),
            `Top-level Manager page "${diskFile}" is bundled in the Host graph but not registered via defineLazyManagerPage in lazy-pages-registry.tsx`,
          ).toBe(true)
        }
      }

      // 4. Heavy split-out libraries must contribute 0 bytes to the initial synchronous JS graph.
      for (const forbidden of FORBIDDEN_INITIAL_SYNC_SUBSTRINGS) {
        const offenders = [...syncInputs.entries()]
          .filter(([inputPath]) => inputPath.includes(forbidden))
          .map(([inputPath, bytes]) => `${inputPath} (${formatKiB(bytes)})`)
        expect(
          offenders,
          `Forbidden heavy dependency "${forbidden}" leaked back into the initial synchronous Host bundle:\n${
            offenders.join('\n')
          }`,
        ).toEqual([])
      }
    },
    45_000,
  )

  it('hydrates compact range-encoded Unicode 17 NFKC_Casefold and canonical tables losslessly', () => {
    const tables = getManagerCollectionUnicodeTables()
    expect(tables.nfkcCasefoldMappings.size).toBeGreaterThan(8_000)
    expect(tables.canonicalCombiningClasses.size).toBeGreaterThan(800)
    expect(tables.canonicalDecompositions.size).toBeGreaterThan(1_900)
    expect(tables.canonicalCompositions.size).toBeGreaterThan(900)
    expect(normalizeManagerCollectionSearch('Straße')).toBe('strasse')
    expect(normalizeManagerCollectionSearch('Kelvin')).toBe('kelvin')
    expect(normalizeManagerCollectionSearch(' Cordis\u{E0100}X\u200B  Models ')).toBe('cordisx models')
  })
})
