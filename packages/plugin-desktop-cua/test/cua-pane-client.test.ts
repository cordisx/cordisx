import { describe, expect, it, vi } from 'vitest'
import { assertInteractAuthorized, createDesktopCuaPaneClient } from '../src/cua-pane-client.js'

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('DesktopCuaPaneClient Mesh capability calls & fail-closed gating', () => {
  it('lists local & remote Mesh nodes via /api/mesh/nodes + /capabilities and falls back to /api/mesh/status', async () => {
    const requests: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requests.push(url)

      if (url === '/api/mesh/nodes') {
        return mockJsonResponse({ error: 'NOT_FOUND' }, 404)
      }
      if (url === '/api/mesh/status') {
        return mockJsonResponse({
          ok: true,
          self: { nodeId: 'node-server-a', displayName: 'Linux Dev Server', health: 'healthy' },
          peers: [
            {
              nodeId: 'node-mac-c',
              displayName: 'Studio Mac',
              health: 'healthy',
              zoneId: 'zone:work',
              tags: { viaNodeId: 'node-relay-b' },
            },
          ],
        })
      }
      if (url === '/api/mesh/nodes/node-server-a/capabilities') {
        return mockJsonResponse({
          ok: true,
          nodeId: 'node-server-a',
          displayName: 'Linux Dev Server',
          isSelf: true,
          capabilities: [
            {
              descriptor: { id: 'desktop-cua', available: false, unavailableReason: 'cua-driver not installed' },
              policy: { enabled: false, accessLevel: 'disabled' },
              effectiveAccessLevel: 'disabled',
            },
          ],
        })
      }
      if (url === '/api/mesh/nodes/node-mac-c/capabilities?zoneId=zone%3Awork&viaNodeId=node-relay-b') {
        return mockJsonResponse({
          ok: true,
          nodeId: 'node-mac-c',
          displayName: 'Studio Mac',
          isSelf: false,
          zoneId: 'zone:work',
          capabilities: [
            {
              descriptor: { id: 'desktop-cua', available: true, version: '0.7.1' },
              policy: { enabled: true, accessLevel: 'comment-inspect' },
              effectiveAccessLevel: 'comment-inspect',
            },
          ],
        })
      }
      return mockJsonResponse({ ok: false }, 404)
    })

    const client = createDesktopCuaPaneClient({ fetchImpl: fetchImpl as unknown as typeof fetch })
    const nodes = await client.listMeshCuaNodes()

    expect(requests).toContain('/api/mesh/nodes')
    expect(requests).toContain('/api/mesh/status')
    expect(nodes).toHaveLength(2)
    expect(nodes[0]).toMatchObject({
      nodeId: 'node-server-a',
      isSelf: true,
      available: false,
      accessLevel: 'disabled',
    })
    expect(nodes[1]).toMatchObject({
      nodeId: 'node-mac-c',
      isSelf: false,
      zoneId: 'zone:work',
      viaNodeId: 'node-relay-b',
      available: true,
      accessLevel: 'comment-inspect',
      version: '0.7.1',
    })
  })

  it('uses primary GET /api/mesh/nodes without calling /api/mesh/status when available', async () => {
    const requests: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requests.push(url)
      if (url === '/api/mesh/nodes') {
        return mockJsonResponse({
          ok: true,
          nodes: [
            { nodeId: 'node-local', displayName: 'Local Mac', isSelf: true, health: 'healthy' },
          ],
        })
      }
      if (url === '/api/mesh/nodes/node-local/capabilities') {
        return mockJsonResponse({
          ok: true,
          nodeId: 'node-local',
          displayName: 'Local Mac',
          isSelf: true,
          capabilities: [
            {
              descriptor: { id: 'desktop-cua', available: true, version: '0.7.1' },
              policy: { enabled: true, accessLevel: 'interact' },
              effectiveAccessLevel: 'interact',
            },
          ],
        })
      }
      return mockJsonResponse({ ok: false }, 404)
    })

    const client = createDesktopCuaPaneClient({ fetchImpl: fetchImpl as unknown as typeof fetch })
    const nodes = await client.listMeshCuaNodes()
    expect(requests).toEqual(['/api/mesh/nodes', '/api/mesh/nodes/node-local/capabilities'])
    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({
      nodeId: 'node-local',
      isSelf: true,
      available: true,
      accessLevel: 'interact',
    })
  })

  it('invokes list_windows, get_window_state (with screenshot fallback), and background interact actions', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      calls.push({ url, body })

      if (body.action === 'list_windows') {
        return mockJsonResponse({
          ok: true,
          result: {
            ok: true,
            data: {
              windows: [
                {
                  window_id: 10725,
                  pid: 844,
                  app_name: 'Feishu',
                  title: 'Design Review',
                  bounds: { x: 40, y: 40, width: 1200, height: 800 },
                  is_on_screen: true,
                },
              ],
            },
          },
        })
      }

      if (body.action === 'get_window_state') {
        return mockJsonResponse({
          ok: true,
          result: {
            ok: true,
            data: {
              window_bounds: { x: 40, y: 40, width: 1200, height: 800 },
              screenshot_width: 1200,
              screenshot_height: 800,
              elements: [
                { element_index: 7, role: 'AXButton', label: 'Send', frame: { x: 1000, y: 740, w: 96, h: 32 } },
              ],
            },
          },
        })
      }

      if (body.action === 'screenshot') {
        return mockJsonResponse({
          ok: true,
          result: {
            ok: true,
            data: {
              screenshot_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwHw',
            },
          },
        })
      }

      return mockJsonResponse({ ok: true, result: { ok: true, data: { effect: 'confirmed' } } })
    })

    const client = createDesktopCuaPaneClient({ fetchImpl: fetchImpl as unknown as typeof fetch })
    const windows = await client.listWindows('node-mac-c', {}, { zoneId: 'zone:work', viaNodeId: 'node-relay-b' })
    expect(windows).toHaveLength(1)
    expect(windows[0]).toMatchObject({ windowId: 10725, pid: 844, appName: 'Feishu', title: 'Design Review' })

    const snapshot = await client.getWindowState('node-mac-c', { pid: 844, windowId: 10725 })
    expect(snapshot.nodes).toHaveLength(1)
    expect(snapshot.screenshotDataUrl).toMatch(/^data:image\/png;base64,/u)

    // Authorized interact actions always pass delivery_mode: 'background' and never mix element_index with x/y
    await client.click('node-mac-c', { pid: 844, windowId: 10725, elementIndex: 7, x: 50, y: 60 }, 'interact')
    const clickCall = calls.find(c => c.body.action === 'click')!
    expect(clickCall.url).toBe('/api/mesh/nodes/node-mac-c/capabilities/desktop-cua/invoke')
    expect(clickCall.body.params).toEqual({
      pid: 844,
      window_id: 10725,
      element_index: 7,
      delivery_mode: 'background',
    })

    await client.doubleClick('node-mac-c', { pid: 844, windowId: 10725, x: 320, y: 240 }, 'interact')
    const dblCall = calls.find(c => c.body.action === 'double_click')!
    expect(dblCall.body.params).toEqual({
      pid: 844,
      window_id: 10725,
      x: 320,
      y: 240,
      delivery_mode: 'background',
    })

    await client.scroll(
      'node-mac-c',
      { pid: 844, windowId: 10725, direction: 'down', amount: 3, x: 300, y: 200 },
      'interact',
    )
    const scrollCall = calls.find(c => c.body.action === 'scroll')!
    expect(scrollCall.body.params).toMatchObject({ direction: 'down', amount: 3, delivery_mode: 'background' })

    await client.typeText('node-mac-c', { pid: 844, windowId: 10725, text: 'hello' }, 'full-control')
    const typeCall = calls.find(c => c.body.action === 'type_text')!
    expect(typeCall.body.params).toMatchObject({ text: 'hello', delivery_mode: 'background' })

    await client.pressKey('node-mac-c', { pid: 844, windowId: 10725, key: 'Return' }, 'interact')
    const keyCall = calls.find(c => c.body.action === 'press_key')!
    expect(keyCall.body.params).toMatchObject({ key: 'Return', delivery_mode: 'background' })
  })

  it('enforces fail-closed access-level gating before invoking interact actions', async () => {
    const fetchImpl = vi.fn()
    const client = createDesktopCuaPaneClient({ fetchImpl: fetchImpl as unknown as typeof fetch })

    for (const blockedLevel of ['disabled', 'view-only', 'comment-inspect'] as const) {
      expect(() => assertInteractAuthorized(blockedLevel, 'click')).toThrow(/requires "interact"/u)
      await expect(
        client.click('node-mac-c', { pid: 844, windowId: 10725, elementIndex: 1 }, blockedLevel),
      ).rejects.toThrow(/requires "interact"/u)
      await expect(
        client.typeText('node-mac-c', { pid: 844, windowId: 10725, text: 'x' }, blockedLevel),
      ).rejects.toThrow(/requires "interact"/u)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('filters macOS system & tiny noise windows by default in listWindows and honors includeSystemWindows: true', async () => {
    const rawWindows = [
      {
        window_id: 1,
        pid: 10,
        app_name: 'Window Server',
        title: '',
        layer: 0,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
      {
        window_id: 2,
        pid: 11,
        app_name: '自动填充',
        title: '',
        layer: 0,
        bounds: { x: 0, y: 0, width: 312, height: 237 },
      },
      {
        window_id: 3,
        pid: 12,
        app_name: 'CursorUIViewService',
        title: '',
        layer: 0,
        bounds: { x: 0, y: 0, width: 64, height: 64 },
      },
      {
        window_id: 4,
        pid: 20,
        app_name: 'Google Chrome',
        title: '',
        layer: 0,
        bounds: { x: 0, y: 0, width: 1512, height: 33 },
      },
      {
        window_id: 5,
        pid: 20,
        app_name: 'Google Chrome',
        title: 'CordisX',
        layer: 0,
        bounds: { x: 0, y: 30, width: 1512, height: 868 },
        is_on_screen: true,
        z_index: 4,
      },
      {
        window_id: 6,
        pid: 21,
        app_name: 'ChatGPT',
        title: 'Chat',
        layer: 0,
        bounds: { x: 0, y: 30, width: 1200, height: 800 },
        is_on_screen: false,
        z_index: 10,
      },
    ]
    const fetchImpl = vi.fn(async () =>
      mockJsonResponse({ ok: true, result: { ok: true, data: { windows: rawWindows } } })
    )
    const client = createDesktopCuaPaneClient({ fetchImpl: fetchImpl as unknown as typeof fetch })

    const filtered = await client.listWindows('node-mac')
    expect(filtered.map(w => ({ id: w.windowId, app: w.appName, title: w.title }))).toEqual([
      { id: 5, app: 'Google Chrome', title: 'CordisX' },
      { id: 6, app: 'ChatGPT', title: 'Chat' },
    ])

    const unfiltered = await client.listWindows('node-mac', { includeSystemWindows: true })
    expect(unfiltered).toHaveLength(6)
  })
})
