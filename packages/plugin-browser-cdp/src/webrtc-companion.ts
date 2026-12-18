import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CdpClient } from './cdp-client.js'

/** Deterministic Chrome extension ID derived from `extension/manifest.json`'s RSA public `key`. */
export const CORDISX_WEBRTC_EXTENSION_ID = 'aiihhbnhghlgommadoopbgginmefphbg'

/** Maximum time allowed for WebRTC SDP/ICE negotiation before falling back automatically. */
export const WEBRTC_NEGOTIATION_TIMEOUT_MS = 3000

const WEBRTC_BINDING_NAME = '__cordisxEmitSignal'

const RESTRICTED_URL_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'edge://',
  'about:',
  'devtools://',
  'view-source:',
] as const

export type WebRtcCompanionOutboundSignal =
  | { readonly type: 'webrtc-offer'; readonly streamKey: string; readonly sdp: string }
  | { readonly type: 'webrtc-ice'; readonly streamKey: string; readonly candidate: Record<string, unknown> }
  | { readonly type: 'webrtc-fallback'; readonly streamKey: string; readonly reason: string }

export type WebRtcCompanionInboundSignal =
  | {
    readonly type: 'webrtc-start'
    readonly streamKey: string
    readonly targetUrl?: string | undefined
    readonly width?: number | undefined
    readonly height?: number | undefined
    readonly maxFps?: number | undefined
  }
  | { readonly type: 'webrtc-answer'; readonly streamKey: string; readonly sdp: string }
  | { readonly type: 'webrtc-ice'; readonly streamKey: string; readonly candidate: Record<string, unknown> }
  | { readonly type: 'webrtc-stop'; readonly streamKey: string }

/**
 * Compute Chrome's deterministic 32-character extension ID (`a`..`p`) from a base64 SPKI DER `manifest.json` `key`.
 */
export function computeChromeExtensionIdFromManifestKey(base64Key: string): string {
  const der = Buffer.from(base64Key.trim(), 'base64')
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32)
  let out = ''
  for (let i = 0; i < hex.length; i += 1) {
    out += String.fromCharCode(97 + Number.parseInt(hex[i]!, 16))
  }
  return out
}

/** Return true if a tab URL can be captured via `chrome.tabCapture` (rejects `chrome://`, `about:`, etc.). */
export function isWebRtcCapturableUrl(url?: string): boolean {
  if (typeof url !== 'string' || url.trim() === '') return false
  const lower = url.trim().toLowerCase()
  if (RESTRICTED_URL_PREFIXES.some(prefix => lower.startsWith(prefix))) return false
  return lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('file://')
}

/**
 * Resolve the bundled MV3 WebRTC companion extension directory (`packages/plugin-browser-cdp/extension`).
 * Returns `undefined` if the directory or its `manifest.json` does not exist on disk.
 */
export function resolveBundledWebRtcExtensionDir(fromUrl: string = import.meta.url): string | undefined {
  try {
    const here = path.dirname(fileURLToPath(fromUrl))
    const candidates = [
      path.resolve(here, '../extension'),
      path.resolve(here, '../../extension'),
    ]
    for (const dir of candidates) {
      if (existsSync(path.join(dir, 'manifest.json'))) {
        return dir
      }
    }
  } catch { /* ignore */ }
  return undefined
}

interface TargetInfoEntry {
  readonly targetId?: string | undefined
  readonly type?: string | undefined
  readonly url?: string | undefined
}

function findExtensionServiceWorkerTarget(
  targets: readonly TargetInfoEntry[],
  extensionId: string,
): TargetInfoEntry | undefined {
  const prefix = `chrome-extension://${extensionId}/`
  return targets.find(
    target =>
      typeof target.targetId === 'string'
      && typeof target.url === 'string'
      && target.url.startsWith(prefix)
      && (target.type === 'service_worker' || target.type === 'background_page' || target.type === 'worker'),
  ) ?? targets.find(
    target =>
      typeof target.targetId === 'string'
      && typeof target.url === 'string'
      && target.url.startsWith(prefix),
  )
}

/**
 * Per-session CDP signaling bridge to the bundled MV3 WebRTC companion extension.
 * Uses `Extensions.loadUnpacked` (strictly Managed Chrome with `--enable-unsafe-extension-debugging`),
 * attaches to the extension's service worker via CDP, binds `__cordisxEmitSignal`, and relays
 * WebRTC SDP/ICE messages without opening any extra network ports.
 */
export class WebRtcCompanionBridge {
  private readonly client: CdpClient
  private readonly extensionId: string
  private extensionCdpSessionId?: string | undefined
  private loadPromise?: Promise<{ readonly available: boolean; readonly reason?: string | undefined }> | undefined
  private readonly streamListeners = new Map<string, (signal: WebRtcCompanionOutboundSignal) => void>()
  private readonly onBindingCalled: (params: Record<string, unknown>, cdpSessionId?: string) => void
  private disposed = false

  constructor(client: CdpClient, extensionId = CORDISX_WEBRTC_EXTENSION_ID) {
    this.client = client
    this.extensionId = extensionId
    this.onBindingCalled = (params, cdpSessionId) => {
      if (this.disposed) return
      if (this.extensionCdpSessionId && cdpSessionId && cdpSessionId !== this.extensionCdpSessionId) return
      if (params.name !== WEBRTC_BINDING_NAME || typeof params.payload !== 'string') return
      try {
        const parsed = JSON.parse(params.payload) as Record<string, unknown>
        const streamKey = typeof parsed.streamKey === 'string' ? parsed.streamKey : ''
        if (!streamKey) return
        const listener = this.streamListeners.get(streamKey)
        if (!listener) return
        if (parsed.type === 'webrtc-offer' && typeof parsed.sdp === 'string') {
          listener({ type: 'webrtc-offer', streamKey, sdp: parsed.sdp })
        } else if (parsed.type === 'webrtc-ice' && parsed.candidate && typeof parsed.candidate === 'object') {
          listener({
            type: 'webrtc-ice',
            streamKey,
            candidate: parsed.candidate as Record<string, unknown>,
          })
        } else if (parsed.type === 'webrtc-fallback') {
          listener({
            type: 'webrtc-fallback',
            streamKey,
            reason: typeof parsed.reason === 'string' ? parsed.reason : 'webrtc-unavailable',
          })
        }
      } catch { /* ignore malformed binding payload */ }
    }
    this.client.on('event:Runtime.bindingCalled', this.onBindingCalled)
  }

  get isReady(): boolean {
    return Boolean(!this.disposed && this.extensionCdpSessionId && this.client.isConnected)
  }

  private async attachToExtensionWorker(): Promise<string | undefined> {
    const deadline = Date.now() + 1200
    while (!this.disposed && Date.now() <= deadline) {
      const result = await this.client
        .send<{ targetInfos?: readonly TargetInfoEntry[] }>('Target.getTargets')
        .catch(() => ({ targetInfos: [] }))
      const sw = findExtensionServiceWorkerTarget(result.targetInfos ?? [], this.extensionId)
      if (sw?.targetId) {
        const attached = await this.client.send<{ sessionId?: string }>('Target.attachToTarget', {
          targetId: sw.targetId,
          flatten: true,
        })
        if (typeof attached.sessionId === 'string' && attached.sessionId) {
          await this.client.send('Runtime.enable', {}, attached.sessionId).catch(() => {})
          await this.client.send('Runtime.addBinding', { name: WEBRTC_BINDING_NAME }, attached.sessionId)
          return attached.sessionId
        }
      }
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    return undefined
  }

  async ensureLoaded(
    extensionDir: string | undefined,
  ): Promise<{ readonly available: boolean; readonly reason?: string | undefined }> {
    if (this.disposed) return { available: false, reason: 'disposed' }
    if (this.isReady) return { available: true }
    if (!extensionDir) return { available: false, reason: 'extension-dir-missing' }
    if (this.loadPromise) return await this.loadPromise

    const promise = (async () => {
      try {
        // First check if already loaded (e.g. reused Managed Chrome instance).
        const existingTargets = await this.client
          .send<{ targetInfos?: readonly TargetInfoEntry[] }>('Target.getTargets')
          .catch(() => ({ targetInfos: [] }))
        let sw = findExtensionServiceWorkerTarget(existingTargets.targetInfos ?? [], this.extensionId)
        if (!sw) {
          await this.client.send('Extensions.loadUnpacked', { path: extensionDir })
        }
        const sessionId = await this.attachToExtensionWorker()
        if (!sessionId) {
          return { available: false, reason: 'extension-worker-not-found' }
        }
        this.extensionCdpSessionId = sessionId
        return { available: true }
      } catch (err) {
        return {
          available: false,
          reason: err instanceof Error ? err.message : 'extension-load-failed',
        }
      }
    })()

    this.loadPromise = promise
    try {
      return await promise
    } finally {
      if (this.loadPromise === promise) {
        this.loadPromise = undefined
      }
    }
  }

  registerStream(
    streamKey: string,
    listener: (signal: WebRtcCompanionOutboundSignal) => void,
  ): () => void {
    this.streamListeners.set(streamKey, listener)
    return () => {
      if (this.streamListeners.get(streamKey) === listener) {
        this.streamListeners.delete(streamKey)
      }
    }
  }

  async sendSignal(signal: WebRtcCompanionInboundSignal): Promise<boolean> {
    if (this.disposed || !this.extensionCdpSessionId || !this.client.isConnected) return false
    try {
      const encoded = JSON.stringify(JSON.stringify(signal))
      await this.client.send(
        'Runtime.evaluate',
        {
          expression:
            `typeof globalThis.__cordisxReceiveSignal === 'function' && globalThis.__cordisxReceiveSignal(${encoded})`,
          returnByValue: true,
          awaitPromise: false,
        },
        this.extensionCdpSessionId,
      )
      return true
    } catch {
      return false
    }
  }

  async stopStream(streamKey: string): Promise<void> {
    this.streamListeners.delete(streamKey)
    await this.sendSignal({ type: 'webrtc-stop', streamKey }).catch(() => {})
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const keys = [...this.streamListeners.keys()]
    this.streamListeners.clear()
    for (const key of keys) {
      void this.sendSignal({ type: 'webrtc-stop', streamKey: key }).catch(() => {})
    }
    this.client.off('event:Runtime.bindingCalled', this.onBindingCalled)
    this.extensionCdpSessionId = undefined
  }
}
