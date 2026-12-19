import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  ADAPTIVE_DOWNGRADE_SUSTAIN_MS,
  ADAPTIVE_TIER_COOLDOWN_MS,
  ADAPTIVE_UPGRADE_SUSTAIN_MS,
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  createAdaptiveQualityController,
  createWsNetPingScheduler,
  parseStreamQualityMode,
  parseStreamQualityPreset,
} from '../src/index.js'

const FULL_POLICY = { isAdmin: true, can: () => true }

async function startMockCdpServer(url = 'https://adaptive.example.com/') {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> }
      calls.push({ method: msg.method, params: msg.params ?? {} })
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      if (msg.method === 'Target.getTargets') {
        return reply({ targetInfos: [{ targetId: 't-1', type: 'page', title: 'Adaptive Test', url }] })
      }
      if (msg.method === 'Target.attachToTarget') {
        return reply({ sessionId: 'cdp-s-1' })
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/adaptive`,
    calls,
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('AdaptiveQualityController, WS netPing/netPong & live setQuality(auto)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('parses StreamQualityMode vs ResolvedStreamQuality distinctly', () => {
    expect(parseStreamQualityMode('auto')).toBe('auto')
    expect(parseStreamQualityMode('smooth')).toBe('smooth')
    expect(parseStreamQualityMode('balanced')).toBe('balanced')
    expect(parseStreamQualityMode('sharp')).toBe('sharp')
    expect(parseStreamQualityMode('unknown')).toBeUndefined()

    expect(parseStreamQualityPreset('auto')).toBeUndefined()
    expect(parseStreamQualityPreset('sharp')).toBe('sharp')
  })

  it('fast-picks the initial quality tier on the very first netPong without waiting 8s', () => {
    // 1. < 18ms -> sharp
    const fast = createAdaptiveQualityController({ initialMode: 'auto' })
    expect(fast.getSnapshot().resolvedQuality).toBe('balanced')
    expect(fast.getSnapshot().hasProbed).toBe(false)
    expect(fast.getSnapshot().rttMs).toBeUndefined()

    const rFast = fast.recordNetPong(5, 1_000)
    expect(rFast.changed).toBe(true)
    expect(rFast.previousQuality).toBe('balanced')
    expect(rFast.resolvedQuality).toBe('sharp')
    expect(rFast.rttMs).toBe(5)
    expect(rFast.hasProbed).toBe(true)

    // 2. 18..65ms -> balanced
    const mid = createAdaptiveQualityController({ initialMode: 'auto' })
    const rMid = mid.recordNetPong(35, 1_000)
    expect(rMid.changed).toBe(false)
    expect(rMid.resolvedQuality).toBe('balanced')
    expect(rMid.rttMs).toBe(35)

    // 3. > 65ms -> smooth
    const slow = createAdaptiveQualityController({ initialMode: 'auto' })
    const rSlow = slow.recordNetPong(90, 1_000)
    expect(rSlow.changed).toBe(true)
    expect(rSlow.resolvedQuality).toBe('smooth')
    expect(rSlow.rttMs).toBe(90)
  })

  it('downgrades quickly (~2.5s sustained) on RTT spike, ACK stall, or >=10% frame drop without flapping on brief spikes', () => {
    // 1. RTT spike > 30ms downgrades sharp -> balanced after 2.5s, ignoring brief transient spikes
    let now = 1_000
    const ctrl = createAdaptiveQualityController({ initialMode: 'auto', now: () => now })
    expect(ctrl.recordNetPong(6, now).resolvedQuality).toBe('sharp')

    // Brief 1s spike recovers -> must NOT downgrade
    now = 2_000
    ctrl.recordNetPong(50, now) // EMA = 0.35*50 + 0.65*6 = 21.4
    now = 2_500
    ctrl.recordNetPong(60, now) // EMA = 0.35*60 + 0.65*21.4 = 34.9 (>30 -> mild downgrade starts at 2_500)
    expect(ctrl.getSnapshot(now).resolvedQuality).toBe('sharp')
    now = 3_500
    ctrl.recordNetPong(5, now) // EMA drops below 30 -> resets mild timer
    now = 5_500
    expect(ctrl.evaluate(now).resolvedQuality).toBe('sharp')

    // Sustained > 30ms for >= 2.5s -> steps down to balanced
    now = 10_000
    ctrl.recordNetPong(60, now)
    ctrl.recordNetPong(60, now + 100) // EMA > 30 starts at 10_000 or 10_100
    now = 10_200
    expect(ctrl.recordNetPong(50, now).resolvedQuality).toBe('sharp')
    now = 10_200 + ADAPTIVE_DOWNGRADE_SUSTAIN_MS + 100
    const downBalanced = ctrl.recordNetPong(48, now)
    expect(downBalanced.changed).toBe(true)
    expect(downBalanced.resolvedQuality).toBe('balanced')

    // 2. Frame drop rate >= 10% sustained for 2.5s -> steps down to smooth
    const dropCtrl = createAdaptiveQualityController({ initialMode: 'auto', now: () => now })
    now = 20_000
    expect(dropCtrl.recordNetPong(8, now).resolvedQuality).toBe('sharp')

    // 9 sent + 1 dropped = 10% drop rate
    for (let i = 0; i < 9; i += 1) dropCtrl.recordFrameSent(now + 100)
    expect(dropCtrl.recordFrameDropped(now + 100).resolvedQuality).toBe('sharp') // timer starts at 20_100
    now = 20_100 + ADAPTIVE_DOWNGRADE_SUSTAIN_MS - 100
    expect(dropCtrl.evaluate(now).resolvedQuality).toBe('sharp') // not yet 2.5s
    now = 20_100 + ADAPTIVE_DOWNGRADE_SUSTAIN_MS
    const downSmooth = dropCtrl.evaluate(now)
    expect(downSmooth.changed).toBe(true)
    expect(downSmooth.resolvedQuality).toBe('smooth')

    // 3. Sustained high ACK latency also downgrades fast and expires when stale
    const ackCtrl = createAdaptiveQualityController({ initialMode: 'auto', now: () => now })
    now = 40_000
    expect(ackCtrl.recordNetPong(5, now).resolvedQuality).toBe('sharp')
    now = 41_000
    ackCtrl.recordAckLatency(120, now) // starts severe downgrade timer at 41_000
    now = 41_000 + ADAPTIVE_DOWNGRADE_SUSTAIN_MS
    const ackDown = ackCtrl.recordAckLatency(110, now)
    expect(ackDown.changed).toBe(true)
    expect(ackDown.resolvedQuality).toBe('smooth')
  })

  it('enforces conservative 8s upgrade hysteresis, 6s anti-flap cooldown, and one-tier-at-a-time recovery', () => {
    let now = 1_000
    const ctrl = createAdaptiveQualityController({ initialMode: 'auto', now: () => now })

    // Initial high RTT -> fast-picks smooth at t=1_000
    expect(ctrl.recordNetPong(95, now).resolvedQuality).toBe('smooth')

    // Link improves to 8ms right away; pump EMA down <= 50ms
    now = 2_000
    ctrl.recordNetPong(8, now) // EMA = 64.55
    now = 3_000
    ctrl.recordNetPong(8, now) // EMA = 44.76 (<= 50 -> upgrade timer starts at 3_000!)
    expect(ctrl.getSnapshot(now).resolvedQuality).toBe('smooth')

    // At +5s (t=8_000) -> cooldown passed (7s >= 6s), but sustain only 5s (< 8s) -> still smooth!
    now = 8_000
    expect(ctrl.recordNetPong(8, now).resolvedQuality).toBe('smooth')

    // At +7.9s (t=10_900) -> still smooth!
    now = 3_000 + ADAPTIVE_UPGRADE_SUSTAIN_MS - 100
    expect(ctrl.recordNetPong(8, now).resolvedQuality).toBe('smooth')

    // At +8.0s (t=11_000) -> steps up ONE tier to balanced (NOT straight to sharp!)
    now = 3_000 + ADAPTIVE_UPGRADE_SUSTAIN_MS
    const upBalanced = ctrl.recordNetPong(8, now)
    expect(upBalanced.changed).toBe(true)
    expect(upBalanced.resolvedQuality).toBe('balanced')

    // Next step up (balanced -> sharp) requires ANOTHER 8s clean < 18ms
    now = 12_000
    expect(ctrl.recordNetPong(6, now).resolvedQuality).toBe('balanced') // upgrade timer starts at 12_000
    now = 12_000 + ADAPTIVE_UPGRADE_SUSTAIN_MS - 500
    expect(ctrl.recordNetPong(6, now).resolvedQuality).toBe('balanced')
    now = 12_000 + ADAPTIVE_UPGRADE_SUSTAIN_MS
    const upSharp = ctrl.recordNetPong(6, now)
    expect(upSharp.changed).toBe(true)
    expect(upSharp.resolvedQuality).toBe('sharp')

    // Explicit cooldown test: custom short sustain (2s) STILL waits for 6s cooldown after tier change!
    let t = 50_000
    const cooldownCtrl = createAdaptiveQualityController({
      initialMode: 'auto',
      upgradeSustainMs: 2_000,
      tierChangeCooldownMs: ADAPTIVE_TIER_COOLDOWN_MS,
      now: () => t,
    })
    expect(cooldownCtrl.recordNetPong(80, t).resolvedQuality).toBe('smooth')
    t = 50_500
    cooldownCtrl.recordNetPong(5, t)
    cooldownCtrl.recordNetPong(5, t + 100) // EMA < 50 -> upgrade timer starts at 50_600
    t = 53_500 // 2.9s sustained >= 2s, BUT only 3.5s since tier change (< 6s cooldown)!
    expect(cooldownCtrl.recordNetPong(5, t).resolvedQuality).toBe('smooth')
    t = 56_000 // 6.0s since tier change -> now allowed to upgrade!
    expect(cooldownCtrl.recordNetPong(5, t).resolvedQuality).toBe('balanced')
  })

  it('locks resolvedQuality on manual presets while still reporting rttMs, and fast-picks when switching back to auto', () => {
    let now = 1_000
    const ctrl = createAdaptiveQualityController({ initialMode: 'sharp', now: () => now })
    expect(ctrl.getSnapshot().qualityMode).toBe('sharp')
    expect(ctrl.getSnapshot().resolvedQuality).toBe('sharp')

    // Extreme RTT and drops do NOT alter manual sharp lock, but rttMs IS tracked!
    const r1 = ctrl.recordNetPong(120, now)
    expect(r1.changed).toBe(false)
    expect(r1.resolvedQuality).toBe('sharp')
    expect(r1.rttMs).toBe(120)

    now += 5_000
    for (let i = 0; i < 10; i += 1) ctrl.recordFrameDropped(now)
    expect(ctrl.evaluate(now + 5_000).resolvedQuality).toBe('sharp')

    // Switching back to 'auto' immediately fast-picks based on probed RTT/drops!
    const switched = ctrl.setQualityMode('auto', now + 5_000)
    expect(switched.changed).toBe(true)
    expect(switched.qualityMode).toBe('auto')
    expect(switched.resolvedQuality).toBe('smooth')
  })

  it('schedules immediate + periodic netPing probes, pauses/resumes cleanly, and rejects duplicate pongs', () => {
    vi.useFakeTimers()
    let now = 10_000
    const sentPings: number[] = []
    const scheduler = createWsNetPingScheduler({
      intervalMs: 4_000,
      now: () => now,
      sendPing: ts => sentPings.push(ts),
    })

    scheduler.start()
    expect(sentPings).toEqual([10_000])

    now = 10_012
    expect(scheduler.handlePong(10_000)).toBe(12)
    // Duplicate pong for same ts ignored
    expect(scheduler.handlePong(10_000)).toBeUndefined()

    // Periodic probe after 4s
    now = 14_000
    vi.advanceTimersByTime(4_000)
    expect(sentPings).toEqual([10_000, 14_000])

    // Pause halts pings
    scheduler.pause()
    now = 22_000
    vi.advanceTimersByTime(8_000)
    expect(sentPings).toEqual([10_000, 14_000])

    // Resume fires immediate probe & restarts interval
    scheduler.resume()
    expect(sentPings).toEqual([10_000, 14_000, 22_000])

    scheduler.dispose()
    now = 30_000
    vi.advanceTimersByTime(8_000)
    expect(sentPings).toEqual([10_000, 14_000, 22_000])
  })

  it('probes active WS RTT via netPing/netPong, fast-picks sharp/smooth in quality=auto, and supports live setQuality switching', async () => {
    const mock = await startMockCdpServer('https://auto-quality.example.com/')
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'auto-q-profile',
        name: 'Auto Quality Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'auto-q-profile',
    })

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async () => ({ principal: { accountId: 'owner', role: 'admin' }, policy: FULL_POLICY }),
      detectH264CapabilitiesFn: async () => ({ available: false }),
      netPingIntervalMs: 60_000,
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const { port } = httpServer.address() as AddressInfo

    // 1. Low-RTT local client connects with ?quality=auto&dpr=2 -> replies netPong immediately -> fast-picks 'sharp'!
    const wsFast = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&width=800&height=600&dpr=2&binary=1&quality=auto`,
    )
    const fastMsgs: Array<Record<string, unknown>> = []
    wsFast.on('message', (data, isBinary) => {
      if (isBinary) return
      const parsed = JSON.parse(String(data)) as Record<string, unknown>
      fastMsgs.push(parsed)
      if (parsed.type === 'netPing' && typeof parsed.ts === 'number') {
        wsFast.send(JSON.stringify({ type: 'netPong', ts: parsed.ts }))
      }
    })
    await new Promise<void>(resolve => wsFast.once('open', resolve))
    cleanups.push(async () => {
      if (wsFast.readyState === WebSocket.OPEN) wsFast.close()
    })
    await new Promise(r => setTimeout(r, 90))

    expect(fastMsgs.some(m => m.type === 'netPing')).toBe(true)
    const sharpState = fastMsgs.find(m =>
      m.type === 'streamState' && m.qualityMode === 'auto' && m.resolvedQuality === 'sharp'
    )
    expect(sharpState).toBeDefined()
    expect(typeof sharpState!.rttMs).toBe('number')
    expect(
      mock.calls.some(c =>
        c.method === 'Page.startScreencast' && c.params.quality === 80 && c.params.maxWidth === 1600
      ),
    )
      .toBe(true)

    // Switch live to manual 'smooth' -> screencast restarts at quality 50 & maxWidth 800
    wsFast.send(JSON.stringify({ type: 'setQuality', quality: 'smooth' }))
    await new Promise(r => setTimeout(r, 70))
    expect(
      fastMsgs.some(m => m.type === 'streamState' && m.qualityMode === 'smooth' && m.resolvedQuality === 'smooth'),
    ).toBe(true)
    expect(
      mock.calls.some(c => c.method === 'Page.startScreencast' && c.params.quality === 50 && c.params.maxWidth === 800),
    )
      .toBe(true)

    // Switch live back to 'auto' -> fast-picks 'sharp' immediately from probed low RTT!
    const countBeforeBackToAuto = fastMsgs.length
    wsFast.send(JSON.stringify({ type: 'setQuality', quality: 'auto' }))
    await new Promise(r => setTimeout(r, 70))
    const afterBackToAuto = fastMsgs.slice(countBeforeBackToAuto)
    expect(
      afterBackToAuto.some(m => m.type === 'streamState' && m.qualityMode === 'auto' && m.resolvedQuality === 'sharp'),
    ).toBe(true)

    // 2. High-RTT client (>65ms) fast-picks 'smooth' right on first netPong!
    const wsSlow = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&width=800&height=600&dpr=2&binary=1&quality=auto`,
    )
    const slowMsgs: Array<Record<string, unknown>> = []
    wsSlow.on('message', (data, isBinary) => {
      if (isBinary) return
      const parsed = JSON.parse(String(data)) as Record<string, unknown>
      slowMsgs.push(parsed)
      if (parsed.type === 'netPing') {
        // Simulate 95ms network RTT
        wsSlow.send(JSON.stringify({ type: 'netPong', ts: Date.now() - 95 }))
      }
    })
    await new Promise<void>(resolve => wsSlow.once('open', resolve))
    cleanups.push(async () => {
      if (wsSlow.readyState === WebSocket.OPEN) wsSlow.close()
    })
    await new Promise(r => setTimeout(r, 90))

    const smoothState = slowMsgs.find(m =>
      m.type === 'streamState' && m.qualityMode === 'auto' && m.resolvedQuality === 'smooth'
    )
    expect(smoothState).toBeDefined()
    expect(Number(smoothState!.rttMs)).toBeGreaterThanOrEqual(80)
  })
})
