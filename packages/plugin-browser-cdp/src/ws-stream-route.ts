import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import {
  ADAPTIVE_NET_PING_INTERVAL_MS,
  type AdaptiveQualityConfig,
  type AdaptiveQualityEvaluation,
  createAdaptiveQualityController,
  createWsNetPingScheduler,
} from './adaptive-quality-controller.js'
import type { ScreencastHandle } from './cdp-client.js'
import type { SafeBrowserCursor } from './cursor-utils.js'
import {
  detectH264EncoderCapabilities,
  type EncodedH264StreamChunk,
  type H264EncoderCapabilities,
  H264StreamEncoder,
  type H264StreamEncoderOptions,
} from './h264-stream-encoder.js'
import { authorizeBrowserCapability, type BrowserPolicyLike, type BrowserPrincipalLike } from './rbac.js'
import {
  clampStreamDpr,
  DEFAULT_STREAM_QUALITY_MODE,
  encodeBinaryH264Frame,
  encodeBinaryScreencastFrame,
  getStreamQualityConfig,
  parseStreamQualityMode,
  type ResolvedStreamQuality,
  type StreamQualityMode,
} from './screencast-frame-codec.js'
import type { BrowserCdpSessionService } from './session-service.js'
import type { CdpTargetInfo, ScreencastFramePayload } from './types.js'
import { WEBRTC_NEGOTIATION_TIMEOUT_MS } from './webrtc-companion.js'
import {
  buildWsStreamCapabilitiesPayload,
  createClientAckWindow,
  createWsFocusProbeCoordinator,
  createWsHoverCoordinator,
  createWsWheelCoalescer,
  dispatchWsClientInputMessage,
  MAX_IN_FLIGHT_CLIENT_FRAMES,
  parseRequestedStreamTransport,
  parseWsStreamUpgradeParams,
  rejectWsUpgrade,
  resolveNonWebRtcFallbackTransport,
  type WsIncomingClientMessage,
} from './ws-stream-flow-control.js'

export const BROWSER_CDP_WS_PATH = '/api/browser-cdp/stream'

export type RequestedStreamTransport = 'auto' | 'binary' | 'h264' | 'webrtc'
export type ActiveStreamTransport = 'json' | 'binary' | 'h264' | 'webrtc'
export type StreamAutoSelectionReason =
  | 'managed-webrtc'
  | 'local-low-latency'
  | 'remote-bandwidth'
  | 'fallback-h264'
  | 'fallback-binary'

const WS_BACKPRESSURE_HIGH_WATER_BYTES = 256 * 1024

export interface BrowserCdpWsUpgradeAuthResult {
  readonly principal: BrowserPrincipalLike
  readonly policy: BrowserPolicyLike
}

export interface AttachBrowserCdpWebSocketOptions {
  readonly server: Server
  readonly service: BrowserCdpSessionService
  readonly authenticateUpgrade: (
    request: IncomingMessage,
    url: URL,
  ) => Promise<BrowserCdpWsUpgradeAuthResult | undefined>
  readonly detectH264CapabilitiesFn?: (() => Promise<H264EncoderCapabilities>) | undefined
  readonly createH264EncoderFn?: ((options: H264StreamEncoderOptions) => H264StreamEncoder) | undefined
  readonly webrtcNegotiationTimeoutMs?: number | undefined
  readonly netPingIntervalMs?: number | undefined
  readonly adaptiveQualityConfig?: Omit<AdaptiveQualityConfig, 'initialMode'> | undefined
}

export interface BrowserCdpWebSocketController {
  close(): Promise<void>
}

/**
 * Attach authenticated WebSocket screencast & video streaming on `/api/browser-cdp/stream`.
 * Supports:
 * - `?transport=auto|binary|h264|webrtc` and live `{ type: 'setTransport', transport }` switching
 * - Compact binary JPEG frames (`type=1`) and hardware H.264 Annex-B Access Units (`type=2`)
 * - Managed Chrome WebRTC 60fps signaling relay with automatic 3s fallback timeout
 * - Legacy JSON fallback when neither `?binary=1` nor `?transport=...` is specified
 * - End-to-end client-ack backpressure, multiplexed low-latency WS input, and visibility pause/resume
 */
export function attachBrowserCdpWebSocket(
  options: AttachBrowserCdpWebSocketOptions,
): BrowserCdpWebSocketController {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })
  const activeSockets = new Set<WebSocket>()
  const detectH264 = options.detectH264CapabilitiesFn ?? (() => detectH264EncoderCapabilities())
  const createH264Encoder = options.createH264EncoderFn ?? (opts => new H264StreamEncoder(opts))
  const webrtcTimeoutMs = options.webrtcNegotiationTimeoutMs ?? WEBRTC_NEGOTIATION_TIMEOUT_MS

  const onUpgrade = async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = request.url ?? '/'
    let parsed: URL
    try {
      parsed = new URL(rawUrl, 'http://127.0.0.1')
    } catch {
      return
    }
    if (parsed.pathname !== BROWSER_CDP_WS_PATH) return

    const auth = await options.authenticateUpgrade(request, parsed).catch(() => undefined)
    if (!auth) {
      rejectWsUpgrade(socket, 401, 'Unauthorized')
      return
    }
    if (!authorizeBrowserCapability(auth.policy, 'view').allowed) {
      rejectWsUpgrade(socket, 403, 'Forbidden')
      return
    }

    const sessionId = parsed.searchParams.get('sessionId')?.trim()
    const sessionSummary = sessionId ? options.service.getSessionSummary(sessionId) : undefined
    if (!sessionId || !sessionSummary) {
      rejectWsUpgrade(socket, 404, 'Not Found')
      return
    }

    const {
      targetId,
      initialMode,
      initialWidth,
      initialHeight,
      initialDpr,
      queryTransport,
      isRemoteMeshHint,
      clientSupportsWebCodecs,
      legacyJsonMode,
    } = parseWsStreamUpgradeParams(parsed.searchParams)
    const initialQualityMode: StreamQualityMode = parseStreamQualityMode(parsed.searchParams.get('quality'))
      ?? DEFAULT_STREAM_QUALITY_MODE

    wss.handleUpgrade(request, socket, head, ws => {
      activeSockets.add(ws)
      let screencast: ScreencastHandle | undefined
      let h264Encoder: H264StreamEncoder | undefined
      let currentTargetId = targetId
      let closed = false
      let paused = false
      let streamGeneration = 0
      let streamQueue: Promise<void> = Promise.resolve()
      let unregisterRebinder = () => {}
      let unregisterTargetSwitch = () => {}
      let lastSentCursor: SafeBrowserCursor = 'default'
      let requestedTransport: RequestedStreamTransport = queryTransport ?? 'binary'
      let activeTransport: ActiveStreamTransport = legacyJsonMode ? 'json' : 'binary'
      let h264Available: boolean | undefined = clientSupportsWebCodecs ? undefined : false
      let streamStarted = false
      const adaptiveQuality = createAdaptiveQualityController({
        ...options.adaptiveQualityConfig,
        initialMode: initialQualityMode,
      })
      const getResolvedQuality = (): ResolvedStreamQuality => adaptiveQuality.getSnapshot().resolvedQuality
      let lastClientDpr = initialDpr
      let lastAutoReason: StreamAutoSelectionReason | undefined
      let webrtcStreamKey: string | undefined
      let unregisterWebRtcListener = () => {}
      let webrtcNegotiationTimer: NodeJS.Timeout | undefined
      let webrtcNegotiating = false
      let webrtcConnected = false
      let lastStreamOpts: {
        readonly targetId?: string | undefined
        readonly maxWidth?: number | undefined
        readonly maxHeight?: number | undefined
        readonly viewportWidth?: number | undefined
        readonly viewportHeight?: number | undefined
        readonly resetMetrics?: boolean | undefined
      } = { targetId }
      const canInteract = authorizeBrowserCapability(auth.policy, 'interact').allowed
      const ackWindow = createClientAckWindow({ maxInFlight: MAX_IN_FLIGHT_CLIENT_FRAMES })

      const sendJson = (payload: Record<string, unknown>) => {
        if (closed || ws.readyState !== WebSocket.OPEN) return
        try {
          ws.send(JSON.stringify(payload))
        } catch { /* ignore */ }
      }

      const getCapabilitiesPayload = (): Record<string, unknown> => {
        const current = options.service.getSessionSummary(sessionId) ?? sessionSummary
        return buildWsStreamCapabilitiesPayload({
          mode: current.mode,
          webrtcAvailable: current.webrtcAvailable,
          webrtcUnavailableReason: current.webrtcUnavailableReason,
          h264Available,
        })
      }

      const emitTransportStatus = (extra?: {
        readonly encoder?: string | undefined
        readonly fallbackReason?: string | undefined
        readonly autoReason?: StreamAutoSelectionReason | undefined
      }) => {
        if (legacyJsonMode) return
        const snap = adaptiveQuality.getSnapshot()
        const resolvedAutoReason = extra?.autoReason ?? lastAutoReason
        sendJson({
          type: 'transport',
          activeTransport,
          requestedTransport,
          qualityPreset: snap.resolvedQuality,
          qualityMode: snap.qualityMode,
          resolvedQuality: snap.resolvedQuality,
          ...getCapabilitiesPayload(),
          ...(snap.rttMs !== undefined ? { rttMs: snap.rttMs } : {}),
          ...(resolvedAutoReason ? { autoReason: resolvedAutoReason } : {}),
          ...(extra?.encoder ? { encoder: extra.encoder } : {}),
          ...(extra?.fallbackReason ? { fallbackReason: extra.fallbackReason } : {}),
        })
      }

      const emitStreamState = () => {
        if (legacyJsonMode) return
        const snap = adaptiveQuality.getSnapshot()
        sendJson({
          type: 'streamState',
          activeTransport,
          requestedTransport,
          qualityPreset: snap.resolvedQuality,
          qualityMode: snap.qualityMode,
          resolvedQuality: snap.resolvedQuality,
          ...getCapabilitiesPayload(),
          ...(snap.rttMs !== undefined ? { rttMs: snap.rttMs } : {}),
        })
      }

      const netPingScheduler = createWsNetPingScheduler({
        intervalMs: options.netPingIntervalMs ?? ADAPTIVE_NET_PING_INTERVAL_MS,
        sendPing: ts => sendJson({ type: 'netPing', ts }),
      })
      if (!legacyJsonMode) {
        netPingScheduler.start()
      }

      const disposeH264Encoder = () => {
        const enc = h264Encoder
        h264Encoder = undefined
        if (enc) {
          enc.dispose()
        }
      }

      const clearWebRtcTimer = () => {
        if (webrtcNegotiationTimer) {
          clearTimeout(webrtcNegotiationTimer)
          webrtcNegotiationTimer = undefined
        }
      }

      const stopWebRtcSession = () => {
        clearWebRtcTimer()
        webrtcNegotiating = false
        webrtcConnected = false
        unregisterWebRtcListener()
        unregisterWebRtcListener = () => {}
        const key = webrtcStreamKey
        webrtcStreamKey = undefined
        if (key) {
          void options.service.sendWebRtcSignal(sessionId, { type: 'webrtc-stop', streamKey: key }).catch(() => {})
        }
      }

      const sendCursorIfChanged = (cursor: SafeBrowserCursor) => {
        if (closed || ws.readyState !== WebSocket.OPEN) return
        if (cursor === lastSentCursor) return
        lastSentCursor = cursor
        sendJson({ type: 'cursor', cursor })
      }

      const focusProbeCoordinator = createWsFocusProbeCoordinator({
        probe: probeTargetId => options.service.probeFocusedInputRect(sessionId, probeTargetId ?? currentTargetId),
        onResult: rect => {
          sendJson({
            type: 'focusRect',
            editable: rect.editable,
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            ...(rect.fontSize !== undefined ? { fontSize: rect.fontSize } : {}),
            ...(rect.lineHeight !== undefined ? { lineHeight: rect.lineHeight } : {}),
          })
        },
      })

      const hoverCoordinator = createWsHoverCoordinator({
        dispatch: input =>
          options.service.hoverAndResolveCursor(sessionId, {
            x: input.x,
            y: input.y,
            targetId: input.targetId ?? currentTargetId,
            dispatchMouseMove: canInteract && !input.skipMouseMove,
            skipCursorProbe: input.skipCursorProbe,
          }),
        onCursor: sendCursorIfChanged,
      })

      const wheelCoalescer = createWsWheelCoalescer(wheel =>
        options.service.interact(
          sessionId,
          { kind: 'scroll', x: wheel.x, y: wheel.y, deltaX: wheel.deltaX, deltaY: wheel.deltaY },
          wheel.targetId ?? currentTargetId,
          { accountId: auth.principal.accountId, actor: 'user' },
        )
      )

      const enqueueStreamOp = (op: () => Promise<void>): Promise<void> => {
        const next = streamQueue.then(op, op)
        streamQueue = next.catch(() => {})
        return next
      }

      const handleH264Chunk = (chunk: EncodedH264StreamChunk) => {
        if (closed || paused || activeTransport !== 'h264' || ws.readyState !== WebSocket.OPEN) return
        if (!chunk.isKeyframe && ws.bufferedAmount > WS_BACKPRESSURE_HIGH_WATER_BYTES) {
          handleAdaptiveEval(adaptiveQuality.recordFrameDropped())
          return
        }
        const packet = encodeBinaryH264Frame({
          seq: chunk.seq,
          deviceWidth: chunk.deviceWidth,
          deviceHeight: chunk.deviceHeight,
          pageScaleFactor: chunk.pageScaleFactor,
          isKeyframe: chunk.isKeyframe,
          data: chunk.data,
        })
        ws.send(packet, err => {
          if (!err && !closed && !paused) {
            adaptiveQuality.recordFrameSent()
            if (chunk.seq > 0) {
              ackWindow.markInFlight(chunk.seq)
            }
          }
        })
      }

      const activateFallbackFromH264 = (reason: string) => {
        if (closed) return
        disposeH264Encoder()
        activeTransport = 'binary'
        emitTransportStatus({ fallbackReason: reason })
        if (!paused) {
          void screencast?.captureNow({ onlyIfIdle: false }).catch(() => {})
        }
      }

      const ensureH264Encoder = async (): Promise<boolean> => {
        const qualityCfg = getStreamQualityConfig(getResolvedQuality())
        if (h264Encoder && !h264Encoder.isDisposed) {
          h264Encoder.setBitrateKbps(qualityCfg.h264BitrateKbps)
          return true
        }
        if (!clientSupportsWebCodecs) return false
        const caps = await detectH264().catch((): H264EncoderCapabilities => ({
          available: false,
          reason: 'ffmpeg-check-failed',
        }))
        h264Available = caps.available
        if (!caps.available || !caps.ffmpegPath || !caps.encoder || closed || paused) {
          return false
        }
        h264Encoder = createH264Encoder({
          ffmpegPath: caps.ffmpegPath,
          encoder: caps.encoder,
          fallbackEncoder: caps.fallbackEncoder,
          bitrateKbps: qualityCfg.h264BitrateKbps,
          onChunk: handleH264Chunk,
          onError: err => {
            if (activeTransport === 'h264') {
              activateFallbackFromH264(err.message || 'h264-encoder-error')
            } else {
              disposeH264Encoder()
            }
          },
        })
        return true
      }

      const deliverFrame = async (frame: ScreencastFramePayload): Promise<void> => {
        if (closed || paused || webrtcConnected || ws.readyState !== WebSocket.OPEN) return
        if (activeTransport === 'h264' && h264Encoder && !h264Encoder.isDisposed) {
          h264Encoder.pushJpegFrame(frame)
          // Only gate CDP ack once the pipelined H.264 ack window is full so ffmpeg primes with zero stall.
          if (ackWindow.inFlightCount >= MAX_IN_FLIGHT_CLIENT_FRAMES) {
            await ackWindow.waitForSlot()
          }
          return
        }

        // Drop intermediate frames when the socket write buffer is congested so latency never queues up.
        if (ws.bufferedAmount > WS_BACKPRESSURE_HIGH_WATER_BYTES) {
          handleAdaptiveEval(adaptiveQuality.recordFrameDropped())
          return
        }
        const payload = activeTransport === 'json'
          ? JSON.stringify({ type: 'frame', frame })
          : encodeBinaryScreencastFrame(frame)
        const sentOk = await new Promise<boolean>(resolve => {
          if (closed || ws.readyState !== WebSocket.OPEN) {
            resolve(false)
            return
          }
          ws.send(payload, err => resolve(!err))
        })
        if (!sentOk || closed || paused || ws.readyState !== WebSocket.OPEN) return
        adaptiveQuality.recordFrameSent()
        await ackWindow.trackFrame(frame.seq, ws.bufferedAmount > WS_BACKPRESSURE_HIGH_WATER_BYTES)
      }

      const stopActiveScreencast = (): Promise<void> => {
        const myGen = ++streamGeneration
        ackWindow.reset()
        disposeH264Encoder()
        return enqueueStreamOp(async () => {
          if (myGen !== streamGeneration && !closed) return
          const previous = screencast
          screencast = undefined
          if (previous) {
            await previous.stop().catch(() => {})
          }
        })
      }

      const startCdpScreencast = (
        opts: {
          readonly targetId?: string | undefined
          readonly maxWidth?: number | undefined
          readonly maxHeight?: number | undefined
          readonly viewportWidth?: number | undefined
          readonly viewportHeight?: number | undefined
          readonly immediateCapture?: boolean | undefined
          readonly resetMetrics?: boolean | undefined
        },
        transportToUse: 'json' | 'binary' | 'h264',
        fallbackReason?: string,
      ): Promise<void> => {
        currentTargetId = opts.targetId ?? currentTargetId
        lastStreamOpts = {
          targetId: currentTargetId,
          maxWidth: opts.maxWidth,
          maxHeight: opts.maxHeight,
          viewportWidth: opts.viewportWidth,
          viewportHeight: opts.viewportHeight,
          resetMetrics: opts.resetMetrics,
        }
        if (paused) return Promise.resolve()
        const myGen = ++streamGeneration
        ackWindow.reset()
        return enqueueStreamOp(async () => {
          if (closed || paused || myGen !== streamGeneration) return
          currentTargetId = opts.targetId ?? currentTargetId
          const previous = screencast
          screencast = undefined
          if (previous) {
            await previous.stop().catch(() => {})
          }
          if (closed || paused || myGen !== streamGeneration) return

          let resolvedTransport: ActiveStreamTransport = transportToUse
          let resolvedFallbackReason = fallbackReason
          let encoderName: string | undefined

          if (transportToUse === 'h264') {
            const ok = await ensureH264Encoder()
            if (ok && h264Encoder) {
              resolvedTransport = 'h264'
              encoderName = h264Encoder.encoder
            } else {
              disposeH264Encoder()
              resolvedTransport = 'binary'
              resolvedFallbackReason = resolvedFallbackReason ?? 'h264-unavailable'
              if (requestedTransport === 'auto') {
                lastAutoReason = 'fallback-binary'
              }
            }
          } else {
            disposeH264Encoder()
          }

          activeTransport = resolvedTransport
          emitTransportStatus({ encoder: encoderName, fallbackReason: resolvedFallbackReason })

          const resolvedQuality = getResolvedQuality()
          const qualityCfg = getStreamQualityConfig(resolvedQuality)
          const streamDpr = clampStreamDpr(lastClientDpr, resolvedQuality)
          const resolvedMaxWidth = opts.viewportWidth
            ? Math.round(opts.viewportWidth * streamDpr)
            : opts.maxWidth
          const resolvedMaxHeight = opts.viewportHeight
            ? Math.round(opts.viewportHeight * streamDpr)
            : opts.maxHeight

          const handle = await options.service.startScreencast(
            sessionId,
            deliverFrame,
            {
              targetId: currentTargetId,
              format: 'jpeg',
              quality: qualityCfg.jpegQuality,
              ...(resolvedMaxWidth ? { maxWidth: resolvedMaxWidth } : {}),
              ...(resolvedMaxHeight ? { maxHeight: resolvedMaxHeight } : {}),
              ...(opts.viewportWidth ? { viewportWidth: opts.viewportWidth } : {}),
              ...(opts.viewportHeight ? { viewportHeight: opts.viewportHeight } : {}),
            },
          )
          if (closed || paused || myGen !== streamGeneration) {
            await handle.stop().catch(() => {})
            return
          }
          screencast = handle
          currentTargetId = handle.targetId
          lastStreamOpts = { ...lastStreamOpts, targetId: handle.targetId }
          if (opts.immediateCapture) {
            void handle
              .captureNow({
                viewportWidth: opts.viewportWidth,
                viewportHeight: opts.viewportHeight,
                resetMetrics: opts.resetMetrics,
              })
              .catch(() => {})
          }
        })
      }

      const resolveNonWebRtcFallback = (): Promise<'h264' | 'binary'> =>
        resolveNonWebRtcFallbackTransport({
          requestedTransport,
          isRemoteMeshHint,
          clientSupportsWebCodecs,
          detectH264Available: async () => {
            const caps = await detectH264().catch((): H264EncoderCapabilities => ({ available: false }))
            h264Available = caps.available
            return caps.available
          },
        })

      const triggerWebRtcFallback = async (reason: string): Promise<void> => {
        if (closed) return
        stopWebRtcSession()
        const fallbackTransport = await resolveNonWebRtcFallback()
        if (closed) return
        if (requestedTransport === 'auto') {
          lastAutoReason = fallbackTransport === 'h264' ? 'fallback-h264' : 'fallback-binary'
        }
        sendJson({ type: 'webrtc-fallback', reason, fallbackTransport })
        if (!paused) {
          await startCdpScreencast({ ...lastStreamOpts, immediateCapture: true }, fallbackTransport, reason)
        }
      }

      const attemptWebRtcStart = async (opts: {
        readonly targetId?: string | undefined
        readonly maxWidth?: number | undefined
        readonly maxHeight?: number | undefined
        readonly viewportWidth?: number | undefined
        readonly viewportHeight?: number | undefined
        readonly immediateCapture?: boolean | undefined
        readonly resetMetrics?: boolean | undefined
      }): Promise<void> => {
        currentTargetId = opts.targetId ?? currentTargetId
        lastStreamOpts = {
          targetId: currentTargetId,
          maxWidth: opts.maxWidth,
          maxHeight: opts.maxHeight,
          viewportWidth: opts.viewportWidth,
          viewportHeight: opts.viewportHeight,
          resetMetrics: opts.resetMetrics,
        }
        if (paused || closed) return
        stopWebRtcSession()

        const prep = await options.service.prepareWebRtcCompanion(sessionId, currentTargetId)
        if (closed || paused) return
        if (!prep.available) {
          await triggerWebRtcFallback(prep.reason)
          return
        }

        const streamKey = `rtc-${randomUUID().slice(0, 12)}`
        webrtcStreamKey = streamKey
        webrtcNegotiating = true
        webrtcConnected = false

        unregisterWebRtcListener = options.service.registerWebRtcListener(sessionId, streamKey, signal => {
          if (closed || webrtcStreamKey !== streamKey) return
          if (signal.type === 'webrtc-offer') {
            sendJson({ type: 'webrtc-offer', sdp: signal.sdp })
          } else if (signal.type === 'webrtc-ice') {
            sendJson({ type: 'webrtc-ice', candidate: signal.candidate })
          } else if (signal.type === 'webrtc-fallback') {
            void triggerWebRtcFallback(signal.reason)
          }
        })

        webrtcNegotiationTimer = setTimeout(() => {
          if (closed || webrtcStreamKey !== streamKey || webrtcConnected) return
          void triggerWebRtcFallback('webrtc-negotiation-timeout')
        }, webrtcTimeoutMs)

        const sent = await options.service.sendWebRtcSignal(sessionId, {
          type: 'webrtc-start',
          streamKey,
          targetUrl: prep.targetUrl,
          width: opts.viewportWidth ?? initialWidth,
          height: opts.viewportHeight ?? initialHeight,
          maxFps: 60,
        })
        if (!sent && !closed && webrtcStreamKey === streamKey) {
          await triggerWebRtcFallback('webrtc-signal-failed')
        }
      }

      const startStream = async (opts: {
        readonly targetId?: string | undefined
        readonly maxWidth?: number | undefined
        readonly maxHeight?: number | undefined
        readonly viewportWidth?: number | undefined
        readonly viewportHeight?: number | undefined
        readonly immediateCapture?: boolean | undefined
        readonly resetMetrics?: boolean | undefined
      }): Promise<void> => {
        currentTargetId = opts.targetId ?? currentTargetId
        streamStarted = true
        lastStreamOpts = {
          targetId: currentTargetId,
          maxWidth: opts.maxWidth,
          maxHeight: opts.maxHeight,
          viewportWidth: opts.viewportWidth,
          viewportHeight: opts.viewportHeight,
          resetMetrics: opts.resetMetrics,
        }
        if (paused || closed) return
        if (legacyJsonMode) {
          await startCdpScreencast(opts, 'json')
          return
        }

        const currentSummary = options.service.getSessionSummary(sessionId) ?? sessionSummary
        if (requestedTransport === 'webrtc') {
          lastAutoReason = undefined
          await attemptWebRtcStart(opts)
          return
        }
        if (requestedTransport === 'h264') {
          lastAutoReason = undefined
          stopWebRtcSession()
          await startCdpScreencast(opts, 'h264')
          return
        }
        if (requestedTransport === 'binary') {
          lastAutoReason = undefined
          stopWebRtcSession()
          await startCdpScreencast(opts, 'binary')
          return
        }

        // requestedTransport === 'auto':
        // Prefer WebRTC on Managed Chrome -> H.264 on remote Mesh -> Binary CDP on localhost.
        if (currentSummary.mode === 'managed-launch') {
          lastAutoReason = 'managed-webrtc'
          await attemptWebRtcStart(opts)
          return
        }
        stopWebRtcSession()
        if (isRemoteMeshHint && clientSupportsWebCodecs) {
          const caps = await detectH264().catch((): H264EncoderCapabilities => ({ available: false }))
          h264Available = caps.available
          if (caps.available) {
            lastAutoReason = 'remote-bandwidth'
            await startCdpScreencast(opts, 'h264')
            return
          }
          lastAutoReason = 'fallback-binary'
          await startCdpScreencast(opts, 'binary', caps.reason ?? 'h264-unavailable')
          return
        }
        lastAutoReason = 'local-low-latency'
        await startCdpScreencast(opts, 'binary')
      }

      const applyResolvedQualityChange = () => {
        const cfg = getStreamQualityConfig(getResolvedQuality())
        h264Encoder?.setBitrateKbps(cfg.h264BitrateKbps)
        emitStreamState()
        if (webrtcConnected) {
          emitTransportStatus()
        } else if (!paused && streamStarted) {
          void startStream({ ...lastStreamOpts, immediateCapture: true }).catch(() => {})
        }
      }

      const switchStreamToTarget = (
        nextTargetId: string,
        meta?: {
          readonly url?: string | undefined
          readonly title?: string | undefined
          readonly targets?: readonly CdpTargetInfo[] | undefined
          readonly emitToClient?: boolean | undefined
        },
      ) => {
        if (closed || !nextTargetId) return
        if (
          currentTargetId === nextTargetId
          && (meta?.emitToClient
            || (streamStarted && !paused && (screencast?.targetId === nextTargetId || webrtcConnected)))
        ) {
          return
        }
        focusProbeCoordinator.reset()
        wheelCoalescer.reset()
        hoverCoordinator.reset()
        adaptiveQuality.resetRuntimeMetrics()
        sendCursorIfChanged('default')
        sendJson({ type: 'focusRect', editable: false, x: 0, y: 0, width: 0, height: 0 })
        stopWebRtcSession()
        currentTargetId = nextTargetId
        if (meta?.emitToClient) {
          sendJson({
            type: 'targetSwitched',
            targetId: nextTargetId,
            ...(meta.url !== undefined ? { url: meta.url } : {}),
            ...(meta.title !== undefined ? { title: meta.title } : {}),
            ...(meta.targets ? { targets: meta.targets } : {}),
          })
        }
        void startStream({ ...lastStreamOpts, targetId: nextTargetId, immediateCapture: true }).catch(() => {})
      }

      const handleAdaptiveEval = (evalResult: AdaptiveQualityEvaluation) => {
        if (evalResult.changed) {
          applyResolvedQualityChange()
        }
      }

      void (async () => {
        if (initialMode === 'fit-pane' && initialWidth >= 320 && initialHeight >= 240) {
          await options.service
            .setViewport(sessionId, {
              mode: 'fit-pane',
              width: initialWidth,
              height: initialHeight,
              deviceScaleFactor: initialDpr,
              targetId,
            })
            .catch(() => {})
        }
        if (closed) return
        if (!legacyJsonMode && h264Available === undefined) {
          // Probe ffmpeg H.264 capability asynchronously so initial binary/WebRTC startup has 0ms added latency.
          void detectH264()
            .then(caps => {
              if (closed || h264Available === caps.available) return
              h264Available = caps.available
              emitStreamState()
            })
            .catch(() => {
              if (closed || h264Available === false) return
              h264Available = false
              emitStreamState()
            })
        }

        unregisterTargetSwitch = options.service.registerTargetSwitchListener?.(sessionId, {
          getCurrentTargetId: () => currentTargetId,
          onSwitch: event => {
            switchStreamToTarget(event.targetId, {
              url: event.url,
              title: event.title,
              targets: event.targets,
              emitToClient: true,
            })
          },
          onDestroyed: event => {
            if (closed) return
            if (currentTargetId && currentTargetId !== event.targetId) return
            focusProbeCoordinator.reset()
            wheelCoalescer.reset()
            hoverCoordinator.reset()
            stopWebRtcSession()
            void stopActiveScreencast().catch(() => {})
            currentTargetId = undefined
            sendJson({
              type: 'targetDestroyed',
              targetId: event.targetId,
              targets: event.targets,
            })
          },
        }) ?? (() => {})

        // Register rebinder AFTER initial setViewport so connecting runs ONE clean startStream (no double stop/start).
        unregisterRebinder = options.service.registerViewportRebinder(sessionId, async update => {
          if (closed) return
          if (currentTargetId && update.targetId !== currentTargetId) return
          if (webrtcConnected || webrtcNegotiating) return
          if (update.mode === 'native') {
            await startStream({ targetId: update.targetId, immediateCapture: true, resetMetrics: true })
            return
          }
          const rawDpr = update.deviceScaleFactor ?? lastClientDpr
          lastClientDpr = Math.max(1, Math.min(3, rawDpr || 1))
          const streamDpr = clampStreamDpr(lastClientDpr, getResolvedQuality())
          const nextMaxW = update.width ? Math.round(update.width * streamDpr) : undefined
          const nextMaxH = update.height ? Math.round(update.height * streamDpr) : undefined
          await startStream({
            targetId: update.targetId,
            maxWidth: nextMaxW,
            maxHeight: nextMaxH,
            viewportWidth: update.width,
            viewportHeight: update.height,
            immediateCapture: true,
          })
        })

        if (initialMode === 'fit-pane' && initialWidth >= 320 && initialHeight >= 240) {
          const streamDpr = clampStreamDpr(initialDpr, getResolvedQuality())
          await startStream({
            targetId,
            maxWidth: Math.round(initialWidth * streamDpr),
            maxHeight: Math.round(initialHeight * streamDpr),
            viewportWidth: initialWidth,
            viewportHeight: initialHeight,
          })
        } else {
          await startStream({ targetId })
        }
      })().catch(err => {
        if (!closed && ws.readyState === WebSocket.OPEN) {
          sendJson({ type: 'error', message: err instanceof Error ? err.message : 'Screencast error' })
          ws.close(1011, 'screencast-failed')
        }
      })

      ws.on('message', (raw: RawData) => {
        if (closed) return
        try {
          const text = typeof raw === 'string' ? raw : Buffer.from(raw as Buffer).toString('utf8')
          const msg = JSON.parse(text) as WsIncomingClientMessage
          const msgTargetId = typeof msg.targetId === 'string' ? msg.targetId : currentTargetId
          if (msg.type === 'ack') {
            if (typeof msg.seq === 'number' && Number.isFinite(msg.seq)) {
              const ackLatencyMs = ackWindow.acknowledge(msg.seq)
              if (ackLatencyMs !== undefined) {
                handleAdaptiveEval(adaptiveQuality.recordAckLatency(ackLatencyMs))
              }
            }
          } else if (msg.type === 'netPong') {
            if (typeof msg.ts === 'number' && Number.isFinite(msg.ts)) {
              const rttMs = netPingScheduler.handlePong(msg.ts)
              if (rttMs !== undefined) {
                const evalResult = adaptiveQuality.recordNetPong(rttMs)
                if (evalResult.changed) {
                  applyResolvedQualityChange()
                } else {
                  emitStreamState()
                }
              }
            }
          } else if (msg.type === 'setTransport') {
            const nextTransport = parseRequestedStreamTransport(msg.transport)
            if (nextTransport) {
              requestedTransport = nextTransport
              void startStream({ ...lastStreamOpts, immediateCapture: true }).catch(() => {})
            }
          } else if (msg.type === 'setQuality') {
            const nextQualityMode = parseStreamQualityMode(msg.quality)
            if (nextQualityMode) {
              const prevMode = adaptiveQuality.getSnapshot().qualityMode
              const evalResult = adaptiveQuality.setQualityMode(nextQualityMode)
              if (evalResult.changed) {
                applyResolvedQualityChange()
              } else if (nextQualityMode !== prevMode) {
                emitStreamState()
                emitTransportStatus()
              }
              if (nextQualityMode === 'auto' && !evalResult.hasProbed && !paused && !legacyJsonMode) {
                netPingScheduler.sendProbeNow()
              }
            }
          } else if (msg.type === 'webrtc-start') {
            requestedTransport = 'webrtc'
            void attemptWebRtcStart({ ...lastStreamOpts, targetId: msgTargetId }).catch(() => {})
          } else if (msg.type === 'webrtc-answer' && typeof msg.sdp === 'string' && webrtcStreamKey) {
            void options.service
              .sendWebRtcSignal(sessionId, {
                type: 'webrtc-answer',
                streamKey: webrtcStreamKey,
                sdp: msg.sdp,
              })
              .catch(() => {})
          } else if (
            msg.type === 'webrtc-ice' && msg.candidate && typeof msg.candidate === 'object' && webrtcStreamKey
          ) {
            void options.service
              .sendWebRtcSignal(sessionId, {
                type: 'webrtc-ice',
                streamKey: webrtcStreamKey,
                candidate: msg.candidate,
              })
              .catch(() => {})
          } else if (msg.type === 'webrtc-connected' && webrtcStreamKey) {
            clearWebRtcTimer()
            webrtcNegotiating = false
            webrtcConnected = true
            activeTransport = 'webrtc'
            emitTransportStatus()
            // Pause CDP JPEG screencast and kill any H.264 encoder while WebRTC is actively streaming.
            void stopActiveScreencast().catch(() => {})
          } else if (msg.type === 'webrtc-stop') {
            stopWebRtcSession()
            if (requestedTransport === 'webrtc') {
              requestedTransport = 'binary'
            }
            if (!paused) {
              void startCdpScreencast({ ...lastStreamOpts, immediateCapture: true }, 'binary').catch(() => {})
            }
          } else if (msg.type === 'webrtc-fallback') {
            void triggerWebRtcFallback(typeof msg.reason === 'string' ? msg.reason : 'client-webrtc-fallback').catch(
              () => {},
            )
          } else if (msg.type === 'pause') {
            if (!paused) {
              paused = true
              netPingScheduler.pause()
              stopWebRtcSession()
              void stopActiveScreencast().catch(() => {})
            }
          } else if (msg.type === 'resume') {
            if (paused) {
              paused = false
              if (!legacyJsonMode) netPingScheduler.resume()
              void startStream({ ...lastStreamOpts, immediateCapture: true }).catch(() => {})
            }
          } else if (msg.type === 'switchTarget' && typeof msg.targetId === 'string') {
            switchStreamToTarget(msg.targetId)
          } else {
            dispatchWsClientInputMessage({
              msg,
              msgTargetId,
              currentTargetId,
              sessionId,
              accountId: auth.principal.accountId,
              canInteract,
              service: options.service,
              hoverCoordinator,
              wheelCoalescer,
              focusProbeCoordinator,
            })
          }
        } catch { /* ignore malformed client messages */ }
      })

      ws.once('close', () => {
        closed = true
        streamGeneration += 1
        netPingScheduler.dispose()
        focusProbeCoordinator.dispose()
        wheelCoalescer.dispose()
        hoverCoordinator.dispose()
        ackWindow.dispose()
        stopWebRtcSession()
        disposeH264Encoder()
        unregisterTargetSwitch()
        unregisterRebinder()
        activeSockets.delete(ws)
        void enqueueStreamOp(async () => {
          const active = screencast
          screencast = undefined
          if (active) await active.stop().catch(() => {})
        })
      })
    })
  }

  options.server.on('upgrade', onUpgrade)

  return {
    async close() {
      options.server.off('upgrade', onUpgrade)
      for (const ws of activeSockets) {
        try {
          ws.close(1001, 'server-closing')
        } catch { /* ignore */ }
      }
      activeSockets.clear()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}
