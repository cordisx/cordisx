// @vitest-environment jsdom
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { installSharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import {
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  buildProbeFocusedInputRectExpression,
  CdpClient,
  parseFocusedInputRect,
  performLightInteraction,
  probeFocusedInputRect,
  resolveKeyboardDispatch,
} from '../src/index.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { BrowserCdpPane } from '../src/ui/BrowserCdpPane.js'
import {
  BrowserInlineImeProxy,
  type BrowserInlineImeProxyHandle,
  computeInlineImeProxyStyle,
} from '../src/ui/BrowserInlineImeProxy.js'

const FULL_POLICY = { isAdmin: true, can: () => true }

function mountIntoDom() {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  const sharedRuntime = installSharedReactRuntime(document)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  return {
    container,
    root,
    async unmount() {
      await act(async () => {
        root.unmount()
      })
      sharedRuntime.dispose()
      container.remove()
    },
  }
}

function createMockApiClient(overrides: Partial<BrowserCdpApiClient> = {}): BrowserCdpApiClient {
  return {
    listProfiles: vi.fn(async () => ({
      profiles: [],
      lockedIds: [],
      canManagePlatform: true,
      canLaunchPrivileged: true,
      canManageProfiles: true,
      canComment: true,
      canInteract: true,
      meshAttached: false,
    })),
    listMeshNodes: vi.fn(async () => [{ nodeId: 'self', displayName: 'Local', isSelf: true }]),
    saveProfile: vi.fn(async () => {
      throw new Error('unused')
    }),
    deleteProfile: vi.fn(async () => {}),
    setProfileLock: vi.fn(async () => {}),
    discoverLocal: vi.fn(async () => []),
    listOpenWindows: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    startSession: vi.fn(async () => {
      throw new Error('unused')
    }),
    stopSession: vi.fn(async () => {}),
    listTargets: vi.fn(async () => []),
    createTarget: vi.fn(async () => []),
    activateTarget: vi.fn(async () => []),
    closeTarget: vi.fn(async () => []),
    navigate: vi.fn(async () => ({})),
    setViewport: vi.fn(async () => {}),
    inspectPoint: vi.fn(async () => ({
      tagName: 'input',
      selector: 'input#q',
      textSnippet: '',
      box: { x: 100, y: 120, width: 220, height: 36 },
      keyStyles: {},
    })),
    captureScreenshot: vi.fn(async () => ({ format: 'png' as const, dataUrl: 'data:image/png;base64,AA==' })),
    interact: vi.fn(async () => {}),
    buildStreamWsUrl: vi.fn(sessionId => `ws://127.0.0.1:0/api/browser-cdp/stream?sessionId=${sessionId}`),
    ...overrides,
  }
}

async function startMockCdpServer(options: {
  readonly focusRectResult?: Record<string, unknown>
} = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
  let focusRectResult: Record<string, unknown> = options.focusRectResult ?? {
    editable: true,
    x: 240,
    y: 160,
    width: 320,
    height: 40,
    fontSize: 16,
    lineHeight: 22,
  }

  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> }
      calls.push({ method: msg.method, params: msg.params ?? {} })
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      if (msg.method === 'Target.getTargets') {
        return reply({
          targetInfos: [{ targetId: 't-1', type: 'page', title: 'Search', url: 'https://example.test/' }],
        })
      }
      if (msg.method === 'Target.attachToTarget') {
        return reply({ sessionId: 'cdp-s-1' })
      }
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression ?? '')
        if (expr.includes('activeElement')) {
          return reply({ result: { value: focusRectResult } })
        }
        return reply({ result: { value: 'text' } })
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from('jpeg').toString('base64') })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/ime`,
    calls,
    setFocusRectResult(next: Record<string, unknown>) {
      focusRectResult = next
    },
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('Browser CDP in-place hidden IME proxy & WS keyboard/text dispatch', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.restoreAllMocks()
  })

  it('maps remote focusRect into stage coords with aspect-fit transform, clamps safely, and falls back to click coords', () => {
    // Stage 800x600 with 1600x800 frame -> scale = 0.5, render = 800x400, offsetX = 0, offsetY = 100
    const mapped = computeInlineImeProxyStyle({
      stageWidth: 800,
      stageHeight: 600,
      frameWidth: 1600,
      frameHeight: 800,
      focusRect: { editable: true, x: 200, y: 120, width: 400, height: 60, fontSize: 20, lineHeight: 28 },
    })
    expect(mapped).toEqual({
      left: 100,
      top: 160,
      width: 200,
      height: 30,
      fontSize: 10,
      lineHeight: 14,
    })

    // Clamps out-of-bounds negative and overflowing rects inside [4, stageWidth - 4] x [4, stageHeight - 4]
    const clampedMin = computeInlineImeProxyStyle({
      stageWidth: 400,
      stageHeight: 300,
      frameWidth: 400,
      frameHeight: 300,
      focusRect: { editable: true, x: -50, y: -30, width: 120, height: 32 },
    })
    expect(clampedMin.left).toBe(4)
    expect(clampedMin.top).toBe(4)

    const clampedMax = computeInlineImeProxyStyle({
      stageWidth: 400,
      stageHeight: 300,
      frameWidth: 400,
      frameHeight: 300,
      focusRect: { editable: true, x: 999, y: 888, width: 200, height: 40 },
    })
    expect(clampedMax.left).toBe(396)
    expect(clampedMax.top).toBe(296)

    // Falls back to local click coordinates when focusRect is absent or non-editable
    const fallback = computeInlineImeProxyStyle({
      stageWidth: 720,
      stageHeight: 480,
      frameWidth: 1280,
      frameHeight: 800,
      focusRect: { editable: false, x: 0, y: 0, width: 0, height: 0 },
      fallbackPoint: { x: 255, y: 185 },
    })
    expect(fallback.left).toBe(255)
    expect(fallback.top).toBe(185)
  })

  it('handles IME composition, plain typing, paste, control keys, editing shortcuts, and review-mode focus hygiene', async () => {
    const domEnv = mountIntoDom()
    cleanups.push(() => domEnv.unmount())

    const insertedTexts: string[] = []
    const keyActions: Array<Record<string, unknown>> = []
    const proxyRef = React.createRef<BrowserInlineImeProxyHandle>()

    await act(async () => {
      domEnv.root.render(
        <BrowserInlineImeProxy
          zh={true}
          enabled={true}
          stageWidth={800}
          stageHeight={600}
          frameDimensions={{ width: 800, height: 600 }}
          focusRect={{ editable: true, x: 120, y: 140, width: 260, height: 34, fontSize: 15, lineHeight: 22 }}
          onInsertText={text => insertedTexts.push(text)}
          onKeyAction={action => keyActions.push({ ...action })}
          proxyRef={proxyRef}
        />,
      )
    })

    const textarea = domEnv.container.querySelector('textarea.cxb-ime-proxy') as HTMLTextAreaElement
    expect(textarea).not.toBeNull()
    expect(textarea.style.left).toBe('120px')
    expect(textarea.style.top).toBe('140px')
    expect(textarea.style.width).toBe('260px')
    expect(textarea.style.height).toBe('34px')
    expect(textarea.style.fontSize).toBe('15px')
    expect(textarea.style.lineHeight).toBe('22px')
    // Must not auto-steal focus on mount!
    expect(document.activeElement).not.toBe(textarea)

    // Focus explicitly at local click coords
    await act(async () => {
      proxyRef.current?.focusAtLocalPoint(220, 180)
    })
    expect(document.activeElement).toBe(textarea)

    // 1. IME composition sequence: intermediate keydown & input MUST NOT dispatch; compositionend commits & clears
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      textarea.value = 'nihao'
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' }),
      )
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Backspace', code: 'Backspace' }),
      )
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }))
    })
    expect(insertedTexts).toEqual([])
    expect(keyActions).toEqual([])

    await act(async () => {
      textarea.value = '你好世界'
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好世界' }))
    })
    expect(insertedTexts).toEqual(['你好世界'])
    expect(textarea.value).toBe('')

    // 2. Plain typing via input event
    await act(async () => {
      textarea.value = 'abc'
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }))
    })
    expect(insertedTexts).toEqual(['你好世界', 'abc'])
    expect(textarea.value).toBe('')

    // 3. Paste event extracts clipboard text and calls preventDefault()
    await act(async () => {
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { getData: (type: string) => (type === 'text/plain' ? '粘贴内容 123' : '') },
      })
      textarea.dispatchEvent(pasteEvent)
      expect(pasteEvent.defaultPrevented).toBe(true)
    })
    expect(insertedTexts).toEqual(['你好世界', 'abc', '粘贴内容 123'])

    // 4. Cmd+V keydown must NOT preventDefault so native paste event fires
    const cmdV = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'v',
      code: 'KeyV',
      metaKey: true,
    })
    await act(async () => {
      textarea.dispatchEvent(cmdV)
    })
    expect(cmdV.defaultPrevented).toBe(false)
    expect(keyActions).toEqual([])

    // 5. Control keys + editing shortcuts
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' }),
      )
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Backspace', code: 'Backspace' }),
      )
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown', code: 'ArrowDown' }),
      )
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'a', code: 'KeyA', metaKey: true }),
      )
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'z',
          code: 'KeyZ',
          metaKey: true,
          shiftKey: true,
        }),
      )
    })
    expect(keyActions).toEqual([
      expect.objectContaining({ key: 'Enter', code: 'Enter', modifiers: 0, text: '\r' }),
      expect.objectContaining({ key: 'Backspace', code: 'Backspace', modifiers: 0 }),
      expect.objectContaining({ key: 'ArrowDown', code: 'ArrowDown', modifiers: 0 }),
      expect.objectContaining({ key: 'a', code: 'KeyA', modifiers: 4 }),
      expect.objectContaining({ key: 'z', code: 'KeyZ', modifiers: 12 }),
    ])

    // 6. Switching enabled=false (review mode) blurs & unmounts cleanly
    await act(async () => {
      domEnv.root.render(
        <BrowserInlineImeProxy
          zh={true}
          enabled={false}
          stageWidth={800}
          stageHeight={600}
          frameDimensions={{ width: 800, height: 600 }}
          onInsertText={text => insertedTexts.push(text)}
          onKeyAction={action => keyActions.push({ ...action })}
          proxyRef={proxyRef}
        />,
      )
    })
    expect(domEnv.container.querySelector('textarea.cxb-ime-proxy')).toBeNull()
    expect(document.activeElement).not.toBe(textarea)
  })

  it('evaluates buildProbeFocusedInputRectExpression accurately across input, checkbox, contentEditable caret, Shadow DOM, and same-origin iframe', () => {
    const evalProbe = () => parseFocusedInputRect(window.eval(buildProbeFocusedInputRectExpression()))

    // 1. Standard text input
    const textInput = document.createElement('input')
    textInput.type = 'text'
    textInput.style.fontSize = '16px'
    textInput.style.lineHeight = '24px'
    textInput.getBoundingClientRect = () => ({
      left: 50,
      top: 80,
      width: 220,
      height: 34,
      right: 270,
      bottom: 114,
      x: 50,
      y: 80,
      toJSON: () => ({}),
    })
    document.body.appendChild(textInput)
    textInput.focus()
    expect(evalProbe()).toEqual({ editable: true, x: 50, y: 80, width: 220, height: 34, fontSize: 16, lineHeight: 24 })
    textInput.remove()

    // 2. Non-editable checkbox input -> editable: false
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    document.body.appendChild(checkbox)
    checkbox.focus()
    expect(evalProbe()).toEqual({ editable: false, x: 0, y: 0, width: 0, height: 0 })
    checkbox.remove()

    // 3. contentEditable with collapsed Selection caret rect -> uses caret (left, top, height)
    const editableDiv = document.createElement('div')
    editableDiv.setAttribute('contenteditable', 'true')
    editableDiv.textContent = 'hello'
    editableDiv.getBoundingClientRect = () => ({
      left: 10,
      top: 20,
      width: 300,
      height: 120,
      right: 310,
      bottom: 140,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    })
    document.body.appendChild(editableDiv)
    editableDiv.focus()
    const fakeRange = {
      getBoundingClientRect: () => ({ left: 95, top: 62, width: 0, height: 20, right: 95, bottom: 82, x: 95, y: 62 }),
    }
    const selSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
      rangeCount: 1,
      isCollapsed: true,
      getRangeAt: () => fakeRange,
    } as unknown as Selection)
    const caretRes = evalProbe()
    expect(caretRes).toMatchObject({ editable: true, x: 95, y: 62, width: 2, height: 20 })
    selSpy.mockRestore()
    editableDiv.remove()

    // 4. Open Shadow DOM activeElement
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    const shadowInput = document.createElement('textarea')
    shadowInput.getBoundingClientRect = () => ({
      left: 140,
      top: 200,
      width: 300,
      height: 90,
      right: 440,
      bottom: 290,
      x: 140,
      y: 200,
      toJSON: () => ({}),
    })
    shadow.appendChild(shadowInput)
    document.body.appendChild(host)
    shadowInput.focus()
    expect(evalProbe()).toMatchObject({ editable: true, x: 140, y: 200, width: 300, height: 90 })
    host.remove()

    // 5. Same-origin iframe with viewport + border offset accumulation
    const iframe = document.createElement('iframe')
    iframe.style.border = '3px solid transparent'
    iframe.style.padding = '0px'
    iframe.getBoundingClientRect = () => ({
      left: 100,
      top: 60,
      width: 400,
      height: 300,
      right: 500,
      bottom: 360,
      x: 100,
      y: 60,
      toJSON: () => ({}),
    })
    document.body.appendChild(iframe)
    const childDoc = iframe.contentDocument!
    const childInput = childDoc.createElement('input')
    childInput.type = 'search'
    childInput.getBoundingClientRect = () => ({
      left: 25,
      top: 40,
      width: 180,
      height: 30,
      right: 205,
      bottom: 70,
      x: 25,
      y: 40,
      toJSON: () => ({}),
    })
    childDoc.body.appendChild(childInput)
    iframe.focus()
    childInput.focus()
    expect(evalProbe()).toMatchObject({ editable: true, x: 128, y: 103, width: 180, height: 30 })
    iframe.remove()
  })

  it('dispatches WS insertText, extended keyboard shortcuts/commands, and emits focusRect after click & probeFocus', async () => {
    const cdpServer = await startMockCdpServer()
    cleanups.push(() => cdpServer.close())

    // Unit-check resolveKeyboardDispatch directly
    expect(resolveKeyboardDispatch({ key: 'a', modifiers: 4 })).toMatchObject({
      code: 'KeyA',
      keyCode: 65,
      modifiers: 4,
      commands: ['selectAll'],
    })
    expect(resolveKeyboardDispatch({ key: 'z', modifiers: 2 })).toMatchObject({ commands: ['undo'] })
    expect(resolveKeyboardDispatch({ key: 'z', modifiers: 12 })).toMatchObject({ commands: ['redo'] })
    expect(resolveKeyboardDispatch({ key: 'x', modifiers: 4 })).toMatchObject({ commands: ['cut'] })
    expect(resolveKeyboardDispatch({ key: 'c', modifiers: 4 })).toMatchObject({ commands: ['copy'] })
    expect(resolveKeyboardDispatch({ key: 'PageDown' })).toMatchObject({ code: 'PageDown', keyCode: 34 })

    // Unit-check probeFocusedInputRect helper + performLightInteraction commands
    const directClient = new CdpClient(cdpServer.wsUrl)
    await directClient.connect()
    cleanups.push(() => directClient.close())
    const directProbe = await probeFocusedInputRect(directClient, 't-1')
    expect(directProbe).toEqual({
      editable: true,
      x: 240,
      y: 160,
      width: 320,
      height: 40,
      fontSize: 16,
      lineHeight: 22,
    })
    await performLightInteraction(directClient, 't-1', { kind: 'pressKey', key: 'a', modifiers: 4 })
    expect(
      cdpServer.calls.some(
        c =>
          c.method === 'Input.dispatchKeyEvent' && c.params.type === 'keyDown' && Array.isArray(c.params.commands)
          && (c.params.commands as string[]).includes('selectAll'),
      ),
    ).toBe(true)

    // Full WS stream integration
    const activities: string[] = []
    const service = new BrowserCdpSessionService({
      observabilityHooks: {
        onActivity: event => {
          activities.push(event.action)
        },
      },
      discoverFn: async () => [
        {
          id: 'ep-ime',
          browserName: 'Chrome',
          source: 'devtools-active-port',
          host: '127.0.0.1',
          port: 9222,
          wsPath: '/devtools/browser/ime',
          wsUrl: cdpServer.wsUrl,
          targetCount: 1,
          discoveredAt: new Date().toISOString(),
        },
      ],
    })
    cleanups.push(() => service.close())

    await service.discoverLocalBrowsers()
    const session = await service.startSession({
      accountId: 'acct-1',
      policy: FULL_POLICY,
      discoveredEndpointId: 'ep-ime',
    })

    const httpServer = createServer()
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const wsCtrl = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async () => ({
        principal: { accountId: 'acct-1' },
        policy: FULL_POLICY,
      }),
    })
    cleanups.push(() => wsCtrl.close())

    const { port } = httpServer.address() as AddressInfo
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&binary=1`,
    )
    const receivedJson: Array<Record<string, unknown>> = []
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return
      try {
        receivedJson.push(JSON.parse(String(data)) as Record<string, unknown>)
      } catch { /* ignore */ }
    })
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve())
      clientWs.once('error', reject)
    })
    cleanups.push(async () => {
      clientWs.close()
    })

    // 1. Click over WS -> triggers click + best-effort focusRect emission after ~40ms settle
    clientWs.send(JSON.stringify({ type: 'click', x: 250, y: 170, targetId: 't-1' }))
    await vi.waitFor(() => {
      expect(receivedJson.some(m => m.type === 'focusRect' && m.editable === true && m.x === 240 && m.y === 160)).toBe(
        true,
      )
    }, { timeout: 1500 })

    // 2. Explicit probeFocus returns updated focusRect immediately
    cdpServer.setFocusRectResult({
      editable: true,
      x: 400,
      y: 220,
      width: 180,
      height: 28,
      fontSize: 14,
      lineHeight: 20,
    })
    clientWs.send(JSON.stringify({ type: 'probeFocus', targetId: 't-1' }))
    await vi.waitFor(() => {
      expect(receivedJson.some(m => m.type === 'focusRect' && m.x === 400 && m.y === 220)).toBe(true)
    }, { timeout: 1500 })

    // 3. WS insertText & extended key (Cmd+Z undo + Shift+Enter) dispatch to CDP and skip noisy activity logs
    const activityCountBeforeTyping = activities.length
    clientWs.send(JSON.stringify({ type: 'insertText', text: '实时中文输入', targetId: 't-1' }))
    clientWs.send(JSON.stringify({ type: 'key', key: 'z', code: 'KeyZ', modifiers: 4, targetId: 't-1' }))
    clientWs.send(
      JSON.stringify({ type: 'key', key: 'Enter', code: 'Enter', modifiers: 8, text: '\r', targetId: 't-1' }),
    )

    await vi.waitFor(() => {
      expect(
        cdpServer.calls.some(c => c.method === 'Input.insertText' && c.params.text === '实时中文输入'),
      ).toBe(true)
      expect(
        cdpServer.calls.some(
          c =>
            c.method === 'Input.dispatchKeyEvent'
            && c.params.type === 'keyDown'
            && c.params.modifiers === 4
            && Array.isArray(c.params.commands)
            && (c.params.commands as string[]).includes('undo'),
        ),
      ).toBe(true)
      expect(
        cdpServer.calls.some(
          c =>
            c.method === 'Input.dispatchKeyEvent'
            && c.params.type === 'keyDown'
            && c.params.key === 'Enter'
            && c.params.modifiers === 8
            && c.params.text === '\r',
        ),
      ).toBe(true)
    }, { timeout: 1500 })
    expect(activities.length).toBe(activityCountBeforeTyping)
  })

  it('BrowserCdpPane omits bottom interact bar, focuses in-place IME proxy on stage click, refines on WS focusRect, and never steals toolbar focus', async () => {
    const domEnv = mountIntoDom()
    cleanups.push(() => domEnv.unmount())

    const sentWsPayloads: Array<Record<string, unknown>> = []
    let socketInstance: {
      readyState: number
      binaryType: string
      onopen?: (() => void) | null
      onmessage?: ((event: { data: unknown }) => void) | null
      onclose?: (() => void) | null
      onerror?: (() => void) | null
      send: (data: string) => void
      close: () => void
    } | null = null

    class FakeWebSocket {
      static readonly OPEN = 1
      static readonly CLOSED = 3
      readyState = 1
      binaryType = 'arraybuffer'
      onopen: (() => void) | null = null
      onmessage: ((event: { data: unknown }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(_url: string) {
        socketInstance = this
      }
      send(data: string) {
        sentWsPayloads.push(JSON.parse(data) as Record<string, unknown>)
      }
      close() {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket)

    const api = createMockApiClient()
    const session = {
      sessionId: 'bs-ime-1',
      profileId: 'local-chrome-discover',
      profileName: 'Chrome',
      mode: 'auto-discover' as const,
      status: 'connected' as const,
      activeTargetId: 't-1',
      activeUrl: 'https://example.test/search',
      activeTitle: 'Search',
      targetNodeId: 'self',
      createdAt: new Date().toISOString(),
    }

    await act(async () => {
      domEnv.root.render(
        <BrowserCdpPane
          context={{
            pane: {
              paneId: 'pane-ime-1',
              type: 'browser-cdp',
              title: 'Search',
              params: {},
              scope: 'conversation',
            },
            activeConversationId: 'conv-1',
            locale: 'zh-CN',
            updatePane: vi.fn(),
            closePane: vi.fn(),
            submitReviewComment: vi.fn(async () => {}),
          }}
          apiClient={api}
          initialSession={session}
          initialTargets={[{
            targetId: 't-1',
            type: 'page',
            title: 'Search',
            url: 'https://example.test/search',
            active: true,
          }]}
          disableEffectsStream={true}
        />,
      )
    })

    // Zero bottom text-input bar; hidden in-place IME proxy is mounted inside .cxb-stage
    expect(domEnv.container.querySelector('[data-light-interact-bar="true"]')).toBeNull()
    const stage = domEnv.container.querySelector('.cxb-stage') as HTMLDivElement
    const proxy = stage.querySelector('textarea.cxb-ime-proxy') as HTMLTextAreaElement
    expect(proxy).not.toBeNull()

    // Mock stage rect to 1280x800 (1:1 with default frameDimensions)
    stage.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1280,
      height: 800,
      right: 1280,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // Focusing the toolbar URL input MUST NOT be stolen by the proxy
    const urlInput = domEnv.container.querySelector('input.cxb-url-input, .cxb-url-form input') as HTMLInputElement
    expect(urlInput).not.toBeNull()
    await act(async () => {
      urlInput.focus()
    })
    expect(document.activeElement).toBe(urlInput)

    // Clicking the canvas in interact mode focuses proxy at click point & sends WS click
    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 300, clientY: 220 }),
      )
    })
    expect(document.activeElement).toBe(proxy)
    expect(sentWsPayloads.some(p => p.type === 'click' && p.x === 300 && p.y === 220)).toBe(true)

    // Incoming WS focusRect refines the proxy's exact position to match the remote input box
    await act(async () => {
      socketInstance?.onmessage?.({
        data: JSON.stringify({
          type: 'focusRect',
          editable: true,
          x: 280,
          y: 205,
          width: 360,
          height: 38,
          fontSize: 16,
          lineHeight: 24,
        }),
      })
    })
    expect(proxy.getAttribute('data-ime-editable')).toBe('true')
    // Proxy uses stageSize (default 720x480 in jsdom unless ResizeObserver ran -> 1280x800 aspect fit into 720x480)
    expect(Number.parseInt(proxy.style.left, 10)).toBeGreaterThan(0)
    expect(Number.parseInt(proxy.style.top, 10)).toBeGreaterThan(0)

    // Chinese IME commit dispatches WS insertText cleanly
    await act(async () => {
      proxy.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      proxy.value = '直接原位输入'
      proxy.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '直接原位输入' }))
    })
    expect(sentWsPayloads.some(p => p.type === 'insertText' && p.text === '直接原位输入')).toBe(true)
    expect(proxy.value).toBe('')

    // When WS closes, IME commit cleanly falls back to HTTP api.interact({ kind: 'insertText' })
    socketInstance!.readyState = 3
    await act(async () => {
      proxy.value = '降级输入'
      proxy.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }))
    })
    expect(api.interact).toHaveBeenCalledWith('bs-ime-1', { kind: 'insertText', text: '降级输入' }, 't-1')
  })
})
