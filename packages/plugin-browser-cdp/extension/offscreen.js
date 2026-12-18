const activeStreams = new Map()

function sendToBackground(payload) {
  try {
    void chrome.runtime.sendMessage({
      ...payload,
      target: 'cordisx-background',
    })
  } catch { /* ignore */ }
}

function stopStream(streamKey) {
  const entry = activeStreams.get(streamKey)
  if (!entry) return
  activeStreams.delete(streamKey)
  try {
    for (const track of entry.mediaStream.getTracks()) {
      track.stop()
    }
  } catch { /* ignore */ }
  try {
    entry.pc.close()
  } catch { /* ignore */ }
}

async function startStream(msg) {
  const streamKey = String(msg.streamKey || '')
  if (!streamKey) return
  stopStream(streamKey)

  try {
    const maxWidth = Math.max(320, Math.min(3840, Number(msg.width) || 1280))
    const maxHeight = Math.max(240, Math.min(2160, Number(msg.height) || 800))
    const maxFrameRate = Math.max(15, Math.min(60, Number(msg.maxFps) || 60))

    const mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: msg.mediaStreamId,
          maxWidth,
          maxHeight,
          maxFrameRate,
        },
      },
    })

    const pc = new RTCPeerConnection({ iceServers: [] })
    activeStreams.set(streamKey, { pc, mediaStream })

    for (const track of mediaStream.getVideoTracks()) {
      if ('contentHint' in track) {
        track.contentHint = 'detail'
      }
      pc.addTrack(track, mediaStream)
      track.onended = () => {
        stopStream(streamKey)
        sendToBackground({ type: 'webrtc-fallback', streamKey, reason: 'track-ended' })
      }
    }

    pc.onicecandidate = event => {
      if (event.candidate) {
        sendToBackground({
          type: 'webrtc-ice',
          streamKey,
          candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate,
        })
      }
    }

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        stopStream(streamKey)
        sendToBackground({ type: 'webrtc-fallback', streamKey, reason: `ice-${pc.connectionState}` })
      }
    }

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    sendToBackground({
      type: 'webrtc-offer',
      streamKey,
      sdp: pc.localDescription ? pc.localDescription.sdp : offer.sdp,
    })
  } catch (err) {
    stopStream(streamKey)
    sendToBackground({
      type: 'webrtc-fallback',
      streamKey,
      reason: err instanceof Error ? err.message : 'webrtc-capture-failed',
    })
  }
}

async function handleAnswer(msg) {
  const entry = activeStreams.get(String(msg.streamKey || ''))
  if (!entry || typeof msg.sdp !== 'string') return
  try {
    await entry.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp })
  } catch { /* ignore stale answer */ }
}

async function handleIce(msg) {
  const entry = activeStreams.get(String(msg.streamKey || ''))
  if (!entry || !msg.candidate) return
  try {
    await entry.pc.addIceCandidate(msg.candidate)
  } catch { /* ignore stale candidate */ }
}

chrome.runtime.onMessage.addListener(message => {
  if (!message || message.target !== 'cordisx-offscreen') return
  if (message.type === 'webrtc-start') {
    void startStream(message)
  } else if (message.type === 'webrtc-answer') {
    void handleAnswer(message)
  } else if (message.type === 'webrtc-ice') {
    void handleIce(message)
  } else if (message.type === 'webrtc-stop') {
    stopStream(String(message.streamKey || ''))
  }
})
