import http from 'node:http'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isGuestBlockedApiPath,
  LOCAL_OWNER_PRINCIPAL,
  type ManagerPrincipal,
} from '../packages/cli/src/cli/manager-auth-principal.js'
import { createMobileAdbCapabilityAdapter } from '../packages/cli/src/mesh/adb-capability-adapter.js'
import { createDesktopCuaCapabilityAdapter } from '../packages/cli/src/mesh/cua-capability-adapter.js'
import {
  clearCuaSnapshotGeometryCache,
  emitPaneVisualEffect,
  emitRemoteMeshCapabilityVisualEffect,
  handlePaneEffectsHttpRequest,
  PANE_EFFECTS_EMIT_PATH,
  PANE_EFFECTS_STREAM_PATH,
  PaneEffectsHub,
  type PaneVisualEffectEvent,
  sanitizePaneEffectLabel,
  setDefaultPaneEffectsHub,
} from '../packages/cli/src/pane-effects/index.js'
import { BrowserCdpSessionService } from '../packages/plugin-browser-cdp/src/session-service.js'
import type { CdpClient } from '../packages/plugin-browser-cdp/src/cdp-client.js'

const GUEST_PRINCIPAL: ManagerPrincipal = {
  kind: 'guest',
  shareId: 'share-1',
  role: 'viewer',
  scope: {
    kind: 'session',
    providerId: 'codex',
    remoteSessionId: 'sess-1',
    allowLiveStream: true,
  },
}

const VIEWER_PRINCIPAL: ManagerPrincipal = {
  kind: 'member',
  accountId: 'acc-viewer',
  role: 'viewer',
  displayName: 'Viewer',
}

const MEMBER_PRINCIPAL: ManagerPrincipal = {
  kind: 'member',
  accountId: 'acc-member',
  role: 'member',
  displayName: 'Member',
}

function createFakeCdpClient(): CdpClient {
  const emitter = new EventEmitter()
  const fake = Object.assign(emitter, {
    connect: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getBrowserVersion: vi.fn(async () => ({ product: 'Chrome/134.0' })),
    listTargets: vi.fn(async () => [
      { targetId: 't-1', type: 'page', title: 'CordisX Docs', url: 'https://cordisx.dev', active: true },
    ]),
    createTarget: vi.fn(async () => 't-1'),
    activateTarget: vi.fn(async () => {}),
    attachToTarget: vi.fn(async () => 'cdp-sess-1'),
    closeTarget: vi.fn(async () => {}),
    navigate: vi.fn(async () => {}),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    setViewport: vi.fn(async () => {}),
    dispatchMouseEvent: vi.fn(async () => {}),
    dispatchKeyEvent: vi.fn(async () => {}),
    insertText: vi.fn(async () => {}),
    send: vi.fn(async (method: string) => {
      if (method === 'DOM.getNodeForLocation') {
        return { nodeId: 42, backendNodeId: 10042 }
      }
      if (method === 'DOM.describeNode') {
        return {
          node: {
            nodeId: 42,
            localName: 'button',
            nodeName: 'BUTTON',
            attributes: ['id', 'submit-review'],
            children: [{ nodeName: '#text', nodeValue: '提交审核' }],
          },
        }
      }
      if (method === 'DOM.getBoxModel') {
        return {
          model: {
            border: [420, 180, 540, 180, 540, 216, 420, 216],
          },
        }
      }
      if (method === 'CSS.getComputedStyleForNode') {
        return { computedStyle: [{ name: 'color', value: 'rgb(20, 20, 22)' }] }
      }
      return {}
    }),
    startScreencast: vi.fn(async () => ({ stop: vi.fn(async () => {}) })),
  })
  return fake as unknown as CdpClient
}

async function startTestEffectsServer(
  hub: PaneEffectsHub,
  principalRef: { current: ManagerPrincipal },
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void handlePaneEffectsHttpRequest({
      request: req,
      response: res,
      url,
      principal: principalRef.current,
      hub,
      keepAliveMs: 30_000,
    }).then(handled => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404)
        res.end('not found')
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind test HTTP server')
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

describe('PaneEffectsHub, SSE routes, secret redaction & capability emission hooks', () => {
  afterEach(() => {
    clearCuaSnapshotGeometryCache()
    setDefaultPaneEffectsHub(undefined)
  })

  it('filters subscriptions by nodeId, paneType, targetKey and replays ring buffer since Last-Event-ID', () => {
    let clock = 1_700_000_000_000
    const hub = new PaneEffectsHub({ capacity: 16, now: () => ++clock })
    const receivedCua: PaneVisualEffectEvent[] = []
    const receivedBrowser: PaneVisualEffectEvent[] = []

    const unsubCua = hub.subscribe(
      event => receivedCua.push(event),
      { nodeId: 'node-mac', paneType: 'desktop-cua', targetKey: '844:10725' },
    )
    const unsubBrowser = hub.subscribe(
      event => receivedBrowser.push(event),
      { paneType: 'browser-cdp' },
    )

    const e1 = hub.emit({
      nodeId: 'node-mac',
      paneType: 'desktop-cua',
      targetKey: '844:10725',
      actor: 'ai',
      action: 'click',
      x: 320,
      y: 210,
    })
    hub.emit({
      nodeId: 'node-other',
      paneType: 'desktop-cua',
      targetKey: '844:10725',
      actor: 'ai',
      action: 'click',
      x: 100,
      y: 100,
    })
    const e3 = hub.emit({
      nodeId: 'node-mac',
      paneType: 'desktop-cua',
      targetKey: '844:10725',
      actor: 'ai',
      action: 'scroll',
      x: 320,
      y: 210,
      deltaY: 160,
    })
    hub.emit({
      nodeId: 'node-mac',
      paneType: 'browser-cdp',
      targetKey: 'bs-123',
      actor: 'ai',
      action: 'click',
      x: 500,
      y: 120,
    })

    expect(receivedCua.map(e => e.id)).toEqual([e1.id, e3.id])
    expect(receivedBrowser).toHaveLength(1)
    expect(receivedBrowser[0]?.paneType).toBe('browser-cdp')

    // Replay since e1 returns only e3 for that filter
    const replay = hub.getRecent({ nodeId: 'node-mac', paneType: 'desktop-cua' }, { sinceId: e1.id })
    expect(replay.map(e => e.id)).toEqual([e3.id])

    unsubCua()
    unsubBrowser()
    expect(hub.subscriberCount).toBe(0)
  })

  it('strictly redacts raw passwords, API keys, JWTs, and unmasked typing labels', () => {
    expect(sanitizePaneEffectLabel('type', 'MySuperSecretPassword!99')).toBe('输入文本')
    expect(sanitizePaneEffectLabel('type', 'MySuperSecretPassword!99', 24)).toBe('输入 24 字')
    expect(sanitizePaneEffectLabel('type', '输入 8 字')).toBe('输入 8 字')

    const redactedKey = sanitizePaneEffectLabel('highlight', 'Token sk-proj-abcd1234567890efgh')
    expect(redactedKey).not.toContain('sk-proj-abcd1234567890efgh')
    expect(redactedKey).toContain('[redacted]')

    const redactedPwd = sanitizePaneEffectLabel('highlight', 'password=hunter2secret')
    expect(redactedPwd).not.toContain('hunter2secret')
    expect(redactedPwd).toContain('[redacted]')

    const redactedBearer = sanitizePaneEffectLabel('highlight', 'Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig')
    expect(redactedBearer).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })

  it('serves authenticated RBAC-gated SSE stream and POST emit endpoint while blocking guests and viewers', async () => {
    expect(isGuestBlockedApiPath(PANE_EFFECTS_STREAM_PATH)).toBe(true)
    expect(isGuestBlockedApiPath(PANE_EFFECTS_EMIT_PATH)).toBe(true)

    const hub = new PaneEffectsHub()
    const principalRef: { current: ManagerPrincipal } = { current: GUEST_PRINCIPAL }
    const server = await startTestEffectsServer(hub, principalRef)
    try {
      // 1. Guest blocked on both GET stream and POST emit
      const guestStreamRes = await fetch(`${server.baseUrl}${PANE_EFFECTS_STREAM_PATH}?paneType=desktop-cua`)
      expect(guestStreamRes.status).toBe(403)
      const guestEmitRes = await fetch(`${server.baseUrl}${PANE_EFFECTS_EMIT_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paneType: 'desktop-cua', action: 'click', x: 10, y: 20 }),
      })
      expect(guestEmitRes.status).toBe(403)

      // 2. Viewer blocked from POST emit, allowed on GET SSE stream
      principalRef.current = VIEWER_PRINCIPAL
      const viewerEmitRes = await fetch(`${server.baseUrl}${PANE_EFFECTS_EMIT_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paneType: 'desktop-cua', action: 'click', x: 10, y: 20 }),
      })
      expect(viewerEmitRes.status).toBe(403)

      const controller = new AbortController()
      const sseResponse = await fetch(
        `${server.baseUrl}${PANE_EFFECTS_STREAM_PATH}?nodeId=node-1&paneType=desktop-cua`,
        { signal: controller.signal },
      )
      expect(sseResponse.status).toBe(200)
      expect(sseResponse.headers.get('content-type')).toContain('text/event-stream')

      const reader = sseResponse.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const readUntil = async (needle: string): Promise<string> => {
        while (!buffer.includes(needle)) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
        }
        return buffer
      }

      await readUntil('event: connected')

      // 3. Authenticated member emits via POST (and secret text is strictly redacted)
      principalRef.current = MEMBER_PRINCIPAL
      const emitRes = await fetch(`${server.baseUrl}${PANE_EFFECTS_EMIT_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          nodeId: 'node-1',
          paneType: 'desktop-cua',
          actor: 'ai',
          action: 'type',
          label: 'raw-password-never-shown',
          textLength: 11,
        }),
      })
      expect(emitRes.status).toBe(200)
      const emitJson = (await emitRes.json()) as { ok: boolean; event: PaneVisualEffectEvent }
      expect(emitJson.ok).toBe(true)
      expect(emitJson.event.label).toBe('输入 11 字')
      expect(JSON.stringify(emitJson.event)).not.toContain('raw-password-never-shown')

      // Emit a mismatched paneType that must NOT appear on this filtered SSE stream
      hub.emit({ nodeId: 'node-1', paneType: 'browser-cdp', actor: 'ai', action: 'click', x: 50, y: 50 })

      const receivedChunk = await readUntil(emitJson.event.id)
      expect(receivedChunk).toContain('event: pane-effect')
      expect(receivedChunk).toContain('输入 11 字')
      expect(receivedChunk).not.toContain('raw-password-never-shown')
      expect(receivedChunk).not.toContain('browser-cdp')

      controller.abort()
      await reader.cancel().catch(() => {})
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(hub.subscriberCount).toBe(0)
    } finally {
      await server.close()
    }
  })

  it('automatically emits normalized visual effects from DesktopCuaCapabilityAdapter with AX box resolution & redaction', async () => {
    const hub = new PaneEffectsHub()
    const emitted: PaneVisualEffectEvent[] = []
    hub.subscribe(event => emitted.push(event))

    const adapter = createDesktopCuaCapabilityAdapter({
      emitVisualEffect: input => hub.emit(input),
      runner: async ({ argv }) => {
        const subcommand = argv[0]
        if (subcommand === 'get_window_state') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              screenshot_width: 1280,
              screenshot_height: 800,
              window_bounds: { x: 100, y: 50, width: 1280, height: 800 },
              elements: [
                {
                  element_index: 14,
                  role: 'AXButton',
                  bounds: { x: 640, y: 150, width: 120, height: 40 },
                },
              ],
            }),
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '', timedOut: false, truncated: false }
      },
    })

    const baseCtx = {
      capabilityId: 'desktop-cua',
      callerNodeId: 'node-local',
      targetNodeId: 'node-studio',
      isRemoteCaller: false,
      accessLevel: 'interact' as const,
    }

    // Snapshot caches AX geometry without spamming visual effects
    const snap = await adapter.invoke({
      ...baseCtx,
      action: 'snapshot',
      params: { pid: 844, window_id: 10725, include_screenshot: true },
    })
    expect(snap.ok).toBe(true)
    expect(emitted).toHaveLength(0)

    // element_index click resolves exact normalized box & center coordinate!
    await adapter.invoke({
      ...baseCtx,
      action: 'click',
      params: { pid: 844, window_id: 10725, element_index: 14 },
    })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      nodeId: 'node-studio',
      paneType: 'desktop-cua',
      targetKey: '844:10725',
      actor: 'ai',
      action: 'click',
      viewportWidth: 1280,
      viewportHeight: 800,
      box: { x: 540, y: 100, width: 120, height: 40 },
      x: 600,
      y: 120,
    })

    // scroll emits deltaY for down direction
    await adapter.invoke({
      ...baseCtx,
      action: 'scroll',
      params: { pid: 844, window_id: 10725, direction: 'down', amount: 3, x: 400, y: 300 },
    })
    expect(emitted[1]).toMatchObject({
      action: 'scroll',
      x: 400,
      y: 300,
      deltaX: 0,
      deltaY: 120,
    })

    // type_text NEVER leaks raw password
    await adapter.invoke({
      ...baseCtx,
      action: 'type_text',
      params: { pid: 844, window_id: 10725, text: 'TopSecretPass!' },
    })
    expect(emitted[2]).toMatchObject({
      action: 'type',
      label: '输入 14 字',
    })
    expect(JSON.stringify(emitted[2])).not.toContain('TopSecretPass!')

    // hotkey formats safe keycap combo
    await adapter.invoke({
      ...baseCtx,
      action: 'hotkey',
      params: { pid: 844, window_id: 10725, keys: ['cmd', 'shift', 'p'] },
    })
    expect(emitted[3]).toMatchObject({
      action: 'key',
      label: '⌘+⇧+P',
    })
  })

  it('automatically emits normalized visual effects from BrowserCdpSessionService and supports mobile-adb contract', async () => {
    const hub = new PaneEffectsHub()
    setDefaultPaneEffectsHub(hub)
    const emitted: PaneVisualEffectEvent[] = []
    hub.subscribe(event => emitted.push(event))

    const service = new BrowserCdpSessionService({
      cdpClientFactory: () => createFakeCdpClient(),
      discoverFn: async () => [
        {
          id: 'chrome-1',
          browserName: 'Chrome',
          source: 'port-probe',
          wsUrl: 'ws://127.0.0.1:9222/devtools/browser/1',
          label: 'Chrome 134',
        },
      ],
    })

    await service.discoverLocalBrowsers()
    const session = await service.startSession({
      accountId: LOCAL_OWNER_PRINCIPAL.accountId,
      policy: { isAdmin: true, can: () => true },
      discoveredEndpointId: 'chrome-1',
    })

    await service.setViewport(session.sessionId, { width: 1280, height: 800 })
    await service.interact(session.sessionId, { kind: 'click', x: 300, y: 240, clickCount: 2 }, undefined, {
      actor: 'ai',
    })
    await service.interact(session.sessionId, { kind: 'hover', x: 340, y: 260 }, undefined, { actor: 'ai' })
    await service.interact(
      session.sessionId,
      { kind: 'scroll', x: 400, y: 300, deltaX: 0, deltaY: 220 },
      undefined,
      { actor: 'ai' },
    )
    await service.interact(session.sessionId, { kind: 'click', x: 100, y: 120 }, undefined, { actor: 'user' })
    await service.interact(session.sessionId, { kind: 'pressKey', key: 'Enter' }, undefined, { actor: 'ai' })
    await service.interact(session.sessionId, { kind: 'insertText', text: 's3cr3t-p@ss' }, undefined, { actor: 'ai' })
    await service.inspect(session.sessionId, { x: 450, y: 195, actor: 'ai' })

    // Hover/scroll and manual user clicks intentionally do NOT emit visual overlay spam;
    // discrete AI actions (click/double-click, key, masked type, inspect highlight) do.
    expect(emitted.map(e => e.action)).toEqual(['double-click', 'key', 'type', 'highlight'])
    expect(emitted[0]).toMatchObject({ paneType: 'browser-cdp', viewportWidth: 1280, viewportHeight: 800 })
    expect(emitted[1]?.label).toBe('Enter')
    expect(emitted[2]?.label).toBe('输入 11 字')
    expect(JSON.stringify(emitted[2])).not.toContain('s3cr3t-p@ss')
    expect(emitted[3]?.box).toEqual({ x: 420, y: 180, width: 120, height: 36 })

    // Shared mobile-adb contract via emitPaneVisualEffect / remote helper
    const swipe = emitPaneVisualEffect({
      nodeId: 'android-pixel-9',
      paneType: 'mobile-adb',
      targetKey: 'emulator-5554',
      actor: 'ai',
      action: 'swipe',
      x: 200,
      y: 700,
      endX: 200,
      endY: 220,
      viewportWidth: 412,
      viewportHeight: 915,
    })
    expect(swipe).toMatchObject({ paneType: 'mobile-adb', action: 'swipe', endX: 200, endY: 220 })

    const remoteTap = emitRemoteMeshCapabilityVisualEffect({
      nodeId: 'remote-android',
      capabilityId: 'mobile-adb',
      action: 'tap',
      params: { serial: 'R5CT123', x: 180, y: 420 },
    })
    expect(remoteTap).toMatchObject({
      nodeId: 'remote-android',
      paneType: 'mobile-adb',
      targetKey: 'R5CT123',
      action: 'click',
      x: 180,
      y: 420,
    })

    const remoteSwipe = emitRemoteMeshCapabilityVisualEffect({
      nodeId: 'remote-android',
      capabilityId: 'mobile-adb',
      action: 'swipe',
      params: { serial: 'R5CT123', x1: 120, y1: 800, x2: 120, y2: 240 },
    })
    expect(remoteSwipe).toMatchObject({
      nodeId: 'remote-android',
      paneType: 'mobile-adb',
      targetKey: 'R5CT123',
      action: 'swipe',
      x: 120,
      y: 800,
      endX: 120,
      endY: 240,
    })

    // Local MobileAdbCapabilityAdapter automatic emission (tap, swipe, masked input-text, keyevent)
    const adbEmitted: PaneVisualEffectEvent[] = []
    const unsubAdb = hub.subscribe(e => adbEmitted.push(e), { paneType: 'mobile-adb', nodeId: 'node-pixel-host' })
    const adbAdapter = createMobileAdbCapabilityAdapter({
      disableEndpointProjection: true,
      runner: async () => ({
        exitCode: 0,
        stdout: 'Android Debug Bridge version 1.0.41',
        stdoutBuffer: Buffer.from(''),
        stderr: '',
        timedOut: false,
        truncated: false,
      }),
    })
    const adbBase = {
      capabilityId: 'mobile-adb',
      callerNodeId: 'node-local',
      targetNodeId: 'node-pixel-host',
      isRemoteCaller: false,
      accessLevel: 'interact' as const,
    }
    await adbAdapter.invoke({ ...adbBase, action: 'tap', params: { serial: 'R5CT999', x: 320, y: 640 } })
    await adbAdapter.invoke({
      ...adbBase,
      action: 'swipe',
      params: { serial: 'R5CT999', x1: 200, y1: 900, x2: 200, y2: 300 },
    })
    await adbAdapter.invoke({
      ...adbBase,
      action: 'input-text',
      params: { serial: 'R5CT999', text: 'PinCode1234' },
    })
    await adbAdapter.invoke({ ...adbBase, action: 'keyevent', params: { serial: 'R5CT999', key: 'BACK' } })
    unsubAdb()

    expect(adbEmitted.map(e => e.action)).toEqual(['click', 'swipe', 'type', 'key'])
    expect(adbEmitted[1]).toMatchObject({ targetKey: 'R5CT999', x: 200, y: 900, endX: 200, endY: 300 })
    expect(adbEmitted[2]?.label).toBe('输入 11 字')
    expect(JSON.stringify(adbEmitted[2])).not.toContain('PinCode1234')
    expect(adbEmitted[3]?.label).toBe('BACK')

    await service.close()
  })
})
