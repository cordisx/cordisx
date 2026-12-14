import { type StandaloneBootstrapConfigV1, StandaloneRendererSource } from './standalone-renderer-source.js'
import {
  isValidHostChunkName,
  packStandaloneHostArchive,
  type StandaloneHostBundle,
  unpackStandaloneHostArchive,
} from './standalone-host-archive.js'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { build, type Metafile, type Plugin, transform } from 'esbuild'
import { createStandaloneMarketplaceTrustFilter } from './standalone-marketplace-trust.js'
import { createSlimShikiPlugin } from './slim-shiki-esbuild-plugin.js'

const HOST_ENTRY_VIRTUAL = 'virtual:cordisx-standalone-host-entry'
const HOST_CHUNK_PREFIX = '/api/renderer/host/'
const MAX_RUNTIME_BYTES = 64 * 1024 * 1024
const MAX_COMPOSED_LAUNCH_CACHE = 16

/** Cache only immutable Host code and deterministic launch transforms for this owner. */
export class StandaloneRuntimeBundleCache {
  private runtime:
    | { readonly path: string; readonly revision: string; readonly value: Promise<StandaloneHostBundle> }
    | undefined
  private readonly launchCache = new Map<string, string>()
  private closed = false

  constructor(private readonly development?: { readonly bundleDirectory: string; readonly revisionFile: string }) {
    if (development && (!path.isAbsolute(development.bundleDirectory) || !path.isAbsolute(development.revisionFile))) {
      throw new Error('standalone-runtime-bundle-unavailable')
    }
  }

  /** Start compiling immutable Host code without creating a renderer session. */
  async prewarm(runtimeImport: string): Promise<void> {
    if (!path.isAbsolute(runtimeImport)) throw new Error('standalone-runtime-bundle-unavailable')
    await this.sharedRuntime(runtimeImport)
    if (this.closed) throw new Error('standalone-runtime-bundle-unavailable')
  }

  /** Compile an immutable Host-only development candidate archive before publication. */
  async snapshot(runtimeImport: string): Promise<Buffer> {
    if (!path.isAbsolute(runtimeImport) || this.development) throw new Error('standalone-runtime-bundle-unavailable')
    const value = await this.sharedRuntime(runtimeImport)
    if (this.closed) throw new Error('standalone-runtime-bundle-unavailable')
    return value.archive
  }

  async compose(source: string, runtimeImport: string): Promise<string> {
    return (await this.composeParts(source, runtimeImport)).combined()
  }

  async composeParts(
    source: string,
    runtimeImport: string,
    bootstrapConfig?: StandaloneBootstrapConfigV1,
  ): Promise<StandaloneRendererSource> {
    const header = 'import { installCordisX, installCordisXComposition } from ' + JSON.stringify(runtimeImport)
    if (this.closed || !path.isAbsolute(runtimeImport) || !source.startsWith(header + '\n')) {
      throw new Error('standalone-runtime-bundle-unavailable')
    }
    const host = await this.sharedRuntime(runtimeImport)
    if (this.closed) throw new Error('standalone-runtime-bundle-unavailable')
    const entry = 'import { installCordisX, installCordisXComposition } from '
      + JSON.stringify(`${HOST_CHUNK_PREFIX}${host.digest}/${host.entry}`)
      + ';\n' + source.slice(header.length)
    const cachedLaunch = this.launchCache.get(entry)
    if (cachedLaunch !== undefined) {
      this.launchCache.delete(entry)
      this.launchCache.set(entry, cachedLaunch)
      return StandaloneRendererSource.fromHost(host, cachedLaunch, bootstrapConfig)
    }
    const composition = await transform(entry, {
      loader: 'ts',
      format: 'esm',
      target: ['chrome120'],
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: true,
      legalComments: 'none',
    })
    if (this.closed) throw new Error('standalone-runtime-bundle-unavailable')
    this.launchCache.set(entry, composition.code)
    while (this.launchCache.size > MAX_COMPOSED_LAUNCH_CACHE) {
      const oldest = this.launchCache.keys().next().value
      if (oldest === undefined) break
      this.launchCache.delete(oldest)
    }
    return StandaloneRendererSource.fromHost(host, composition.code, bootstrapConfig)
  }

  /** Return only the immutable Host-only ESM graph, never a launch composition. */
  async currentHost(): Promise<StandaloneHostBundle | undefined> {
    return this.closed ? undefined : await this.runtime?.value
  }

  close(): void {
    this.closed = true
    this.runtime = undefined
    this.launchCache.clear()
  }

  private async sharedRuntime(runtimeImport: string): Promise<StandaloneHostBundle> {
    if (this.closed || this.runtime && this.runtime.path !== runtimeImport) {
      throw new Error('standalone-runtime-bundle-unavailable')
    }
    const revision = this.development ? (await readFile(this.development.revisionFile, 'utf8')).trim() : ''
    if (this.closed || this.development && !/^[a-f0-9]{64}$/u.test(revision)) {
      throw new Error('standalone-runtime-bundle-unavailable')
    }
    if (this.runtime?.revision === revision) return this.runtime.value
    const previous = this.runtime
    const value = this.development ? this.readDevelopmentBundle(revision) : this.compile(runtimeImport)
    const current = { path: runtimeImport, revision, value }
    this.runtime = current
    void value.catch(() => {
      if (this.runtime === current) this.runtime = previous
    })
    return value
  }

  private async readDevelopmentBundle(revision: string): Promise<StandaloneHostBundle> {
    const value = await readFile(path.join(this.development!.bundleDirectory, `${revision}.js`))
    if (this.closed || value.byteLength > MAX_RUNTIME_BYTES) throw new Error('standalone-runtime-bundle-unavailable')
    try {
      return unpackStandaloneHostArchive(value, MAX_RUNTIME_BYTES)
    } catch {
      throw new Error('standalone-runtime-bundle-unavailable')
    }
  }

  private async compile(runtimeImport: string): Promise<StandaloneHostBundle> {
    const compiled = await compileStandaloneHostGraph(runtimeImport, false)
    if (this.closed) throw new Error('standalone-runtime-bundle-unavailable')
    return packStandaloneHostArchive(compiled.entry, compiled.chunks, MAX_RUNTIME_BYTES)
  }
}

export interface CompiledStandaloneHostGraphWithMetafile {
  readonly outdir: string
  readonly entry: string
  readonly chunks: ReadonlyMap<string, Uint8Array>
  readonly metafile: Metafile
}

export async function compileStandaloneHostBundleWithMetafile(
  runtimeImport: string,
): Promise<CompiledStandaloneHostGraphWithMetafile> {
  if (!path.isAbsolute(runtimeImport)) throw new Error('standalone-runtime-bundle-unavailable')
  const compiled = await compileStandaloneHostGraph(runtimeImport, true)
  return {
    outdir: compiled.outdir,
    entry: compiled.entry,
    chunks: compiled.chunks,
    metafile: compiled.metafile!,
  }
}

async function compileStandaloneHostGraph(
  runtimeImport: string,
  metafile: boolean,
): Promise<{
  readonly outdir: string
  readonly entry: string
  readonly chunks: Map<string, Uint8Array>
  readonly metafile: Metafile | undefined
}> {
  const extension = runtimeImport.endsWith('.ts') ? 'ts' : 'js'
  const renderer = path.dirname(runtimeImport)
  const trust = createStandaloneMarketplaceTrustFilter([
    path.join(renderer, 'marketplace-trust.' + extension),
    path.join(renderer, '..', 'permission-model-v4.' + extension),
  ])
  const hostEntryPlugin: Plugin = {
    name: 'cordisx-standalone-host-entry',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^virtual:cordisx-standalone-host-entry$/ }, () => ({
        path: 'host-entry.js',
        namespace: 'cordisx-standalone-host-entry',
      }))
      pluginBuild.onLoad({ filter: /.*/, namespace: 'cordisx-standalone-host-entry' }, () => ({
        contents: 'export { installCordisX, installCordisXComposition } from ' + JSON.stringify(runtimeImport),
        resolveDir: renderer,
        loader: 'js',
      }))
    },
  }
  const NON_STANDALONE_PURE_MODULE =
    /(?:^|\/)(?:install-model-provider-selector|native-permission-display|native-submission-readiness|native-model-availability-notice|adapter|adapter\/native-route-observer|DesktopWebManagerModal|desktop-web-manager-binding|host-probes|codex-desktop-agent-session-transport|playground-scenario-session-scope|playground-mock-agent-loop)\.(?:js|ts|tsx)$/
  const externalCssFilterPlugin: Plugin = {
    name: 'cordisx-standalone-external-css-filter',
    setup(pluginBuild) {
      // Mark side-effect-free Desktop/Playground modules so esbuild drops their
      // unreferenced subgraphs once `__CORDISX_STANDALONE_HOST_BUNDLE__` folds.
      pluginBuild.onResolve({ filter: NON_STANDALONE_PURE_MODULE }, async args => {
        if (args.pluginData === 'skip-standalone-pure') return undefined
        const resolved = await pluginBuild.resolve(args.path, {
          importer: args.importer,
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: 'skip-standalone-pure',
        })
        if (resolved.errors.length > 0) return undefined
        return { ...resolved, sideEffects: false }
      })
      // Split the heavy conversation renderer + Shikitor/Shiki grammar subgraph into an
      // on-demand async chunk in standalone `host-*.js`; `MountedConversation` already wraps
      // `<AgentConversationRenderer />` in `<React.Suspense>`.
      pluginBuild.onResolve({ filter: /\/host-ui\/conversation\/AgentConversationRenderer\.js$/ }, args => {
        if (args.pluginData === 'skip-lazy-conversation-renderer') return undefined
        if (!/agent-conversation-shell-mounted\.(?:js|ts|tsx)$/.test(args.importer)) return undefined
        return {
          path: args.path,
          namespace: 'cordisx-lazy-conversation-renderer',
          pluginData: { resolveDir: args.resolveDir },
        }
      })
      pluginBuild.onLoad({ filter: /.*/, namespace: 'cordisx-lazy-conversation-renderer' }, args => ({
        contents: [
          "import { lazy } from 'react'",
          'export const AgentConversationRenderer = lazy(async () => ({',
          `  default: (await import(${JSON.stringify(args.path)})).AgentConversationRenderer,`,
          '}))',
        ].join('\n'),
        resolveDir: (args.pluginData as { readonly resolveDir: string }).resolveDir,
        loader: 'js',
      }))
      // `/manager-host.css` already serves TDesign styles externally in standalone Web Manager;
      // strip side-effectful per-component `style/css.js` and `dist/tdesign.css` text imports
      // so code-splitting never emits a shared CSS string or empty 0-byte chunk.
      pluginBuild.onResolve({ filter: /(?:^|\/)style\/css\.js$/ }, args => {
        if (!args.importer.includes('tdesign-react')) return undefined
        return { path: path.resolve(args.resolveDir, args.path), sideEffects: false }
      })
      pluginBuild.onLoad(
        { filter: /node_modules[\\/]tdesign-react[\\/](?:dist[\\/]tdesign\.css|es[\\/].*[\\/]style[\\/]css\.js)$/ },
        args => ({
          contents: args.path.endsWith('.css') ? '' : 'export {}',
          loader: args.path.endsWith('.css') ? 'text' : 'js',
        }),
      )
    },
  }
  const outdir = path.join(renderer, '__cordisx_standalone_host_out__')
  const result = await build({
    entryPoints: { host: HOST_ENTRY_VIRTUAL },
    bundle: true,
    format: 'esm',
    splitting: true,
    metafile,
    outdir,
    entryNames: '[name]-[hash]',
    chunkNames: 'chunk-[hash]',
    platform: 'browser',
    target: ['chrome120'],
    sourcemap: false,
    // Select the same React runtime as the standalone document shell and drop
    // inline TDesign CSS because `/manager-host.css` already serves it.
    define: {
      'process.env.NODE_ENV': '"production"',
      __CORDISX_STANDALONE_EXTERNAL_STYLES__: 'true',
      __CX_STANDALONE__: 'true',
    },
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: true,
    legalComments: 'none',
    plugins: [hostEntryPlugin, externalCssFilterPlugin, createSlimShikiPlugin(), trust.plugin],
    loader: { '.svg': 'text', '.css': 'text', '.png': 'dataurl' },
    write: false,
    logLevel: 'silent',
  })
  if (!trust.applied() || result.warnings.length > 0 || result.outputFiles.length === 0) {
    throw new Error('standalone-runtime-bundle-unavailable')
  }
  const chunks = new Map<string, Uint8Array>()
  let entry: string | undefined
  for (const file of result.outputFiles) {
    const relative = path.relative(outdir, file.path)
    if (!isValidHostChunkName(relative) || chunks.has(relative)) {
      throw new Error('standalone-runtime-bundle-unavailable')
    }
    if (relative.startsWith('host-')) {
      if (entry !== undefined) throw new Error('standalone-runtime-bundle-unavailable')
      entry = relative
    }
    chunks.set(relative, file.contents)
  }
  if (entry === undefined) throw new Error('standalone-runtime-bundle-unavailable')
  return { outdir, entry, chunks, metafile: result.metafile }
}
