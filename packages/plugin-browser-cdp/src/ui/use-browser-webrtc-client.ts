export interface BrowserWebRtcClientOptions {
  readonly getVideoElement: () => HTMLVideoElement | null
  readonly sendSignal: (payload: Record<string, unknown>) => void
  readonly onActiveChange: (active: boolean) => void
  readonly onVideoDimensions?: ((width: number, height: number) => void) | undefined
  readonly onVideoFrame?: ((count?: number) => void) | undefined
  readonly negotiationTimeoutMs?: number | undefined
}

export interface BrowserWebRtcClient {
  handleOffer(sdp: string): Promise<void>
  handleIceCandidate(candidate: Record<string, unknown>): Promise<void>
  stop(): void
  isActive(): boolean
}

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
  getVideoPlaybackQuality?: () => { readonly totalVideoFrames?: number }
}

const DEFAULT_CLIENT_WEBRTC_NEGOTIATION_TIMEOUT_MS = 3000

function isPeerIceConnected(peer: RTCPeerConnection): boolean {
  const conn = peer.connectionState
  const ice = peer.iceConnectionState
  return conn === 'connected' || ice === 'connected' || ice === 'completed'
}

function isPeerFailedOrClosed(peer: RTCPeerConnection): string | undefined {
  const conn = peer.connectionState
  if (conn === 'failed' || conn === 'disconnected' || conn === 'closed') {
    return conn
  }
  const ice = peer.iceConnectionState
  if (ice === 'failed' || ice === 'disconnected' || ice === 'closed') {
    return ice
  }
  return undefined
}

/**
 * Lightweight client-side WebRTC receiver that attaches a Managed Chrome companion
 * `MediaStream` track directly onto the Browser Pane's `<video>` element, relays SDP/ICE
 * over the existing stream WS, and feeds the 1Hz FPS meter without any per-frame React state.
 *
 * Strictly gates `webrtcActive = true` and outbound `webrtc-connected` on BOTH:
 *   1. Peer/ICE connection reaching `connected` / `completed`, AND
 *   2. The `<video>` element painting its first actual decoded video frame
 *      (`requestVideoFrameCallback` or `loadeddata` with `videoWidth > 0`).
 * Until both conditions hold, `<canvas>` + CDP fallback remain visible so the pane never goes black/frozen.
 */
export function createBrowserWebRtcClient(options: BrowserWebRtcClientOptions): BrowserWebRtcClient {
  const negotiationTimeoutMs = options.negotiationTimeoutMs ?? DEFAULT_CLIENT_WEBRTC_NEGOTIATION_TIMEOUT_MS
  let pc: RTCPeerConnection | null = null
  let remoteDescriptionSet = false
  let pendingIce: Record<string, unknown>[] = []
  let active = false
  let rvfcHandle: number | undefined
  let firstFrameRvfcHandle: number | undefined
  let playbackPollTimer: ReturnType<typeof setInterval> | undefined
  let negotiationTimer: ReturnType<typeof setTimeout> | undefined
  let videoListenerCleanup = () => {}
  let lastTotalVideoFrames = 0
  let attachedVideo: VideoWithFrameCallback | null = null

  const clearNegotiationTimer = () => {
    if (negotiationTimer !== undefined) {
      clearTimeout(negotiationTimer)
      negotiationTimer = undefined
    }
  }

  const clearFirstFrameWaiter = () => {
    if (firstFrameRvfcHandle !== undefined && attachedVideo?.cancelVideoFrameCallback) {
      try {
        attachedVideo.cancelVideoFrameCallback(firstFrameRvfcHandle)
      } catch { /* ignore */ }
    }
    firstFrameRvfcHandle = undefined
    videoListenerCleanup()
    videoListenerCleanup = () => {}
  }

  const stopFrameMeter = () => {
    if (rvfcHandle !== undefined && attachedVideo?.cancelVideoFrameCallback) {
      try {
        attachedVideo.cancelVideoFrameCallback(rvfcHandle)
      } catch { /* ignore */ }
    }
    rvfcHandle = undefined
    if (playbackPollTimer !== undefined) {
      clearInterval(playbackPollTimer)
      playbackPollTimer = undefined
    }
    lastTotalVideoFrames = 0
  }

  const startFrameMeter = (video: VideoWithFrameCallback) => {
    stopFrameMeter()
    attachedVideo = video
    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick = () => {
        if (!active) return
        options.onVideoFrame?.(1)
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          options.onVideoDimensions?.(video.videoWidth, video.videoHeight)
        }
        rvfcHandle = video.requestVideoFrameCallback?.(tick)
      }
      rvfcHandle = video.requestVideoFrameCallback(tick)
      return
    }
    // Fallback when requestVideoFrameCallback isn't implemented: read playback quality at 500ms.
    lastTotalVideoFrames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
    playbackPollTimer = setInterval(() => {
      if (!active) return
      const nextTotal = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
      const delta = nextTotal - lastTotalVideoFrames
      if (delta > 0) {
        lastTotalVideoFrames = nextTotal
        options.onVideoFrame?.(delta)
      }
    }, 500)
  }

  const setActive = (next: boolean) => {
    if (active === next) return
    active = next
    options.onActiveChange(next)
  }

  const stop = () => {
    clearNegotiationTimer()
    clearFirstFrameWaiter()
    stopFrameMeter()
    remoteDescriptionSet = false
    pendingIce = []
    const current = pc
    pc = null
    if (current) {
      try {
        current.ontrack = null
        current.onicecandidate = null
        current.onconnectionstatechange = null
        current.oniceconnectionstatechange = null
        current.close()
      } catch { /* ignore */ }
    }
    const video = options.getVideoElement()
    if (video && video.srcObject) {
      try {
        video.srcObject = null
      } catch { /* ignore */ }
    }
    attachedVideo = null
    setActive(false)
  }

  return {
    async handleOffer(sdp: string) {
      stop()
      if (typeof RTCPeerConnection !== 'function') {
        options.sendSignal({ type: 'webrtc-fallback', reason: 'webrtc-unsupported' })
        return
      }
      try {
        const nextPc = new RTCPeerConnection({ iceServers: [] })
        pc = nextPc

        let iceConnected = isPeerIceConnected(nextPc)
        let firstFramePainted = false
        let fallbackSent = false

        const triggerFallback = (reason: string) => {
          if (fallbackSent || pc !== nextPc) return
          fallbackSent = true
          stop()
          options.sendSignal({ type: 'webrtc-fallback', reason })
        }

        const tryPromoteToActive = () => {
          if (pc !== nextPc || active || !iceConnected || !firstFramePainted || !attachedVideo) return
          clearNegotiationTimer()
          clearFirstFrameWaiter()
          setActive(true)
          options.onVideoFrame?.(1)
          startFrameMeter(attachedVideo)
          options.sendSignal({ type: 'webrtc-connected' })
        }

        const handlePeerStateChange = () => {
          if (pc !== nextPc) return
          if (isPeerIceConnected(nextPc)) {
            iceConnected = true
            tryPromoteToActive()
            return
          }
          const failureState = isPeerFailedOrClosed(nextPc)
          if (failureState) {
            triggerFallback(`client-ice-${failureState}`)
          }
        }

        if (negotiationTimeoutMs > 0) {
          negotiationTimer = setTimeout(() => {
            negotiationTimer = undefined
            if (pc === nextPc && !active) {
              triggerFallback('client-webrtc-timeout')
            }
          }, negotiationTimeoutMs)
        }

        nextPc.onicecandidate = event => {
          if (pc !== nextPc || !event.candidate) return
          const serialized = typeof event.candidate.toJSON === 'function'
            ? event.candidate.toJSON()
            : event.candidate
          options.sendSignal({ type: 'webrtc-ice', candidate: serialized })
        }

        nextPc.ontrack = event => {
          if (pc !== nextPc) return
          const stream = event.streams[0] ?? (typeof MediaStream === 'function' ? new MediaStream([event.track]) : null)
          const video = options.getVideoElement() as VideoWithFrameCallback | null
          if (!video || !stream) return

          clearFirstFrameWaiter()
          attachedVideo = video
          video.srcObject = stream

          const markFirstFramePainted = () => {
            if (pc !== nextPc || firstFramePainted) return
            firstFramePainted = true
            if (video.videoWidth > 0 && video.videoHeight > 0) {
              options.onVideoDimensions?.(video.videoWidth, video.videoHeight)
            }
            tryPromoteToActive()
          }

          const onLoadedMetadata = () => {
            if (pc !== nextPc) return
            if (video.videoWidth > 0 && video.videoHeight > 0) {
              options.onVideoDimensions?.(video.videoWidth, video.videoHeight)
            }
          }

          const onLoadedDataOrPlaying = () => {
            if (pc !== nextPc || firstFramePainted) return
            if (video.videoWidth > 0) {
              markFirstFramePainted()
            }
          }

          video.addEventListener?.('loadedmetadata', onLoadedMetadata)
          if (typeof video.requestVideoFrameCallback === 'function') {
            firstFrameRvfcHandle = video.requestVideoFrameCallback(() => {
              firstFrameRvfcHandle = undefined
              markFirstFramePainted()
            })
            videoListenerCleanup = () => {
              video.removeEventListener?.('loadedmetadata', onLoadedMetadata)
            }
          } else {
            video.addEventListener?.('loadeddata', onLoadedDataOrPlaying)
            video.addEventListener?.('playing', onLoadedDataOrPlaying)
            videoListenerCleanup = () => {
              video.removeEventListener?.('loadedmetadata', onLoadedMetadata)
              video.removeEventListener?.('loadeddata', onLoadedDataOrPlaying)
              video.removeEventListener?.('playing', onLoadedDataOrPlaying)
            }
            if (video.readyState >= 2 && video.videoWidth > 0) {
              markFirstFramePainted()
            }
          }

          void video.play?.().catch(() => {})
          if (isPeerIceConnected(nextPc)) {
            iceConnected = true
            tryPromoteToActive()
          }
        }

        nextPc.onconnectionstatechange = handlePeerStateChange
        nextPc.oniceconnectionstatechange = handlePeerStateChange

        await nextPc.setRemoteDescription({ type: 'offer', sdp })
        remoteDescriptionSet = true
        for (const candidate of pendingIce) {
          await nextPc.addIceCandidate(candidate as RTCIceCandidateInit).catch(() => {})
        }
        pendingIce = []

        const answer = await nextPc.createAnswer()
        await nextPc.setLocalDescription(answer)
        options.sendSignal({
          type: 'webrtc-answer',
          sdp: nextPc.localDescription?.sdp ?? answer.sdp,
        })
      } catch (err) {
        stop()
        options.sendSignal({
          type: 'webrtc-fallback',
          reason: err instanceof Error ? err.message : 'client-webrtc-offer-failed',
        })
      }
    },

    async handleIceCandidate(candidate: Record<string, unknown>) {
      if (!pc) return
      if (!remoteDescriptionSet) {
        pendingIce.push(candidate)
        return
      }
      await pc.addIceCandidate(candidate as RTCIceCandidateInit).catch(() => {})
    },

    stop,

    isActive() {
      return active
    },
  }
}
