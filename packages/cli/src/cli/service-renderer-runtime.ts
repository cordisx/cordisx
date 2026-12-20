import type { StandaloneRendererSource } from '../launcher/standalone-renderer-source.js'
import { ManagerHostCodeEncoder } from './manager-shared-renderer-code.js'
import { rendererRuntimeImport } from '../launcher/bundle.js'
import { StandaloneRuntimeBundleCache } from '../launcher/standalone-runtime-bundle.js'
import { markEsbuildActive } from './service-owner-watchdog.js'

/** Own the immutable Host runtime shared by this service's Manager sessions. */
export class ServiceRendererRuntime {
  private readonly developmentBundles = process.env.CORDISX_WEB_DEV_BUNDLE_DIR
  private readonly developmentRevision = process.env.CORDISX_WEB_DEV_REVISION
  protected readonly runtimeBundle = new StandaloneRuntimeBundleCache(
    this.developmentBundles && this.developmentRevision
      ? { bundleDirectory: this.developmentBundles, revisionFile: this.developmentRevision }
      : undefined,
  )

  private readonly encoder = new ManagerHostCodeEncoder()

  protected async encodeComposition(bundle: StandaloneRendererSource, knownDigest?: string) {
    return await this.encoder.encodeSource(bundle, knownDigest)
  }

  /** Warm Host code after service readiness, without creating a browser session. */
  prewarmRuntime(): void {
    // A failed speculative build is discarded; the next request retries it.
    if (!(this.developmentBundles && this.developmentRevision)) markEsbuildActive()
    void Promise.resolve().then(async () => await this.runtimeBundle.prewarm(rendererRuntimeImport()))
      .then(async () => {
        const host = await this.runtimeBundle.currentHost()
        if (host !== undefined) await this.encoder.warmHost(host)
      }).catch(() => undefined)
  }
}
