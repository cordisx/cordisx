import { installSharedReactRuntime } from './react-runtime.js'
import {
  CordisXInternalRendererBootstrap,
  CordisXRuntimeHandle,
  CordisXRuntimeMetadata,
  CordisXStartOptions,
  RuntimeBrowserPlugin,
} from './runtime-shared.js'
import { start } from './runtime-start.js'
import { prepareNativePermissionBootstrap } from './native-permission-bootstrap.js'
import {
  type CertifiedPermissionDocumentChannel,
  createCertifiedPermissionDocumentChannel,
} from './certified-permission-channel.js'

function preopenCertifiedPermissionChannel(
  metadata: CordisXRuntimeMetadata,
): CertifiedPermissionDocumentChannel | undefined {
  if (
    metadata.certifiedPermissionChannelToken === undefined || metadata.generation === undefined
    || typeof window === 'undefined' || window.top !== window
  ) return undefined
  return createCertifiedPermissionDocumentChannel({
    token: metadata.certifiedPermissionChannelToken,
    profileId: metadata.profileId,
    runtimeGeneration: metadata.generation,
    sink: { replaceCertifiedPermissionSnapshot() {}, clearCertifiedPermissionSnapshot() {} },
  })
}

export function prepareCordisXViteReactRuntime(document: Document, externalStyles = false): () => void {
  const runtime = globalThis.__cordisxSharedReactRuntime ?? installSharedReactRuntime(document, { externalStyles })
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (globalThis.__cordisxSharedReactRuntime === runtime) runtime.dispose()
  }
}

function assertRequestedGeneration(metadata: CordisXRuntimeMetadata): void {
  if (
    metadata.generation !== undefined
    && globalThis.__cordisxRequestedGeneration !== metadata.generation
  ) {
    throw new Error('CordisX bootstrap generation was superseded')
  }
}

async function waitForRendererDocument(document: Document, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (document.documentElement !== null && document.head !== null && document.body !== null) return
  await new Promise<void>((resolve, reject) => {
    let observer: MutationObserver | undefined
    const cleanup = (): void => {
      document.removeEventListener('readystatechange', ready)
      document.removeEventListener('DOMContentLoaded', ready)
      signal?.removeEventListener('abort', abort)
      observer?.disconnect()
    }
    const abort = (): void => {
      cleanup()
      reject(signal?.reason)
    }
    const ready = (): void => {
      if (document.documentElement === null || document.head === null || document.body === null) return
      cleanup()
      resolve()
    }
    document.addEventListener('readystatechange', ready)
    document.addEventListener('DOMContentLoaded', ready)
    signal?.addEventListener('abort', abort, { once: true })
    const Observer = document.defaultView?.MutationObserver
    if (Observer !== undefined) {
      observer = new Observer(ready)
      observer.observe(document, { childList: true, subtree: true })
    }
    queueMicrotask(ready)
  })
}

function serializeCordisXBoot(
  metadata: CordisXRuntimeMetadata,
  operation: () => Promise<CordisXRuntimeHandle>,
  signal?: AbortSignal,
): Promise<CordisXRuntimeHandle> {
  signal?.throwIfAborted()
  if (
    metadata.generation !== undefined
    && globalThis.__cordisxBootGeneration === metadata.generation
    && globalThis.__cordisxBoot !== undefined
  ) return globalThis.__cordisxBoot
  globalThis.__cordisxRequestedGeneration = metadata.generation
  const previous = globalThis.__cordisxBoot ?? Promise.resolve(undefined)
  const next = previous.catch(() => undefined).then(async () => {
    // All scripts registered for this new document get one task to publish
    // their requested generation. A stale CDP registration therefore cannot
    // activate old plugin code before the newest registration supersedes it.
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    await waitForRendererDocument(document, signal)
    signal?.throwIfAborted()
    assertRequestedGeneration(metadata)
    return await operation()
  })
  globalThis.__cordisxBootGeneration = metadata.generation
  globalThis.__cordisxBoot = next
  void next.catch(() => {
    if (globalThis.__cordisxBoot !== next) return
    globalThis.__cordisxBoot = undefined
    globalThis.__cordisxBootGeneration = undefined
    if (globalThis.__cordisxRequestedGeneration === metadata.generation) {
      globalThis.__cordisxRequestedGeneration = undefined
    }
  })
  return next
}

export function installCordisX(
  plugins: readonly RuntimeBrowserPlugin[],
  metadata: CordisXRuntimeMetadata,
  internalBootstrap?: CordisXInternalRendererBootstrap,
  signal?: AbortSignal,
  options: Readonly<{ certifiedPermissionChannel?: CordisXStartOptions['certifiedPermissionChannel'] }> = {},
): Promise<CordisXRuntimeHandle> {
  return serializeCordisXBoot(
    metadata,
    async () => {
      await globalThis.__cordisxRuntime?.dispose()
      const preopenedChannel = options.certifiedPermissionChannel ?? preopenCertifiedPermissionChannel(metadata)
      let handedOffChannel = false
      const prepared = await prepareNativePermissionBootstrap(metadata, signal).catch(error => {
        if (options.certifiedPermissionChannel === undefined) preopenedChannel?.dispose()
        throw error
      })
      try {
        handedOffChannel = true
        return await start(plugins, prepared, internalBootstrap, {
          previousRuntimeDisposed: true,
          signal,
          ...(preopenedChannel === undefined ? {} : { certifiedPermissionChannel: preopenedChannel }),
        })
      } catch (error) {
        if (!handedOffChannel && options.certifiedPermissionChannel === undefined) preopenedChannel?.dispose()
        if (metadata.nativeOwnerPermissionReview) prepared.standalonePermissionSigner?.close()
        throw error
      }
    },
    signal,
  )
}

export function installCordisXComposition(
  loadPlugins: () => Promise<readonly RuntimeBrowserPlugin[]>,
  metadata: CordisXRuntimeMetadata,
  publish: () => void,
  retire: () => void,
  internalBootstrap?: CordisXInternalRendererBootstrap,
  signal?: AbortSignal,
): Promise<CordisXRuntimeHandle> {
  return serializeCordisXBoot(metadata, async () => {
    let disposeSharedReactRuntime: (() => void) | undefined
    let runtime: CordisXRuntimeHandle | undefined
    let prepared: CordisXRuntimeMetadata | undefined
    let preopenedChannel: CertifiedPermissionDocumentChannel | undefined
    let handedOffChannel = false
    try {
      await globalThis.__cordisxRuntime?.dispose()
      signal?.throwIfAborted()
      preopenedChannel = preopenCertifiedPermissionChannel(metadata)
      prepared = await prepareNativePermissionBootstrap(metadata, signal)
      const preparedSharedReactRuntimeDisposer = prepareCordisXViteReactRuntime(
        document,
        metadata.hostKind === 'standalone',
      )
      disposeSharedReactRuntime = preparedSharedReactRuntimeDisposer
      const plugins = await loadPlugins()
      signal?.throwIfAborted()
      assertRequestedGeneration(metadata)
      handedOffChannel = true
      runtime = await start(plugins, prepared, internalBootstrap, {
        previousRuntimeDisposed: true,
        disposePreparedSharedReactRuntime: preparedSharedReactRuntimeDisposer,
        signal,
        ...(preopenedChannel === undefined ? {} : { certifiedPermissionChannel: preopenedChannel }),
      })
      signal?.throwIfAborted()
      publish()
      return runtime
    } catch (error) {
      if (!handedOffChannel) preopenedChannel?.dispose()
      if (metadata.nativeOwnerPermissionReview) prepared?.standalonePermissionSigner?.close()
      try {
        retire()
      } catch (cleanupError) {
        console.error('[cordisx] failed to retire a failed composition graph', cleanupError)
      }
      if (runtime !== undefined) {
        await runtime.dispose().catch(cleanupError => {
          console.error('[cordisx] failed to dispose a failed composition runtime', cleanupError)
        })
        if (globalThis.__cordisxRuntime === runtime) globalThis.__cordisxRuntime = undefined
      }
      disposeSharedReactRuntime?.()
      throw error
    }
  }, signal)
}
