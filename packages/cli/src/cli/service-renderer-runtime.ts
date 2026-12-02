import { rendererRuntimeImport } from '../launcher/bundle.js'
import { StandaloneRuntimeBundleCache } from '../launcher/standalone-runtime-bundle.js'

/** Own the immutable Host runtime shared by this service's Manager sessions. */
export class ServiceRendererRuntime {
  protected readonly runtimeBundle = new StandaloneRuntimeBundleCache()

  /** Warm Host code after service readiness, without creating a browser session. */
  prewarmRuntime(): void {
    // A failed speculative build is discarded; the next request retries it.
    void Promise.resolve().then(async () => await this.runtimeBundle.prewarm(rendererRuntimeImport()))
      .catch(() => undefined)
  }
}
