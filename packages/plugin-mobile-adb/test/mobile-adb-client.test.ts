import { describe, expect, it, vi } from 'vitest'
import {
  assertMobileFullControlAuthorized,
  assertMobileInteractAuthorized,
  createMobileAdbClient,
} from '../src/mobile-adb-client.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('MobileAdbClient Mesh discovery, invocation & fail-closed guards', () => {
  it('enforces client-side fail-closed guards for interact and full-control actions', () => {
    expect(() => assertMobileInteractAuthorized('disabled', 'tap')).toThrow(/requires "interact"/u)
    expect(() => assertMobileInteractAuthorized('view-only', 'tap')).toThrow(/requires "interact"/u)
    expect(() => assertMobileInteractAuthorized('comment-inspect', 'swipe')).toThrow(/requires "interact"/u)
    expect(() => assertMobileInteractAuthorized('interact', 'tap')).not.toThrow()
    expect(() => assertMobileInteractAuthorized('full-control', 'tap')).not.toThrow()

    expect(() => assertMobileFullControlAuthorized('interact', 'connect-wireless')).toThrow(/requires "full-control"/u)
    expect(() => assertMobileFullControlAuthorized('full-control', 'connect-wireless')).not.toThrow()
  })

  it('discovers local & remote Mesh nodes with mobile-adb capability and parses devices + snapshots', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })

      if (url === '/api/mesh/nodes') {
        return jsonResponse({
          self: { nodeId: 'node_local', displayName: 'MacBook Pro', health: 'healthy' },
          peers: [{ nodeId: 'node_remote', displayName: 'Office Mini', health: 'healthy', zoneId: 'zone:work' }],
        })
      }
      if (url === '/api/mesh/nodes/node_local/capabilities') {
        return jsonResponse({
          ok: true,
          nodeId: 'node_local',
          displayName: 'MacBook Pro',
          isSelf: true,
          capabilities: [
            {
              descriptor: { id: 'mobile-adb', available: true, version: '1.0.41' },
              effectiveAccessLevel: 'interact',
            },
          ],
        })
      }
      if (url === '/api/mesh/nodes/node_remote/capabilities?zoneId=zone%3Awork') {
        return jsonResponse({
          ok: true,
          nodeId: 'node_remote',
          displayName: 'Office Mini',
          isSelf: false,
          zoneId: 'zone:work',
          capabilities: [
            {
              descriptor: { id: 'mobile-adb', available: true, version: '1.0.41' },
              effectiveAccessLevel: 'view-only',
            },
          ],
        })
      }
      if (url.endsWith('/capabilities/mobile-adb/invoke')) {
        const req = body as { action: string; params: Record<string, unknown> }
        if (req.action === 'list-devices') {
          return jsonResponse({
            ok: true,
            result: {
              ok: true,
              data: {
                devices: [
                  {
                    serial: 'R5CT123ABC',
                    state: 'device',
                    carrier: 'usb',
                    isTcp: false,
                    model: 'Pixel 9',
                    resolution: '1080x2400',
                    width: 1080,
                    height: 2400,
                  },
                ],
              },
            },
          })
        }
        if (req.action === 'screenshot') {
          return jsonResponse({
            ok: true,
            result: {
              ok: true,
              data: {
                dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
                width: 1080,
                height: 2400,
              },
            },
          })
        }
        if (req.action === 'dump-ui') {
          return jsonResponse({
            ok: true,
            result: {
              ok: true,
              data: {
                nodes: [
                  {
                    index: 0,
                    className: 'android.widget.Button',
                    resourceId: 'com.demo:id/ok',
                    text: '确定',
                    contentDesc: '',
                    packageName: 'com.demo',
                    clickable: true,
                    enabled: true,
                    bounds: { x: 100, y: 200, width: 300, height: 80 },
                    depth: 1,
                  },
                ],
              },
            },
          })
        }
        return jsonResponse({ ok: true, result: { ok: true, data: { ok: true } } })
      }
      if (url === '/api/pane-observability/events' || url === '/api/pane-effects/emit') {
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ ok: false }, 404)
    })

    const client = createMobileAdbClient({ fetchImpl, now: () => 1_700_000_000_000 })
    const nodes = await client.listMeshAdbNodes()
    expect(nodes).toHaveLength(2)
    expect(nodes[0]).toMatchObject({ nodeId: 'node_local', isSelf: true, accessLevel: 'interact' })
    expect(nodes[1]).toMatchObject({ nodeId: 'node_remote', isSelf: false, accessLevel: 'view-only' })

    const devices = await client.listDevices('node_local')
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({ serial: 'R5CT123ABC', carrier: 'usb', model: 'Pixel 9' })

    // captureSnapshot with interact runs both screenshot and dump-ui
    const snap = await client.captureSnapshot('node_local', 'R5CT123ABC', 'interact')
    expect(snap.screenWidth).toBe(1080)
    expect(snap.screenHeight).toBe(2400)
    expect(snap.nodes).toHaveLength(1)

    // captureSnapshot with view-only skips dump-ui cleanly
    const callsBeforeViewOnly = calls.length
    const snapViewOnly = await client.captureSnapshot('node_remote', 'R5CT123ABC', 'view-only')
    expect(snapViewOnly.nodes).toHaveLength(0)
    const actionsAfter = calls
      .slice(callsBeforeViewOnly)
      .map(c => (c.body as { action?: string } | undefined)?.action)
    expect(actionsAfter).toEqual(['screenshot'])

    // Tap & swipe & keyevent & telemetry
    await client.tap('node_local', { serial: 'R5CT123ABC', x: 540, y: 1200 }, 'interact')
    await client.swipe(
      'node_local',
      { serial: 'R5CT123ABC', x1: 540, y1: 1800, x2: 540, y2: 600, durationMs: 280 },
      'interact',
    )
    await client.keyevent('node_local', { serial: 'R5CT123ABC', key: 'HOME' }, 'interact')
    client.reportActivityEvent?.({
      paneId: 'pane-1',
      paneType: 'mobile-adb',
      action: 'interact.tap',
      summary: 'Tapped screen',
    })
    client.reportVisualEffect?.({
      id: 'fx-1',
      ts: 1,
      paneType: 'mobile-adb',
      actor: 'user',
      action: 'click',
      x: 540,
      y: 1200,
    })

    expect(calls.some(c => c.url === '/api/pane-observability/events')).toBe(true)
    expect(calls.some(c => c.url === '/api/pane-effects/emit')).toBe(true)
  })
})
