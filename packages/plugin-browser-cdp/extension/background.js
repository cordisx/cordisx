const OFFSCREEN_URL = 'offscreen.html'
const RESTRICTED_PREFIXES = ['chrome://', 'chrome-extension://', 'edge://', 'about:', 'devtools://', 'view-source:']

let creatingOffscreenPromise = null

function emitToHost(payload) {
  try {
    if (typeof globalThis.__cordisxEmitSignal === 'function') {
      globalThis.__cordisxEmitSignal(JSON.stringify(payload))
    }
  } catch { /* host CDP binding not yet attached */ }
}

function isRestrictedUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return true
  const lower = url.trim().toLowerCase()
  return RESTRICTED_PREFIXES.some(prefix => lower.startsWith(prefix))
}

async function ensureOffscreenDocument() {
  if (chrome.runtime && typeof chrome.runtime.getContexts === 'function') {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    })
    if (existing.length > 0) return
  }
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise
    return
  }
  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA'],
      justification: 'Stream live tab video over WebRTC to CordisX Browser Pane',
    })
    .catch(() => {
      // Offscreen document may already exist on older Chromium without getContexts().
    })
    .finally(() => {
      creatingOffscreenPromise = null
    })
  await creatingOffscreenPromise
}

async function resolveTargetTab(targetUrl) {
  const tabs = await chrome.tabs.query({})
  if (typeof targetUrl === 'string' && targetUrl.trim()) {
    const exact = tabs.find(tab => tab.url === targetUrl && typeof tab.id === 'number')
    if (exact) return exact
  }
  const active = tabs.find(tab => tab.active && typeof tab.id === 'number')
  if (active) return active
  return tabs.find(tab => typeof tab.id === 'number')
}

async function handleStartStream(msg) {
  const streamKey = String(msg.streamKey || '')
  if (!streamKey) return
  try {
    const tab = await resolveTargetTab(msg.targetUrl)
    if (!tab || typeof tab.id !== 'number') {
      emitToHost({ type: 'webrtc-fallback', streamKey, reason: 'no-capturable-tab' })
      return
    }
    const candidateUrl = tab.url || msg.targetUrl || ''
    if (isRestrictedUrl(candidateUrl)) {
      emitToHost({ type: 'webrtc-fallback', streamKey, reason: 'restricted-url' })
      return
    }
    const mediaStreamId = await new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, streamId => {
        const lastError = chrome.runtime.lastError
        if (lastError || !streamId) {
          reject(new Error(lastError?.message || 'tabCapture.getMediaStreamId failed'))
          return
        }
        resolve(streamId)
      })
    })
    await ensureOffscreenDocument()
    await chrome.runtime.sendMessage({
      target: 'cordisx-offscreen',
      type: 'webrtc-start',
      streamKey,
      mediaStreamId,
      width: Number(msg.width) || 1280,
      height: Number(msg.height) || 800,
      maxFps: Number(msg.maxFps) || 60,
    })
  } catch (err) {
    emitToHost({
      type: 'webrtc-fallback',
      streamKey,
      reason: err instanceof Error ? err.message : 'tab-capture-failed',
    })
  }
}

async function forwardToOffscreen(msg) {
  try {
    await ensureOffscreenDocument()
    await chrome.runtime.sendMessage({
      ...msg,
      target: 'cordisx-offscreen',
    })
  } catch { /* ignore if offscreen already closed */ }
}

chrome.runtime.onMessage.addListener(message => {
  if (!message || message.target !== 'cordisx-background') return
  emitToHost({
    type: message.type,
    streamKey: message.streamKey,
    ...(message.sdp ? { sdp: message.sdp } : {}),
    ...(message.candidate ? { candidate: message.candidate } : {}),
    ...(message.reason ? { reason: message.reason } : {}),
  })
})

globalThis.__cordisxReceiveSignal = raw => {
  try {
    const msg = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'webrtc-start') {
      void handleStartStream(msg)
    } else if (msg.type === 'webrtc-answer' || msg.type === 'webrtc-ice' || msg.type === 'webrtc-stop') {
      void forwardToOffscreen(msg)
    }
  } catch { /* ignore malformed signaling message */ }
}
