import { EventEmitter } from 'node:events'
import WebSocket, { type RawData } from 'ws'
import type { CdpTargetInfo, ScreencastFramePayload } from './types.js'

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
  readonly everyNthFrame?: number | undefined
}

export interface CdpClientOptions {
  readonly requestTimeoutMs?: number | undefined
  readonly connectTimeoutMs?: number | undefined
  readonly webSocketFactory?: ((url: string) => WebSocket) | undefined
}

export interface ScreencastHandle {
  readonly targetId: string
  readonly cdpSessionId: string
  stop(): Promise<void>
}

interface TargetInfoWire {
  readonly targetId?: string | undefined
  readonly type?: string | undefined
  readonly title?: string | undefined
  readonly url?: string | undefined
  readonly attached?: boolean | undefined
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
      this.emit('cdp-event', {
        method: message.method,
        params: message.params ?? {},
        sessionId: message.sessionId,
      })
      this.emit(`event:${message.method}`, message.params ?? {}, message.sessionId)
    }
  }

  private handleSocketClosed(): void {
    this.attachedSessions.clear()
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

  async getBrowserVersion(): Promise<
    { readonly product?: string | undefined; readonly protocolVersion?: string | undefined }
  > {
    const result = await this.send<{ product?: string; protocolVersion?: string }>('Browser.getVersion')
    return { product: result.product, protocolVersion: result.protocolVersion }
  }

  async listTargets(activeTargetId?: string): Promise<readonly CdpTargetInfo[]> {
    const result = await this.send<{ targetInfos?: readonly TargetInfoWire[] }>('Target.getTargets')
    const infos = Array.isArray(result.targetInfos) ? result.targetInfos : []
    return infos
      .filter(info => info.type === 'page' && typeof info.targetId === 'string')
      .map(info => ({
        targetId: info.targetId!,
        type: info.type ?? 'page',
        title: info.title ?? '',
        url: info.url ?? 'about:blank',
        attached: info.attached ?? this.attachedSessions.has(info.targetId!),
        active: activeTargetId !== undefined && info.targetId === activeTargetId,
      }))
  }

  async createTarget(url = 'about:blank'): Promise<string> {
    const result = await this.send<{ targetId?: string }>('Target.createTarget', { url })
    if (typeof result.targetId !== 'string' || !result.targetId) {
      throw new Error('CDP Target.createTarget did not return a targetId')
    }
    return result.targetId
  }

  async closeTarget(targetId: string): Promise<boolean> {
    this.attachedSessions.delete(targetId)
    const result = await this.send<{ success?: boolean }>('Target.closeTarget', { targetId })
    return Boolean(result.success ?? true)
  }

  async activateTarget(targetId: string): Promise<void> {
    await this.send('Target.activateTarget', { targetId })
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

  async navigate(
    targetId: string,
    url: string,
  ): Promise<{ readonly frameId?: string | undefined; readonly errorText?: string | undefined }> {
    const cdpSessionId = await this.attachToTarget(targetId)
    const result = await this.send<{ frameId?: string; errorText?: string }>('Page.navigate', { url }, cdpSessionId)
    return { frameId: result.frameId, errorText: result.errorText }
  }

  async goBack(targetId: string): Promise<boolean> {
    const cdpSessionId = await this.attachToTarget(targetId)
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
    const cdpSessionId = await this.attachToTarget(targetId)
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
    const cdpSessionId = await this.attachToTarget(targetId)
    await this.send('Page.reload', { ignoreCache }, cdpSessionId)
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
   * Start live `Page.startScreencast` with explicit `Page.screencastFrameAck` backpressure.
   * Each frame is acknowledged ONLY after `onFrame` completes so slow clients never cause frame pileup.
   */
  async startScreencast(
    targetId: string,
    sessionPublicId: string,
    onFrame: (frame: ScreencastFramePayload) => void | Promise<void>,
    options: ScreencastOptions = {},
  ): Promise<ScreencastHandle> {
    const cdpSessionId = await this.attachToTarget(targetId)
    const format = options.format ?? 'jpeg'
    const quality = options.quality ?? 72
    let stopped = false

    const listener = async (params: Record<string, unknown>, eventSessionId?: string) => {
      if (stopped) return
      if (eventSessionId && eventSessionId !== cdpSessionId) return
      const data = typeof params.data === 'string' ? params.data : undefined
      const frameSessionId = typeof params.sessionId === 'number' ? params.sessionId : undefined
      const metadata = (params.metadata && typeof params.metadata === 'object')
        ? (params.metadata as Record<string, unknown>)
        : {}

      if (!data || frameSessionId === undefined) return

      const payload: ScreencastFramePayload = {
        sessionId: sessionPublicId,
        targetId,
        data,
        format,
        deviceWidth: typeof metadata.deviceWidth === 'number' ? metadata.deviceWidth : options.maxWidth ?? 1280,
        deviceHeight: typeof metadata.deviceHeight === 'number' ? metadata.deviceHeight : options.maxHeight ?? 800,
        pageScaleFactor: typeof metadata.pageScaleFactor === 'number' ? metadata.pageScaleFactor : 1,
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

    return {
      targetId,
      cdpSessionId,
      stop: async () => {
        if (stopped) return
        stopped = true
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
