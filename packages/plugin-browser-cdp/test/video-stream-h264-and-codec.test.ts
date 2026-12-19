import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  AnnexBAccessUnitSplitter,
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  buildFfmpegH264Args,
  clampStreamDpr,
  decodeBinaryH264Frame,
  decodeBinaryScreencastFrame,
  decodeBinaryStreamPacket,
  deriveAvcCodecFromSps,
  detectH264EncoderCapabilities,
  encodeBinaryH264Frame,
  encodeBinaryScreencastFrame,
  findNextAnnexBStartCode,
  getActiveH264EncoderProcessCount,
  getStreamQualityConfig,
  H264StreamEncoder,
  parseAnnexBNalUnits,
  resetH264EncoderCapabilitiesCache,
  SCREENCAST_BINARY_FRAME_TYPE_H264,
  SCREENCAST_BINARY_FRAME_TYPE_IMAGE,
  SCREENCAST_BINARY_HEADER_BYTES,
  SCREENCAST_H264_FLAG_KEYFRAME,
} from '../src/index.js'

const FULL_POLICY = { isAdmin: true, can: () => true }

function makeFakeFfmpegProcess() {
  const child = new EventEmitter() as ChildProcess & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    killed: boolean
    exitCode: number | null
    signalCode: NodeJS.Signals | null
  }
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = false
  child.exitCode = null
  child.signalCode = null
  child.kill = ((signal?: NodeJS.Signals | number) => {
    child.killed = true
    child.signalCode = typeof signal === 'string' ? signal : 'SIGTERM'
    queueMicrotask(() => child.emit('exit', null, child.signalCode))
    return true
  }) as ChildProcess['kill']
  return child
}

async function startMockCdpServer(url = 'https://example.com/') {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
  let activeSocket: WebSocket | undefined

  wss.on('connection', ws => {
    activeSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> }
      calls.push({ method: msg.method, params: msg.params ?? {} })
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      if (msg.method === 'Target.getTargets') {
        return reply({ targetInfos: [{ targetId: 't-1', type: 'page', title: 'Test', url }] })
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
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/video`,
    calls,
    pushLiveFrame(sessionId: number, width = 1280, height = 800) {
      activeSocket?.send(
        JSON.stringify({
          method: 'Page.screencastFrame',
          sessionId: 'cdp-s-1',
          params: {
            data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString('base64'),
            sessionId,
            metadata: { deviceWidth: width, deviceHeight: height, pageScaleFactor: 1, timestamp: Date.now() / 1000 },
          },
        }),
      )
    },
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('Phase 2 binary H.264 codec, quality presets, Annex-B parser & ffmpeg encoder', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    resetH264EncoderCapabilitiesCache()
    vi.restoreAllMocks()
  })

  it('round-trips binary type=2 H.264 frames while staying 100% backward-compatible with type=1 image & legacy #904 packets', () => {
    const h264KeyPayload = Uint8Array.from([
      0x00,
      0x00,
      0x00,
      0x01,
      0x67,
      0x42,
      0xe0,
      0x1f,
      0x00,
      0x00,
      0x00,
      0x01,
      0x65,
      0x88,
    ])
    const keyPacket = encodeBinaryH264Frame({
      seq: 77,
      deviceWidth: 1440,
      deviceHeight: 900,
      pageScaleFactor: 1.5,
      isKeyframe: true,
      data: h264KeyPayload,
    })
    expect(keyPacket.byteLength).toBe(SCREENCAST_BINARY_HEADER_BYTES + h264KeyPayload.byteLength)
    expect(keyPacket[12]).toBe(SCREENCAST_BINARY_FRAME_TYPE_H264)
    expect(keyPacket[13]).toBe(SCREENCAST_H264_FLAG_KEYFRAME)

    const decodedKey = decodeBinaryH264Frame(keyPacket)
    expect(decodedKey).toBeDefined()
    expect(decodedKey!.frameType).toBe(SCREENCAST_BINARY_FRAME_TYPE_H264)
    expect(decodedKey!.seq).toBe(77)
    expect(decodedKey!.deviceWidth).toBe(1440)
    expect(decodedKey!.deviceHeight).toBe(900)
    expect(decodedKey!.pageScaleFactor).toBe(1.5)
    expect(decodedKey!.isKeyframe).toBe(true)
    expect(Array.from(decodedKey!.data)).toEqual(Array.from(h264KeyPayload))

    // decodeBinaryScreencastFrame rejects type=2 H.264 packets cleanly
    expect(decodeBinaryScreencastFrame(keyPacket)).toBeUndefined()

    const deltaPayload = Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22])
    const deltaPacket = encodeBinaryH264Frame({
      seq: 78,
      deviceWidth: 1440,
      deviceHeight: 900,
      isKeyframe: false,
      data: deltaPayload,
    })
    const unifiedDelta = decodeBinaryStreamPacket(deltaPacket)
    expect(unifiedDelta?.kind).toBe('h264')
    if (unifiedDelta?.kind === 'h264') {
      expect(unifiedDelta.isKeyframe).toBe(false)
      expect(unifiedDelta.flags).toBe(0)
      expect(unifiedDelta.seq).toBe(78)
    }

    // Legacy #904 JPEG wire header had [12]=1 and [13]=0 -> still decodes cleanly as type=1 image/jpeg
    const jpegPacket = encodeBinaryScreencastFrame({
      seq: 12,
      deviceWidth: 1280,
      deviceHeight: 720,
      pageScaleFactor: 1,
      format: 'jpeg',
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
    })
    expect(jpegPacket[12]).toBe(SCREENCAST_BINARY_FRAME_TYPE_IMAGE)
    const legacyPacket = Uint8Array.from(jpegPacket)
    legacyPacket[13] = 0
    const decodedLegacy = decodeBinaryStreamPacket(legacyPacket)
    expect(decodedLegacy?.kind).toBe('image')
    if (decodedLegacy?.kind === 'image') {
      expect(decodedLegacy.format).toBe('jpeg')
      expect(decodedLegacy.mimeType).toBe('image/jpeg')
      expect(decodedLegacy.seq).toBe(12)
    }
    expect(decodeBinaryH264Frame(jpegPacket)).toBeUndefined()
  })

  it('enforces smooth / balanced / sharp quality presets for DPR, JPEG quality, and H.264 bitrate', () => {
    expect(getStreamQualityConfig('smooth')).toEqual({
      preset: 'smooth',
      maxDpr: 1,
      jpegQuality: 50,
      h264BitrateKbps: 2000,
    })
    expect(getStreamQualityConfig('balanced')).toEqual({
      preset: 'balanced',
      maxDpr: 1.5,
      jpegQuality: 64,
      h264BitrateKbps: 4000,
    })
    expect(getStreamQualityConfig('sharp')).toEqual({
      preset: 'sharp',
      maxDpr: 2,
      jpegQuality: 80,
      h264BitrateKbps: 8000,
    })

    expect(clampStreamDpr(2.5, 'smooth')).toBe(1)
    expect(clampStreamDpr(2.5, 'balanced')).toBe(1.5)
    expect(clampStreamDpr(2.5, 'sharp')).toBe(2)
    expect(buildFfmpegH264Args('libx264', 8000)).toContain('8000k')
    expect(buildFfmpegH264Args('h264_videotoolbox', 2000)).toContain('2000k')
  })

  it('parses Annex-B 3/4-byte start codes across chunk boundaries, caches SPS+PPS, and prepends them to subsequent IDR keyframes', () => {
    const sps = Uint8Array.from([0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01]) // NAL 7 (Baseline 3.1 -> avc1.42E01F)
    const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80]) // NAL 8
    const idr1 = Uint8Array.from([0x65, 0x88, 0x84, 0x01]) // NAL 5, first_mb_in_slice=0 (bit 7 = 1)
    const delta1 = Uint8Array.from([0x41, 0x9a, 0x11, 0x22]) // NAL 1, first_mb_in_slice=0
    const idr2NoHeaders = Uint8Array.from([0x65, 0x88, 0x99, 0x77]) // NAL 5 WITHOUT SPS/PPS

    expect(deriveAvcCodecFromSps(sps)).toBe('avc1.42E01F')
    expect(deriveAvcCodecFromSps(pps)).toBeUndefined()

    // Concatenate stream with mixed 4-byte and 3-byte start codes
    const stream = Uint8Array.from([
      0x00,
      0x00,
      0x00,
      0x01,
      ...sps,
      0x00,
      0x00,
      0x01,
      ...pps,
      0x00,
      0x00,
      0x00,
      0x01,
      ...idr1,
      0x00,
      0x00,
      0x01,
      ...delta1,
      0x00,
      0x00,
      0x00,
      0x01,
      ...idr2NoHeaders,
    ])

    expect(findNextAnnexBStartCode(stream, 0)).toEqual({ index: 0, length: 4 })
    const rawNals = parseAnnexBNalUnits(stream)
    expect(rawNals.map(n => n.nalType)).toEqual([7, 8, 5, 1, 5])

    // Feed 3 bytes at a time to stress-test arbitrary chunk boundaries across start codes!
    const splitter = new AnnexBAccessUnitSplitter()
    const emitted = []
    for (let i = 0; i < stream.byteLength; i += 3) {
      emitted.push(...splitter.push(stream.subarray(i, Math.min(stream.byteLength, i + 3))))
    }
    emitted.push(...splitter.flush())

    expect(emitted).toHaveLength(3)
    expect(emitted[0]!.isKeyframe).toBe(true)
    expect(emitted[0]!.codec).toBe('avc1.42E01F')
    expect(emitted[0]!.nalTypes).toEqual([7, 8, 5])

    expect(emitted[1]!.isKeyframe).toBe(false)
    expect(emitted[1]!.nalTypes).toEqual([1])

    // Second IDR omitted SPS/PPS on wire -> splitter MUST prepend cached SPS + PPS automatically!
    expect(emitted[2]!.isKeyframe).toBe(true)
    expect(emitted[2]!.nalTypes).toEqual([7, 8, 5])
    expect(parseAnnexBNalUnits(emitted[2]!.data).map(n => n.nalType)).toEqual([7, 8, 5])
  })

  it('prefers zero-latency libx264 (with VideoToolbox fallback on macOS), supports VideoToolbox-only macOS, and reports available:false when ffmpeg is absent', async () => {
    const macCaps = await detectH264EncoderCapabilities({
      platform: 'darwin',
      execFileFn: ((_cmd: string, _args: unknown, _opts: unknown, cb: (e: Error | null, out: string) => void) => {
        cb(null, ' V..... h264_videotoolbox\n V..... libx264\n')
      }) as never,
    })
    expect(macCaps).toEqual({
      available: true,
      ffmpegPath: 'ffmpeg',
      encoder: 'libx264',
      fallbackEncoder: 'h264_videotoolbox',
    })

    const macVtOnlyCaps = await detectH264EncoderCapabilities({
      platform: 'darwin',
      execFileFn: ((_cmd: string, _args: unknown, _opts: unknown, cb: (e: Error | null, out: string) => void) => {
        cb(null, ' V..... h264_videotoolbox\n')
      }) as never,
    })
    expect(macVtOnlyCaps).toEqual({
      available: true,
      ffmpegPath: 'ffmpeg',
      encoder: 'h264_videotoolbox',
    })

    const linuxCaps = await detectH264EncoderCapabilities({
      platform: 'linux',
      execFileFn: ((_cmd: string, _args: unknown, _opts: unknown, cb: (e: Error | null, out: string) => void) => {
        cb(null, ' V..... libx264\n')
      }) as never,
    })
    expect(linuxCaps).toEqual({
      available: true,
      ffmpegPath: 'ffmpeg',
      encoder: 'libx264',
    })

    const missingCaps = await detectH264EncoderCapabilities({
      platform: 'linux',
      execFileFn: ((_cmd: string, _args: unknown, _opts: unknown, cb: (e: Error | null, out: string) => void) => {
        cb(new Error('ENOENT ffmpeg'), '')
      }) as never,
    })
    expect(missingCaps.available).toBe(false)
  })

  it('restarts ffmpeg on dimension change, falls back from videotoolbox to libx264 on startup exit, and leaves ZERO orphans', async () => {
    const spawned: Array<
      { readonly args: readonly string[]; readonly proc: ReturnType<typeof makeFakeFfmpegProcess> }
    > = []
    const chunks: Array<{ seq: number; isKeyframe: boolean; width: number; height: number }> = []

    const encoder = new H264StreamEncoder({
      ffmpegPath: 'ffmpeg',
      encoder: 'h264_videotoolbox',
      fallbackEncoder: 'libx264',
      idleFlushMs: 5,
      spawnFn: (_cmd, args) => {
        const proc = makeFakeFfmpegProcess()
        spawned.push({ args, proc })
        return proc
      },
      onChunk: c => chunks.push({ seq: c.seq, isKeyframe: c.isKeyframe, width: c.deviceWidth, height: c.deviceHeight }),
    })

    const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
    encoder.pushJpegFrame({ seq: 1, deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, data: jpegB64 })
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.args).toContain('h264_videotoolbox')
    expect(getActiveH264EncoderProcessCount()).toBe(1)

    // Hardware encoder exits before producing a frame -> auto-falls back to libx264!
    spawned[0]!.proc.exitCode = 1
    spawned[0]!.proc.emit('exit', 1, null)
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.args).toContain('libx264')
    expect(encoder.encoder).toBe('libx264')

    // Emit valid SPS + PPS + IDR from fallback ffmpeg stdout
    spawned[1]!.proc.stdout.write(
      Buffer.from([
        0x00,
        0x00,
        0x00,
        0x01,
        0x67,
        0x42,
        0xe0,
        0x1f,
        0x00,
        0x00,
        0x00,
        0x01,
        0x68,
        0xce,
        0x3c,
        0x80,
        0x00,
        0x00,
        0x00,
        0x01,
        0x65,
        0x88,
        0x84,
        0x01,
      ]),
    )
    await new Promise(r => setTimeout(r, 25))
    expect(chunks.length).toBe(1)
    expect(chunks[0]!.isKeyframe).toBe(true)

    // Viewport dimension change restarts ffmpeg and kills old child cleanly
    encoder.pushJpegFrame({ seq: 2, deviceWidth: 1024, deviceHeight: 768, pageScaleFactor: 1, data: jpegB64 })
    expect(spawned).toHaveLength(3)
    expect(spawned[1]!.proc.killed).toBe(true)

    // Disposing guarantees 0 orphan ffmpeg processes!
    encoder.dispose()
    await new Promise(r => setTimeout(r, 15))
    expect(spawned[2]!.proc.killed).toBe(true)
    expect(getActiveH264EncoderProcessCount()).toBe(0)
  })

  it('streams H.264 type=2 chunks over WS, supports live setTransport/setQuality switching, smart auto defaults, and kills ffmpeg on pause/close', async () => {
    const mock = await startMockCdpServer('https://app.example.com/')
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'h264-profile',
        name: 'H264 Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'h264-profile',
    })

    const fakeProcs: Array<ReturnType<typeof makeFakeFfmpegProcess>> = []
    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async () => ({ principal: { accountId: 'owner', role: 'admin' }, policy: FULL_POLICY }),
      detectH264CapabilitiesFn: async () => ({ available: true, ffmpegPath: 'ffmpeg', encoder: 'libx264' }),
      createH264EncoderFn: opts =>
        new H264StreamEncoder({
          ...opts,
          idleFlushMs: 5,
          spawnFn: () => {
            const p = makeFakeFfmpegProcess()
            fakeProcs.push(p)
            return p
          },
        }),
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const { port } = httpServer.address() as AddressInfo

    // 1. Remote Mesh auto mode -> chooses H.264 with autoReason='remote-bandwidth'
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&transport=auto&remote=1&quality=smooth`,
    )
    ws.binaryType = 'arraybuffer'
    const jsonMsgs: Array<Record<string, unknown>> = []
    const h264Frames: Array<{ seq: number; isKeyframe: boolean }> = []
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const bytes = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data as ArrayBuffer)
        const parsed = decodeBinaryStreamPacket(bytes)
        if (parsed?.kind === 'h264') {
          h264Frames.push({ seq: parsed.seq, isKeyframe: parsed.isKeyframe })
        }
      } else {
        jsonMsgs.push(JSON.parse(String(data)) as Record<string, unknown>)
      }
    })
    await new Promise<void>(resolve => ws.once('open', resolve))
    await new Promise(r => setTimeout(r, 60))

    expect(
      jsonMsgs.some(m =>
        m.type === 'transport' && m.activeTransport === 'h264' && m.autoReason === 'remote-bandwidth'
        && m.qualityPreset === 'smooth'
      ),
    ).toBe(true)

    // Push a CDP frame -> pipes into ffmpeg -> emit Annex-B IDR -> arrives as type=2 binary H.264 packet!
    mock.pushLiveFrame(1, 1280, 800)
    await new Promise(r => setTimeout(r, 30))
    expect(fakeProcs.length).toBeGreaterThanOrEqual(1)
    fakeProcs[fakeProcs.length - 1]!.stdout.write(
      Buffer.from([
        0x00,
        0x00,
        0x00,
        0x01,
        0x67,
        0x42,
        0xe0,
        0x1f,
        0x00,
        0x00,
        0x00,
        0x01,
        0x68,
        0xce,
        0x3c,
        0x80,
        0x00,
        0x00,
        0x00,
        0x01,
        0x65,
        0x88,
        0x84,
        0x01,
      ]),
    )
    await new Promise(r => setTimeout(r, 40))
    expect(h264Frames.length).toBeGreaterThanOrEqual(1)
    expect(h264Frames[0]!.isKeyframe).toBe(true)

    // Live setQuality('sharp') restarts screencast with JPEG quality 80
    ws.send(JSON.stringify({ type: 'setQuality', quality: 'sharp' }))
    await new Promise(r => setTimeout(r, 50))
    expect(mock.calls.some(c => c.method === 'Page.startScreencast' && c.params.quality === 80)).toBe(true)

    // Live setTransport('binary') kills ffmpeg cleanly without dropping WS input!
    ws.send(JSON.stringify({ type: 'setTransport', transport: 'binary' }))
    ws.send(JSON.stringify({ type: 'click', x: 50, y: 60 }))
    await new Promise(r => setTimeout(r, 60))
    expect(jsonMsgs.some(m => m.type === 'transport' && m.activeTransport === 'binary')).toBe(true)
    expect(mock.calls.some(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed')).toBe(true)
    expect(getActiveH264EncoderProcessCount()).toBe(0)

    // Switch back to h264, then pause -> kills ffmpeg immediately
    ws.send(JSON.stringify({ type: 'setTransport', transport: 'h264' }))
    await new Promise(r => setTimeout(r, 40))
    mock.pushLiveFrame(2, 1280, 800)
    await new Promise(r => setTimeout(r, 30))
    expect(getActiveH264EncoderProcessCount()).toBe(1)

    ws.send(JSON.stringify({ type: 'pause' }))
    await new Promise(r => setTimeout(r, 40))
    expect(getActiveH264EncoderProcessCount()).toBe(0)

    ws.close()
    await new Promise(r => setTimeout(r, 30))
    expect(getActiveH264EncoderProcessCount()).toBe(0)
  })
})
