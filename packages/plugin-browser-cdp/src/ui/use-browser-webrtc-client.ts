export interface BrowserWebRtcClientOptions {
  readonly getVideoElement: () => HTMLVideoElement | null
  readonly sendSignal: (payload: Record<string, unknown>) => void
  readonly onActiveChange: (active: boolean) => void
  readonly onVideoDimensions?: ((width: number, height: number) => void) | undefined
  readonly onVideoFrame?: ((count?: number) => void) | undefined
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

/**
 * Lightweight client-side WebRTC receiver that attaches a Managed Chrome companion
 * `MediaStream` track directly onto the Browser Pane's `<video>` element, relays SDP/ICE
 * over the existing stream WS, and feeds the 1Hz FPS meter without any per-frame React state.
 */
export function createBrowserWebRtcClient(options: BrowserWebRtcClientOptions): BrowserWebRtcClient {
  let pc: RTCPeerConnection | null = null
  let remoteDescriptionSet = false
  let pendingIce: Record<string, unknown>[] = []
  let active = false
  let rvfcHandle: number | undefined
  let playbackPollTimer: ReturnType<typeof setInterval> | undefined
  let lastTotalVideoFrames = 0
  let attachedVideo: VideoWithFrameCallback | null = null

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
          if (video && stream) {
            video.srcObject = stream
            video.onloadedmetadata = () => {
              if (video.videoWidth > 0 && video.videoHeight > 0) {
                options.onVideoDimensions?.(video.videoWidth, video.videoHeight)
              }
            }
            void video.play?.().catch(() => {})
            setActive(true)
            startFrameMeter(video)
            options.sendSignal({ type: 'webrtc-connected' })
          }
        }

        nextPc.onconnectionstatechange = () => {
          if (pc !== nextPc) return
          if (
            nextPc.connectionState === 'failed' || nextPc.connectionState === 'disconnected'
            || nextPc.connectionState === 'closed'
          ) {
            stop()
            options.sendSignal({ type: 'webrtc-fallback', reason: `client-ice-${nextPc.connectionState}` })
          }
        }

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
