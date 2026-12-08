import { StandaloneRendererSource } from './standalone-renderer-source.js'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { build, transform } from 'esbuild'
import { createStandaloneMarketplaceTrustFilter } from './standalone-marketplace-trust.js'

const RUNTIME_NAME = '__cordisxStandaloneHostCore'
const MAX_RUNTIME_BYTES = 64 * 1024 * 1024

/** Cache only immutable Host code for this owner. Per-renderer composition never enters the cache. */
export class StandaloneRuntimeBundleCache {
  private runtime: { readonly path: string; readonly revision: string; readonly value: Promise<string> } | undefined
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

  /** Compile an immutable Host-only development candidate before publication. */
  async snapshot(runtimeImport: string): Promise<string> {
    if (!path.isAbsolute(runtimeImport) || this.development) throw new Error('standalone-runtime-bundle-unavailable')
    const value = await this.sharedRuntime(runtimeImport)
    if (this.closed) throw new Error('standalone-runtime-bundle-unavailable')
    return value
  }

  async compose(source: string, runtimeImport: string): Promise<string> {
    return (await this.composeParts(source, runtimeImport)).combined()
  }

  async composeParts(source: string, runtimeImport: string): Promise<StandaloneRendererSource> {
    const header = 'import { installCordisX, installCordisXComposition } from ' + JSON.stringify(runtimeImport)
    if (this.closed || !path.isAbsolute(runtimeImport) || !source.startsWith(header + '\n')) {
      throw new Error('standalone-runtime-bundle-unavailable')
    }
    const entry = 'const { installCordisX, installCordisXComposition } = ' + RUNTIME_NAME + ';\n'
      + source.slice(header.length)
    const [runtime, composition] = await Promise.all([
      this.sharedRuntime(runtimeImport),
      transform(entry, {
        loader: 'ts',
        format: 'esm',
        target: ['chrome120'],
        minifyWhitespace: true,
        minifySyntax: true,
        minifyIdentifiers: false,
        legalComments: 'inline',
      }),
    ])
    if (this.closed) throw new Error('standalone-runtime-bundle-unavailable')
    return new StandaloneRendererSource(runtime, '\n' + composition.code)
  }

  /** Return only the immutable Host-only output, never a launch composition. */
  async currentCode(): Promise<string | undefined> {
    return this.closed ? undefined : await this.runtime?.value
  }

  close(): void {
    this.closed = true
    this.runtime = undefined
  }

  private async sharedRuntime(runtimeImport: string): Promise<string> {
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

  private async readDevelopmentBundle(revision: string): Promise<string> {
    const value = await readFile(path.join(this.development!.bundleDirectory, `${revision}.js`))
    if (this.closed || value.byteLength > MAX_RUNTIME_BYTES) throw new Error('standalone-runtime-bundle-unavailable')
    return value.toString('utf8')
  }

  private async compile(runtimeImport: string): Promise<string> {
    const extension = runtimeImport.endsWith('.ts') ? 'ts' : 'js'
    const renderer = path.dirname(runtimeImport)
    const trust = createStandaloneMarketplaceTrustFilter([
      path.join(renderer, 'marketplace-trust.' + extension),
      path.join(renderer, '..', 'permission-model-v4.' + extension),
    ])
    const result = await build({
      stdin: {
        contents: 'export { installCordisX, installCordisXComposition } from ' + JSON.stringify(runtimeImport),
        resolveDir: renderer,
        sourcefile: 'cordisx-standalone-runtime.js',
      },
      bundle: true,
      format: 'iife',
      globalName: RUNTIME_NAME,
      platform: 'browser',
      target: ['chrome120'],
      sourcemap: false,
      // Select the same React runtime as the standalone document shell.
      define: { 'process.env.NODE_ENV': '"production"' },
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
      legalComments: 'inline',
      plugins: [trust.plugin],
      loader: { '.svg': 'text', '.css': 'text', '.png': 'dataurl' },
      write: false,
      logLevel: 'silent',
    })
    const output = result.outputFiles[0]
    if (
      !trust.applied() || result.warnings.length > 0 || !output || output.contents.byteLength > MAX_RUNTIME_BYTES
      || this.closed
    ) {
      throw new Error('standalone-runtime-bundle-unavailable')
    }
    return output.text
  }
}
