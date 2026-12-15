import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { type WebSocket, WebSocketServer } from 'ws'
import {
  captureAnnotatedRegion,
  CdpClient,
  inspectPoint,
  performLightInteraction,
  type ScreencastFramePayload,
} from '../src/index.js'

interface MockCdpHarness {
  readonly wsUrl: string
  readonly receivedMethods: Array<{ readonly method: string; readonly params: Record<string, unknown> }>
  pushEvent(method: string, params: Record<string, unknown>, sessionId?: string): void
  close(): Promise<void>
}

async function createMockCdpServer(): Promise<MockCdpHarness> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const receivedMethods: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
  let activeSocket: WebSocket | undefined
  let targets = [
    { targetId: 'page-1', type: 'page', title: 'CordisX Docs', url: 'https://cordisx.dev/docs' },
  ]

  wss.on('connection', ws => {
    activeSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as {
        id: number
        method: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      receivedMethods.push({ method: msg.method, params: msg.params ?? {} })

      const reply = (result: Record<string, unknown>) => {
        ws.send(JSON.stringify({ id: msg.id, result }))
      }

      switch (msg.method) {
        case 'Browser.getVersion':
          return reply({ product: 'Chrome/136.0.0.0', protocolVersion: '1.3' })
        case 'Target.getTargets':
          return reply({ targetInfos: targets })
        case 'Target.createTarget': {
          const id = `page-${targets.length + 1}`
          targets = [...targets, {
            targetId: id,
            type: 'page',
            title: 'New Tab',
            url: String(msg.params?.url ?? 'about:blank'),
          }]
          return reply({ targetId: id })
        }
        case 'Target.closeTarget': {
          targets = targets.filter(t => t.targetId !== msg.params?.targetId)
          return reply({ success: true })
        }
        case 'Target.attachToTarget':
          return reply({ sessionId: `cdp-sess-${String(msg.params?.targetId)}` })
        case 'Page.getNavigationHistory':
          return reply({
            currentIndex: 1,
            entries: [
              { id: 10, url: 'https://cordisx.dev/' },
              { id: 11, url: 'https://cordisx.dev/docs' },
              { id: 12, url: 'https://cordisx.dev/plugins' },
            ],
          })
        case 'DOM.getNodeForLocation':
          return reply({ nodeId: 77, backendNodeId: 707 })
        case 'DOM.describeNode':
          return reply({
            node: {
              nodeId: 77,
              localName: 'button',
              nodeName: 'BUTTON',
              attributes: ['id', 'deploy-btn', 'class', 'cx-btn primary-action'],
              children: [{ nodeName: '#text', nodeValue: '发布生产环境' }],
            },
          })
        case 'DOM.getBoxModel':
          return reply({
            model: {
              border: [120, 240, 260, 240, 260, 276, 120, 276],
            },
          })
        case 'CSS.getComputedStyleForNode':
          return reply({
            computedStyle: [
              { name: 'color', value: 'rgb(255, 255, 255)' },
              { name: 'background-color', value: 'rgb(24, 24, 27)' },
              { name: 'border-radius', value: '8px' },
              { name: 'cursor', value: 'pointer' }, // not in allowlist
            ],
          })
        case 'Page.captureScreenshot':
          return reply({ data: Buffer.from('fake-png-bytes').toString('base64') })
        default:
          return reply({})
      }
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
    receivedMethods,
    pushEvent(method, params, sessionId) {
      activeSocket?.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }))
    },
    async close() {
      for (const client of wss.clients) {
        client.terminate()
      }
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('Pure-WS CdpClient, screencast backpressure, Review Inspector & Light Interaction', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('handles targets, navigation history, screencast frame ack backpressure, inspectPoint, screenshot, and light interaction', async () => {
    const mock = await createMockCdpServer()
    cleanups.push(() => mock.close())

    const client = new CdpClient(mock.wsUrl)
    await client.connect()
    cleanups.push(() => client.close())

    const version = await client.getBrowserVersion()
    expect(version.product).toBe('Chrome/136.0.0.0')

    const initialTargets = await client.listTargets('page-1')
    expect(initialTargets).toHaveLength(1)
    expect(initialTargets[0]?.active).toBe(true)

    const newTargetId = await client.createTarget('https://cordisx.dev/review')
    expect(newTargetId).toBe('page-2')
    expect(await client.goBack('page-1')).toBe(true)
    expect(await client.goForward('page-1')).toBe(true)
    await client.reload('page-1', true)

    // Verify screencast backpressure: Page.screencastFrameAck must NOT fire until onFrame resolves!
    const frames: ScreencastFramePayload[] = []
    let releaseFrame!: () => void
    const frameGate = new Promise<void>(resolve => {
      releaseFrame = resolve
    })

    const handle = await client.startScreencast(
      'page-1',
      'bs-test-1',
      async frame => {
        frames.push(frame)
        await frameGate
      },
      { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800 },
    )

    mock.pushEvent(
      'Page.screencastFrame',
      {
        data: Buffer.from('jpeg-frame-1').toString('base64'),
        sessionId: 901,
        metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, timestamp: 12345 },
      },
      handle.cdpSessionId,
    )

    await new Promise(r => setTimeout(r, 30))
    expect(frames).toHaveLength(1)
    expect(frames[0]?.seq).toBe(1)
    expect(mock.receivedMethods.some(m => m.method === 'Page.screencastFrameAck')).toBe(false)

    releaseFrame()
    await new Promise(r => setTimeout(r, 30))
    const ack = mock.receivedMethods.find(m => m.method === 'Page.screencastFrameAck')
    expect(ack?.params).toEqual({ sessionId: 901 })
    await handle.stop()

    // Review Inspector: inspectPoint extracts tag, id, className, selector, textSnippet, box, and curated keyStyles
    const inspected = await inspectPoint(client, 'page-1', 150, 255)
    expect(inspected.tagName).toBe('button')
    expect(inspected.id).toBe('deploy-btn')
    expect(inspected.selector).toBe('button#deploy-btn')
    expect(inspected.textSnippet).toBe('发布生产环境')
    expect(inspected.box).toEqual({ x: 120, y: 240, width: 140, height: 36 })
    expect(inspected.keyStyles).toEqual({
      color: 'rgb(255, 255, 255)',
      'background-color': 'rgb(24, 24, 27)',
      'border-radius': '8px',
    })
    expect(inspected.sourceUrl).toBe('https://cordisx.dev/docs')

    // Annotated region screenshot capture
    const shot = await captureAnnotatedRegion(client, 'page-1', { box: inspected.box })
    expect(shot.format).toBe('png')
    expect(shot.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(shot.clip).toEqual({ x: 112, y: 232, width: 156, height: 52 })

    // Light interaction: click, hover, scroll, pressKey, insertText
    await performLightInteraction(client, 'page-1', { kind: 'click', x: 140, y: 250 })
    await performLightInteraction(client, 'page-1', { kind: 'scroll', x: 140, y: 250, deltaX: 0, deltaY: 120 })
    await performLightInteraction(client, 'page-1', { kind: 'pressKey', key: 'Enter' })
    await performLightInteraction(client, 'page-1', { kind: 'insertText', text: 'hello cordisx' })

    const methods = mock.receivedMethods.map(m => m.method)
    expect(methods).toContain('Input.dispatchMouseEvent')
    expect(methods).toContain('Input.dispatchKeyEvent')
    expect(methods).toContain('Input.insertText')
  })
})
