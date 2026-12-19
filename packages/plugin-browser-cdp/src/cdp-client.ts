import { EventEmitter } from 'node:events'
import WebSocket, { type RawData } from 'ws'
import { buildResolveCursorExpression, type SafeBrowserCursor, sanitizeRemoteCursor } from './cursor-utils.js'
import { probeFocusedInputRect as probeFocusedInputRectWithClient } from './focus-rect-probe.js'
import { STREAM_JPEG_QUALITY } from './screencast-frame-codec.js'
import type { BrowserFocusedInputRect, CdpTargetInfo, ScreencastFramePayload } from './types.js'

export { probeFocusedInputRect } from './focus-rect-probe.js'

interface CdpPendingRequest {
  readonly method: string
  readonly resolve: (value: Record<string, unknown>) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

interface CdpWireMessage {
  readonly id?: number | undefined
  readonly method?: string | undefined
  readonly params?: Record<string, unknown> | undefined
  readonly sessionId?: string | undefined
  readonly result?: Record<string, unknown> | undefined
  readonly error?: { readonly code?: number; readonly message?: string } | undefined
}

export interface ScreencastOptions {
  readonly format?: 'jpeg' | 'webp' | 'png' | undefined
  readonly quality?: number | undefined
  readonly maxWidth?: number | undefined
  readonly maxHeight?: number | undefined
  readonly viewportWidth?: number | undefined
  readonly viewportHeight?: number | undefined
  readonly pageScaleFactor?: number | undefined
  readonly everyNthFrame?: number | undefined
  readonly bootstrapDelayMs?: number | undefined
  readonly fallbackPollMs?: number | undefined
  readonly emulateFocus?: boolean | undefined
}

export interface CreateTargetOptions {
  readonly background?: boolean | undefined
}

export interface CdpClientOptions {
  readonly requestTimeoutMs?: number | undefined
  readonly connectTimeoutMs?: number | undefined
  readonly webSocketFactory?: ((url: string) => WebSocket) | undefined
}

export interface ScreencastCaptureNowOptions {
  readonly viewportWidth?: number | undefined
  readonly viewportHeight?: number | undefined
  readonly pageScaleFactor?: number | undefined
  readonly resetMetrics?: boolean | undefined
  readonly onlyIfIdle?: boolean | undefined
  readonly liveIdleThresholdMs?: number | undefined
}

export interface ScreencastHandle {
  readonly targetId: string
  readonly cdpSessionId: string
  captureNow(options?: ScreencastCaptureNowOptions): Promise<void>
  isLiveFlowFresh?(thresholdMs?: number): boolean
  stop(): Promise<void>
}

export interface CdpTargetCreatedEvent {
  readonly targetId: string
  readonly type: 'page'
  readonly title: string
  readonly url: string
  readonly attached: boolean
  readonly openerId?: string | undefined
}

export interface CdpTargetDestroyedEvent {
  readonly targetId: string
}

interface TargetInfoWire {
  readonly targetId?: string | undefined
  readonly type?: string | undefined
  readonly title?: string | undefined
  readonly url?: string | undefined
  readonly attached?: boolean | undefined
  readonly openerId?: string | undefined
}

function isTrackablePageTarget(
  info: TargetInfoWire | undefined,
): info is TargetInfoWire & { readonly targetId: string } {
  if (!info || info.type !== 'page' || typeof info.targetId !== 'string' || !info.targetId) {
    return false
  }
  const normalizedUrl = typeof info.url === 'string' ? info.url.trim().toLowerCase() : ''
  if (
    normalizedUrl.startsWith('devtools://')
    || normalizedUrl.startsWith('chrome-devtools://')
    || normalizedUrl.startsWith('chrome-extension://')
  ) {
    return false
  }
  return true
}

interface HistoryEntryWire {
  readonly id?: number | undefined
  readonly url?: string | undefined
  readonly title?: string | undefined
}

/**
 * Lightweight pure-WebSocket Chrome DevTools Protocol (CDP) client.
 * Zero Playwright dependency; supports multiplexed target sessions via `flatten: true`
 * and explicit `Page.screencastFrameAck` backpressure.
 */
export class CdpClient extends EventEmitter {
  private readonly wsUrl: string
  private readonly requestTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly webSocketFactory: (url: string) => WebSocket
  private ws?: WebSocket | undefined
  private connectPromise?: Promise<void> | undefined
  private nextId = 1
  private readonly pending = new Map<number, CdpPendingRequest>()
  private readonly attachedSessions = new Map<string, string>() // targetId -> cdpSessionId
  private readonly focusEmulatedTargets = new Set<string>()
  private screencastSeq = 0
  private closed = false

  constructor(wsUrl: string, options: CdpClientOptions = {}) {
    super()
    this.wsUrl = wsUrl
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
    this.connectTimeoutMs = options.connectTimeoutMs ?? 30_000
    this.webSocketFactory = options.webSocketFactory ?? (url => new WebSocket(url))
  }

  get isConnected(): boolean {
    return this.ws !== undefined && this.ws.readyState === WebSocket.OPEN && !this.closed
  }

  async connect(): Promise<void> {
    if (this.isConnected) return
    if (this.connectPromise) return await this.connectPromise
    this.closed = false
    const promise = new Promise<void>((resolve, reject) => {
      const socket = this.webSocketFactory(this.wsUrl)
      this.ws = socket

      let settled = false
      let opened = false
      const cleanupInitialListeners = () => {
        clearTimeout(connectTimer)
        socket.off('open', onOpen)
        socket.off('error', onInitialError)
        socket.off('close', onInitialClose)
        socket.off('unexpected-response', onUnexpectedResponse)
      }
      const failInitial = (err: Error) => {
        if (settled) return
        settled = true
        cleanupInitialListeners()
        if (this.ws === socket) {
          this.ws = undefined
        }
        try {
          if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
            socket.terminate()
          }
        } catch { /* ignore */ }
        reject(err)
      }
      const onOpen = () => {
        if (settled) return
        settled = true
        opened = true
        cleanupInitialListeners()
        resolve()
      }
      const onInitialError = (err: Error) => {
        failInitial(err)
      }
      const onInitialClose = (code: number) => {
        failInitial(new Error(`CDP WebSocket handshake closed before open (code ${code})`))
      }
      const onUnexpectedResponse = (_req: unknown, res: { statusCode?: number }) => {
        failInitial(new Error(`CDP WebSocket handshake rejected (HTTP ${res?.statusCode ?? 'unknown'})`))
      }
      const connectTimer = setTimeout(() => {
        failInitial(new Error(`CDP WebSocket handshake timed out after ${this.connectTimeoutMs}ms`))
      }, this.connectTimeoutMs)

      socket.once('open', onOpen)
      socket.once('error', onInitialError)
      socket.once('close', onInitialClose)
      socket.once('unexpected-response', onUnexpectedResponse)
      socket.on('message', (raw: RawData) => this.handleMessage(raw))
      socket.on('close', () => {
        if (opened) this.handleSocketClosed()
      })
      socket.on('error', err => {
        if (opened && this.listenerCount('error') > 0) {
          this.emit('error', err)
        }
      })
    })
    this.connectPromise = promise
    try {
      await promise
      if (this.isConnected) {
        await this.send('Target.setDiscoverTargets', { discover: true }).catch(() => {})
      }
    } finally {
      if (this.connectPromise === promise) {
        this.connectPromise = undefined
      }
    }
  }

  private handleMessage(raw: RawData): void {
    let message: CdpWireMessage
    try {
      const text = typeof raw === 'string'
        ? raw
        : Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : Array.isArray(raw)
        ? Buffer.concat(raw).toString('utf8')
        : Buffer.from(raw).toString('utf8')
      message = JSON.parse(text) as CdpWireMessage
    } catch {
      return
    }

    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        pending.reject(new Error(`CDP ${pending.method} failed: ${message.error.message ?? 'unknown error'}`))
      } else {
        pending.resolve(message.result ?? {})
      }
      return
    }

    if (typeof message.method === 'string') {
      const params = message.params ?? {}
      if (message.method === 'Target.targetCreated') {
        const rawInfo = params.targetInfo && typeof params.targetInfo === 'object'
          ? (params.targetInfo as TargetInfoWire)
          : undefined
        if (isTrackablePageTarget(rawInfo)) {
          const createdEvent: CdpTargetCreatedEvent = {
            targetId: rawInfo.targetId,
            type: 'page',
            title: typeof rawInfo.title === 'string' ? rawInfo.title : '',
            url: typeof rawInfo.url === 'string' && rawInfo.url ? rawInfo.url : 'about:blank',
            attached: Boolean(rawInfo.attached),
            ...(typeof rawInfo.openerId === 'string' && rawInfo.openerId ? { openerId: rawInfo.openerId } : {}),
          }
          this.emit('targetCreated', createdEvent)
        }
      } else if (message.method === 'Target.targetDestroyed') {
        const destroyedId = typeof params.targetId === 'string' && params.targetId ? params.targetId : undefined
        if (destroyedId) {
          this.attachedSessions.delete(destroyedId)
          this.focusEmulatedTargets.delete(destroyedId)
          this.emit('targetDestroyed', { targetId: destroyedId } satisfies CdpTargetDestroyedEvent)
        }
      }
      this.emit('cdp-event', {
        method: message.method,
        params,
        sessionId: message.sessionId,
      })
      this.emit(`event:${message.method}`, params, message.sessionId)
    }
  }

  private handleSocketClosed(): void {
    this.attachedSessions.clear()
    this.focusEmulatedTargets.clear()
    const error = new Error('CDP WebSocket connection closed')
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer)
      this.pending.delete(id)
      req.reject(error)
    }
    this.emit('close')
  }

  async send<TResult extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    cdpSessionId?: string,
  ): Promise<TResult> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP client is not connected (cannot send ${method})`)
    }
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (cdpSessionId) {
      payload.sessionId = cdpSessionId
    }
    const encoded = JSON.stringify(payload)

    return await new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out after ${this.requestTimeoutMs}ms`))
      }, this.requestTimeoutMs)

      this.pending.set(id, {
        method,
        resolve: result => resolve(result as TResult),
        reject,
        timer,
      })

      this.ws!.send(encoded, err => {
        if (err) {
          const entry = this.pending.get(id)
          if (entry) {
            clearTimeout(entry.timer)
            this.pending.delete(id)
            reject(err)
          }
        }
      })
    })
  }

  onTargetCreated(listener: (event: CdpTargetCreatedEvent) => void): () => void {
    this.on('targetCreated', listener)
    return () => {
      this.off('targetCreated', listener)
    }
  }

  onTargetDestroyed(listener: (event: CdpTargetDestroyedEvent) => void): () => void {
    this.on('targetDestroyed', listener)
    return () => {
      this.off('targetDestroyed', listener)
    }
  }

  async getBrowserVersion(): Promise<
    { readonly product?: string | undefined; readonly protocolVersion?: string | undefined }
  > {
    const result = await this.send<{ product?: string; protocolVersion?: string }>('Browser.getVersion')
    return { product: result.product, protocolVersion: result.protocolVersion }
  }

  async getWindowForTarget(targetId: string): Promise<number | undefined> {
    try {
      const result = await this.send<{ windowId?: unknown }>('Browser.getWindowForTarget', { targetId })
      return typeof result.windowId === 'number' && Number.isFinite(result.windowId)
        ? result.windowId
        : undefined
    } catch {
      return undefined
    }
  }

  async listTargets(activeTargetId?: string): Promise<readonly CdpTargetInfo[]> {
    const result = await this.send<{ targetInfos?: readonly TargetInfoWire[] }>('Target.getTargets')
    const infos = Array.isArray(result.targetInfos) ? result.targetInfos : []
    const pages = infos.filter(info => info.type === 'page' && typeof info.targetId === 'string')
    const windowIds = await Promise.all(
      pages.map(info => this.getWindowForTarget(info.targetId!).catch(() => undefined)),
    )
    return pages.map((info, index) => {
      const browserWindowId = windowIds[index]
      return {
        targetId: info.targetId!,
        type: info.type ?? 'page',
        title: info.title ?? '',
        url: info.url ?? 'about:blank',
        attached: info.attached ?? this.attachedSessions.has(info.targetId!),
        active: activeTargetId !== undefined && info.targetId === activeTargetId,
        ...(browserWindowId !== undefined ? { browserWindowId } : {}),
      }
    })
  }

  async createTarget(url = 'about:blank', options: CreateTargetOptions = {}): Promise<string> {
    const params: Record<string, unknown> = { url }
    if (options.background) {
      params.background = true
    }
    const result = await this.send<{ targetId?: string }>('Target.createTarget', params)
    if (typeof result.targetId !== 'string' || !result.targetId) {
      throw new Error('CDP Target.createTarget did not return a targetId')
    }
    return result.targetId
  }

  async closeTarget(targetId: string): Promise<boolean> {
    const existingCdpSessionId = this.attachedSessions.get(targetId)
    let closed = false
    try {
      const result = await this.send<{ success?: boolean }>('Target.closeTarget', { targetId })
      closed = result.success !== false
    } catch {
      closed = false
    }
    if (!closed) {
      try {
        const cdpSessionId = existingCdpSessionId ?? await this.attachToTarget(targetId)
        await this.send('Page.close', {}, cdpSessionId)
        closed = true
      } catch {
        // Target may already be destroyed or detached
      }
    }
    this.attachedSessions.delete(targetId)
    this.focusEmulatedTargets.delete(targetId)
    return closed
  }

  async activateTarget(targetId: string): Promise<void> {
    await this.send('Target.activateTarget', { targetId })
  }

  /**
   * Toggle DevTools focus emulation (`Emulation.setFocusEmulationEnabled`) on `targetId`.
   * Enabling focus emulation marks a background Chrome tab as visible/focused to Blink's
   * compositor so `Page.startScreencast`, `requestAnimationFrame`, hover (`mouseMoved`),
   * and scroll (`mouseWheel`) run at full speed without calling `Target.activateTarget`
   * or stealing OS window focus.
   */
  async setFocusEmulation(targetId: string, enabled: boolean): Promise<void> {
    if (!this.isConnected) return
    const cdpSessionId = enabled ? await this.attachToTarget(targetId) : this.attachedSessions.get(targetId)
    if (!cdpSessionId) {
      if (!enabled) this.focusEmulatedTargets.delete(targetId)
      return
    }
    await this.send('Emulation.setFocusEmulationEnabled', { enabled }, cdpSessionId).catch(() => {})
    if (enabled) {
      this.focusEmulatedTargets.add(targetId)
    } else {
      this.focusEmulatedTargets.delete(targetId)
    }
  }

  /** Best-effort disable focus emulation on all tracked targets before disconnecting. */
  async clearFocusEmulation(timeoutMs = 150): Promise<void> {
    if (!this.isConnected || this.focusEmulatedTargets.size === 0) {
      this.focusEmulatedTargets.clear()
      return
    }
    const targets = [...this.focusEmulatedTargets]
    this.focusEmulatedTargets.clear()
    const clears = Promise.all(
      targets.map(targetId => {
        const cdpSessionId = this.attachedSessions.get(targetId)
        if (!cdpSessionId) return Promise.resolve()
        return this.send('Emulation.setFocusEmulationEnabled', { enabled: false }, cdpSessionId).catch(() => {})
      }),
    )
    await Promise.race([
      clears,
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  }

  async attachToTarget(targetId: string): Promise<string> {
    const existing = this.attachedSessions.get(targetId)
    if (existing) return existing
    const result = await this.send<{ sessionId?: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    })
    if (typeof result.sessionId !== 'string' || !result.sessionId) {
      throw new Error(`CDP Target.attachToTarget failed for ${targetId}`)
    }
    this.attachedSessions.set(targetId, result.sessionId)
    await this.send('Page.enable', {}, result.sessionId).catch(() => {})
    return result.sessionId
  }

  private async ensurePageSession(targetId: string): Promise<string> {
    const cdpSessionId = await this.attachToTarget(targetId)
    await this.send('Page.enable', {}, cdpSessionId).catch(() => {})
    return cdpSessionId
  }

  async navigate(
    targetId: string,
    url: string,
  ): Promise<{ readonly frameId?: string | undefined; readonly errorText?: string | undefined }> {
    const cdpSessionId = await this.ensurePageSession(targetId)
    const result = await this.send<{ frameId?: string; errorText?: string }>('Page.navigate', { url }, cdpSessionId)
    return { frameId: result.frameId, errorText: result.errorText }
  }

  async goBack(targetId: string): Promise<boolean> {
    const cdpSessionId = await this.ensurePageSession(targetId)
    const history = await this.send<{ currentIndex?: number; entries?: readonly HistoryEntryWire[] }>(
      'Page.getNavigationHistory',
      {},
      cdpSessionId,
    )
    const index = history.currentIndex ?? 0
    const prev = history.entries?.[index - 1]
    if (!prev || typeof prev.id !== 'number') return false
    await this.send('Page.navigateToHistoryEntry', { entryId: prev.id }, cdpSessionId)
    return true
  }

  async goForward(targetId: string): Promise<boolean> {
    const cdpSessionId = await this.ensurePageSession(targetId)
    const history = await this.send<{ currentIndex?: number; entries?: readonly HistoryEntryWire[] }>(
      'Page.getNavigationHistory',
      {},
      cdpSessionId,
    )
    const index = history.currentIndex ?? 0
    const next = history.entries?.[index + 1]
    if (!next || typeof next.id !== 'number') return false
    await this.send('Page.navigateToHistoryEntry', { entryId: next.id }, cdpSessionId)
    return true
  }

  async reload(targetId: string, ignoreCache = false): Promise<void> {
    const cdpSessionId = await this.ensurePageSession(targetId)
    try {
      await this.send('Page.reload', { ignoreCache }, cdpSessionId)
    } catch {
      this.attachedSessions.delete(targetId)
      const freshSessionId = await this.ensurePageSession(targetId)
      await this.send('Page.reload', { ignoreCache }, freshSessionId)
    }
  }

  async setViewport(
    targetId: string,
    viewport: { readonly width: number; readonly height: number; readonly deviceScaleFactor?: number | undefined },
  ): Promise<void> {
    const cdpSessionId = await this.attachToTarget(targetId)
    const rawDpr = Number(viewport.deviceScaleFactor ?? 1)
    const deviceScaleFactor = Number.isFinite(rawDpr) ? Math.max(1, Math.min(3, rawDpr)) : 1
    await this.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: Math.max(320, Math.min(3840, Math.round(viewport.width))),
        height: Math.max(240, Math.min(2160, Math.round(viewport.height))),
        deviceScaleFactor,
        mobile: false,
      },
      cdpSessionId,
    )
  }

  async clearViewport(targetId: string): Promise<void> {
    const cdpSessionId = await this.attachToTarget(targetId)
    await this.send('Emulation.clearDeviceMetricsOverride', {}, cdpSessionId)
  }

  async setPageScaleFactor(targetId: string, pageScaleFactor: number): Promise<void> {
    const cdpSessionId = await this.attachToTarget(targetId)
    const clamped = Number.isFinite(pageScaleFactor) ? Math.max(0.5, Math.min(2, pageScaleFactor)) : 1
    await this.send('Emulation.setPageScaleFactor', { pageScaleFactor: clamped }, cdpSessionId)
  }

  /**
   * Resolve the effective CSS cursor at viewport CSS coordinates `(x, y)` on `targetId`
   * via a tiny, fast `Runtime.evaluate` snippet, sanitized against the strict cursor allowlist.
   */
  async queryCursorAtPoint(targetId: string, x: number, y: number): Promise<SafeBrowserCursor> {
    if (!this.isConnected) return 'default'
    try {
      const cdpSessionId = await this.attachToTarget(targetId)
      const res = await this.send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        {
          expression: buildResolveCursorExpression(x, y),
          returnByValue: true,
          awaitPromise: false,
        },
        cdpSessionId,
      )
      return sanitizeRemoteCursor(res.result?.value)
    } catch {
      return 'default'
    }
  }

  /**
   * Probe the focused editable input / caret rect in CSS viewport coordinates on `targetId`.
   */
  async probeFocusedInputRect(targetId: string): Promise<BrowserFocusedInputRect> {
    return await probeFocusedInputRectWithClient(this, targetId)
  }

  /**
   * Start live `Page.startScreencast` with explicit `Page.screencastFrameAck` backpressure,
   * an initial `Page.captureScreenshot` bootstrap frame, and a backpressured fallback poll
   * while live `Page.screencastFrame` frames are silent (e.g. occluded macOS Chrome windows
   * or static/background tabs).
   */
  async startScreencast(
    targetId: string,
    sessionPublicId: string,
    onFrame: (frame: ScreencastFramePayload) => void | Promise<void>,
    options: ScreencastOptions = {},
  ): Promise<ScreencastHandle> {
    const cdpSessionId = await this.attachToTarget(targetId)
    if (options.emulateFocus !== false) {
      await this.setFocusEmulation(targetId, true).catch(() => {})
    }
    const format = options.format ?? 'jpeg'
    const quality = options.quality ?? STREAM_JPEG_QUALITY
    const bootstrapDelayMs = options.bootstrapDelayMs ?? 35
    const fallbackPollMs = options.fallbackPollMs ?? 400
    const defaultLiveIdleThresholdMs = 350

    let stopped = false
    let liveFlowActive = false
    let lastLiveFrameAt = 0
    let captureInFlight = false
    let captureAgainRequested = false
    let bootstrapTimer: NodeJS.Timeout | undefined
    let fallbackTimer: NodeJS.Timeout | undefined
    let cssWidth = typeof options.viewportWidth === 'number' && options.viewportWidth > 0
      ? Math.round(options.viewportWidth)
      : undefined
    let cssHeight = typeof options.viewportHeight === 'number' && options.viewportHeight > 0
      ? Math.round(options.viewportHeight)
      : undefined
    let pageScaleFactor = typeof options.pageScaleFactor === 'number' && Number.isFinite(options.pageScaleFactor)
      ? options.pageScaleFactor
      : 1
    let queriedLayoutMetrics = false

    const resolveCssViewport = async (): Promise<{ width: number; height: number; scale: number }> => {
      if (cssWidth && cssHeight) {
        return { width: cssWidth, height: cssHeight, scale: pageScaleFactor }
      }
      if (!queriedLayoutMetrics && this.isConnected) {
        queriedLayoutMetrics = true
        try {
          const metrics = await this.send<{
            cssVisualViewport?: { clientWidth?: number; clientHeight?: number; scale?: number }
            cssLayoutViewport?: { clientWidth?: number; clientHeight?: number }
            visualViewport?: { clientWidth?: number; clientHeight?: number; scale?: number }
          }>('Page.getLayoutMetrics', {}, cdpSessionId)
          const vp = metrics.cssVisualViewport ?? metrics.cssLayoutViewport ?? metrics.visualViewport
          if (vp && typeof vp.clientWidth === 'number' && vp.clientWidth > 0) {
            cssWidth = Math.round(vp.clientWidth)
          }
          if (vp && typeof vp.clientHeight === 'number' && vp.clientHeight > 0) {
            cssHeight = Math.round(vp.clientHeight)
          }
          const scale = metrics.cssVisualViewport?.scale ?? metrics.visualViewport?.scale
          if (typeof scale === 'number' && Number.isFinite(scale) && scale > 0) {
            pageScaleFactor = scale
          }
        } catch {
          // Ignore layout metrics failures on restricted/transitional targets.
        }
      }
      return { width: cssWidth ?? 1280, height: cssHeight ?? 800, scale: pageScaleFactor }
    }

    const captureScreenshotFrame = async (force: boolean): Promise<void> => {
      if (stopped || !this.isConnected) return
      if (!force && liveFlowActive) return
      if (captureInFlight) {
        if (force) captureAgainRequested = true
        return
      }
      captureInFlight = true
      try {
        const res = await this.send<{ data?: string }>(
          'Page.captureScreenshot',
          {
            format,
            ...(format === 'png' ? {} : { quality }),
            fromSurface: true,
          },
          cdpSessionId,
        )
        if (stopped || !res.data) return
        if (!force && liveFlowActive) return
        const dims = await resolveCssViewport()
        if (stopped) return
        await onFrame({
          sessionId: sessionPublicId,
          targetId,
          data: res.data,
          format,
          deviceWidth: dims.width,
          deviceHeight: dims.height,
          pageScaleFactor: dims.scale,
          timestamp: Date.now() / 1000,
          seq: ++this.screencastSeq,
        })
      } catch {
        // Non-fatal: next poll or live screencast frame will recover.
      } finally {
        captureInFlight = false
        if (captureAgainRequested && !stopped) {
          captureAgainRequested = false
          void captureScreenshotFrame(true)
        }
      }
    }

    const scheduleFallbackPoll = () => {
      if (stopped || fallbackPollMs <= 0) return
      if (fallbackTimer) clearTimeout(fallbackTimer)
      fallbackTimer = setTimeout(() => {
        fallbackTimer = undefined
        if (stopped) return
        if (liveFlowActive) {
          scheduleFallbackPoll()
          return
        }
        void captureScreenshotFrame(false).finally(() => {
          if (!stopped) scheduleFallbackPoll()
        })
      }, fallbackPollMs)
    }

    const listener = async (params: Record<string, unknown>, eventSessionId?: string) => {
      if (stopped) return
      if (eventSessionId && eventSessionId !== cdpSessionId) return
      const data = typeof params.data === 'string' ? params.data : undefined
      const frameSessionId = typeof params.sessionId === 'number' ? params.sessionId : undefined
      const metadata = (params.metadata && typeof params.metadata === 'object')
        ? (params.metadata as Record<string, unknown>)
        : {}

      if (!data || frameSessionId === undefined) return

      liveFlowActive = true
      lastLiveFrameAt = Date.now()
      if (bootstrapTimer) {
        clearTimeout(bootstrapTimer)
        bootstrapTimer = undefined
      }

      const deviceWidth = typeof metadata.deviceWidth === 'number' && metadata.deviceWidth > 0
        ? Math.round(metadata.deviceWidth)
        : (cssWidth ?? 1280)
      const deviceHeight = typeof metadata.deviceHeight === 'number' && metadata.deviceHeight > 0
        ? Math.round(metadata.deviceHeight)
        : (cssHeight ?? 800)
      cssWidth = deviceWidth
      cssHeight = deviceHeight
      const frameScale = typeof metadata.pageScaleFactor === 'number' && Number.isFinite(metadata.pageScaleFactor)
        ? metadata.pageScaleFactor
        : pageScaleFactor

      const payload: ScreencastFramePayload = {
        sessionId: sessionPublicId,
        targetId,
        data,
        format,
        deviceWidth,
        deviceHeight,
        pageScaleFactor: frameScale,
        timestamp: typeof metadata.timestamp === 'number' ? metadata.timestamp : undefined,
        seq: ++this.screencastSeq,
      }

      try {
        await onFrame(payload)
      } finally {
        // Always ack frame after downstream delivery so CDP backpressure stays balanced.
        if (!stopped && this.isConnected) {
          await this.send('Page.screencastFrameAck', { sessionId: frameSessionId }, cdpSessionId).catch(() => {})
        }
      }
    }

    this.on('event:Page.screencastFrame', listener)
    await this.send(
      'Page.startScreencast',
      {
        format,
        quality,
        ...(options.maxWidth ? { maxWidth: options.maxWidth } : {}),
        ...(options.maxHeight ? { maxHeight: options.maxHeight } : {}),
        ...(options.everyNthFrame ? { everyNthFrame: options.everyNthFrame } : { everyNthFrame: 1 }),
      },
      cdpSessionId,
    )

    if (!stopped && !liveFlowActive) {
      if (bootstrapDelayMs <= 0) {
        void captureScreenshotFrame(false)
      } else {
        bootstrapTimer = setTimeout(() => {
          bootstrapTimer = undefined
          if (!stopped && !liveFlowActive) {
            void captureScreenshotFrame(false)
          }
        }, bootstrapDelayMs)
      }
    }
    scheduleFallbackPoll()

    return {
      targetId,
      cdpSessionId,
      isLiveFlowFresh: (thresholdMs = defaultLiveIdleThresholdMs) =>
        liveFlowActive && lastLiveFrameAt > 0 && Date.now() - lastLiveFrameAt < thresholdMs,
      captureNow: async captureOpts => {
        if (stopped) return
        if (captureOpts?.resetMetrics) {
          cssWidth = undefined
          cssHeight = undefined
          queriedLayoutMetrics = false
        }
        if (typeof captureOpts?.viewportWidth === 'number' && captureOpts.viewportWidth > 0) {
          cssWidth = Math.round(captureOpts.viewportWidth)
        }
        if (typeof captureOpts?.viewportHeight === 'number' && captureOpts.viewportHeight > 0) {
          cssHeight = Math.round(captureOpts.viewportHeight)
        }
        if (typeof captureOpts?.pageScaleFactor === 'number' && Number.isFinite(captureOpts.pageScaleFactor)) {
          pageScaleFactor = captureOpts.pageScaleFactor
        }
        const idleThreshold = captureOpts?.liveIdleThresholdMs ?? defaultLiveIdleThresholdMs
        const liveAgeMs = lastLiveFrameAt > 0 ? Date.now() - lastLiveFrameAt : Number.POSITIVE_INFINITY
        if (captureOpts?.onlyIfIdle && liveFlowActive && liveAgeMs < idleThreshold) {
          return
        }
        if (liveAgeMs >= idleThreshold) {
          liveFlowActive = false
        }
        await captureScreenshotFrame(true)
      },
      stop: async () => {
        if (stopped) return
        stopped = true
        if (bootstrapTimer) {
          clearTimeout(bootstrapTimer)
          bootstrapTimer = undefined
        }
        if (fallbackTimer) {
          clearTimeout(fallbackTimer)
          fallbackTimer = undefined
        }
        this.off('event:Page.screencastFrame', listener)
        if (this.isConnected) {
          await this.send('Page.stopScreencast', {}, cdpSessionId).catch(() => {})
        }
      },
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const socket = this.ws
    this.ws = undefined
    if (!socket) return
    if (socket.readyState === WebSocket.CLOSED) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        try {
          socket.terminate()
        } catch { /* ignore */ }
        resolve()
      }, 1500)
      socket.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        socket.close()
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }
}
