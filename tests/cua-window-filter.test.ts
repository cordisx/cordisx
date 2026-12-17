import { describe, expect, it } from 'vitest'
import {
  type CuaCommandRunner,
  DesktopCuaCapabilityAdapter,
  filterDesktopCuaWindows,
  filterDesktopCuaWindowsPayload,
} from '../packages/cli/src/mesh/index.js'

describe('Desktop CUA macOS window noise filter', () => {
  const sampleNoisyWindows = [
    // macOS system daemons, view services, localized Chinese system processes, IMEs, and CUA helper
    {
      window_id: 1,
      pid: 100,
      app_name: 'Window Server',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    },
    {
      window_id: 2,
      pid: 101,
      app_name: 'Control Center',
      title: '',
      layer: 25,
      bounds: { x: 1400, y: 0, width: 320, height: 420 },
    },
    {
      window_id: 3,
      pid: 102,
      app_name: '控制中心',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 500, height: 500 },
    },
    {
      window_id: 4,
      pid: 103,
      app_name: 'SystemUIServer',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 400, height: 200 },
    },
    {
      window_id: 5,
      pid: 104,
      app_name: 'Dock',
      title: 'Dock',
      layer: 0,
      bounds: { x: 0, y: 1000, width: 1920, height: 80 },
    },
    {
      window_id: 6,
      pid: 105,
      app_name: 'Notification Center',
      title: '',
      layer: 0,
      bounds: { x: 1500, y: 30, width: 380, height: 600 },
    },
    {
      window_id: 7,
      pid: 106,
      app_name: 'Spotlight',
      title: '',
      layer: 0,
      bounds: { x: 400, y: 200, width: 680, height: 420 },
    },
    {
      window_id: 8,
      pid: 107,
      app_name: 'Wallpaper',
      title: 'Wallpaper',
      layer: -2147483623,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    },
    {
      window_id: 9,
      pid: 108,
      app_name: 'AutoFill',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 841, width: 312, height: 237 },
    },
    {
      window_id: 10,
      pid: 109,
      app_name: '自动填充',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 841, width: 312, height: 237 },
    },
    {
      window_id: 11,
      pid: 110,
      app_name: 'CursorUIViewService',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 580, width: 64, height: 64 },
    },
    {
      window_id: 12,
      pid: 111,
      app_name: 'loginwindow',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 500, height: 500 },
    },
    {
      window_id: 13,
      pid: 112,
      app_name: 'com.apple.SafariPlatformSupport',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 312, height: 237 },
    },
    {
      window_id: 14,
      pid: 113,
      app_name: '微信输入法',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 500, height: 500 },
    },
    {
      window_id: 15,
      pid: 114,
      app_name: 'Cua Driver',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      is_on_screen: true,
    },

    // Non-normal layer, zero-alpha, and tiny menu-bar / tooltip helper windows of real apps
    {
      window_id: 20,
      pid: 201,
      app_name: 'Google Chrome',
      title: 'Floating Tooltip',
      layer: 3,
      bounds: { x: 10, y: 10, width: 400, height: 200 },
    },
    {
      window_id: 21,
      pid: 201,
      app_name: 'Google Chrome',
      title: 'Zero Alpha',
      layer: 0,
      alpha: 0,
      bounds: { x: 10, y: 10, width: 800, height: 600 },
    },
    {
      window_id: 22,
      pid: 201,
      app_name: 'Google Chrome',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 1512, height: 33 },
    },
    {
      window_id: 23,
      pid: 201,
      app_name: 'Google Chrome',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 1512, height: 149 },
      is_on_screen: true,
    },
    {
      window_id: 24,
      pid: 202,
      app_name: 'ChatGPT',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 960, height: 720 },
    },
    {
      window_id: 25,
      pid: 203,
      app_name: 'Terminal',
      title: 'Tiny',
      layer: 0,
      bounds: { x: 0, y: 0, width: 110, height: 90 },
    },

    // Real open user application windows (including duplicate window_id)
    {
      window_id: 30,
      pid: 202,
      app_name: 'ChatGPT',
      title: 'miniapp agent',
      layer: 0,
      bounds: { x: 0, y: 30, width: 1911, height: 1048 },
      is_on_screen: false,
      z_index: 80,
    },
    {
      window_id: 31,
      pid: 201,
      app_name: 'Google Chrome',
      title: 'GitHub',
      layer: 0,
      bounds: { x: 0, y: 30, width: 1512, height: 868 },
      is_on_screen: true,
      z_index: 15,
    },
    {
      window_id: 31,
      pid: 201,
      app_name: 'Google Chrome',
      title: 'GitHub',
      layer: 0,
      bounds: { x: 0, y: 30, width: 1512, height: 868 },
      is_on_screen: true,
      z_index: 15,
    },
    {
      window_id: 32,
      pid: 204,
      app_name: 'Visual Studio Code',
      title: 'cordisx',
      layer: 0,
      bounds: { x: 40, y: 40, width: 1440, height: 900 },
      is_on_screen: true,
      z_index: 5,
    },
    {
      window_id: 33,
      pid: 205,
      app_name: '飞书',
      title: '飞书',
      layer: 0,
      bounds: { x: 0, y: 0, width: 1400, height: 900 },
      is_on_screen: false,
      z_index: 12,
    },
    {
      window_id: 34,
      pid: 205,
      app_name: '飞书',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 1400, height: 900 },
      is_on_screen: false,
      z_index: 54,
    },

    // App that only has untitled windows -> collapse to single largest surface
    {
      window_id: 40,
      pid: 206,
      app_name: 'UU远程',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 500, height: 500 },
      is_on_screen: false,
      z_index: 90,
    },
    {
      window_id: 41,
      pid: 206,
      app_name: 'UU远程',
      title: '',
      layer: 0,
      bounds: { x: 0, y: 0, width: 928, height: 680 },
      is_on_screen: false,
      z_index: 68,
    },
  ]

  it('filters macOS system daemons, non-normal layers, tiny strips, zero-alpha, and redundant untitled windows while preserving & sorting real apps', () => {
    const filtered = filterDesktopCuaWindows(sampleNoisyWindows)
    expect(filtered.map(w => ({ id: w.window_id, app: w.app_name, title: w.title }))).toEqual([
      // Titled + on-screen, sorted frontmost (lowest z_index) first
      { id: 32, app: 'Visual Studio Code', title: 'cordisx' },
      { id: 31, app: 'Google Chrome', title: 'GitHub' },
      // Titled + off-screen, sorted by z_index
      { id: 33, app: '飞书', title: '飞书' },
      { id: 30, app: 'ChatGPT', title: 'miniapp agent' },
      // Untitled-only real app collapsed to single largest window, sorted after titled apps
      { id: 41, app: 'UU远程', title: '' },
    ])
  })

  it('preserves raw windows when includeSystemWindows is true', () => {
    const raw = filterDesktopCuaWindows(sampleNoisyWindows, { includeSystemWindows: true })
    expect(raw).toHaveLength(sampleNoisyWindows.length)

    const payload = filterDesktopCuaWindowsPayload(
      { current_space_id: 2, windows: sampleNoisyWindows },
      { includeSystemWindows: false },
    ) as { current_space_id: number; windows: readonly unknown[] }
    expect(payload.current_space_id).toBe(2)
    expect(payload.windows).toHaveLength(5)
  })

  it('applies default filtering in DesktopCuaCapabilityAdapter list-windows and supports includeSystemWindows override', async () => {
    const seenArgv: readonly string[][] = []
    const runner: CuaCommandRunner = async input => {
      ;(seenArgv as string[][]).push([...input.argv])
      return {
        exitCode: 0,
        stdout: JSON.stringify({ current_space_id: null, windows: sampleNoisyWindows }),
        stderr: '',
        timedOut: false,
        truncated: false,
      }
    }
    const adapter = new DesktopCuaCapabilityAdapter({ runner, probeCacheTtlMs: 0 })

    // Default call filters out noise and does NOT forward unknown includeSystemWindows field to cua-driver CLI
    const defaultRes = await adapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'list-windows',
      params: {},
      callerNodeId: 'node_a',
      targetNodeId: 'node_b',
      isRemoteCaller: false,
      accessLevel: 'view-only',
    })
    expect(defaultRes.ok).toBe(true)
    expect((defaultRes.data as { windows: unknown[] }).windows).toHaveLength(5)
    expect(seenArgv[0]).toEqual(['list_windows', '{}'])

    // Explicit includeSystemWindows: true returns raw unfiltered windows
    const rawRes = await adapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'list-windows',
      params: { includeSystemWindows: true },
      callerNodeId: 'node_a',
      targetNodeId: 'node_b',
      isRemoteCaller: false,
      accessLevel: 'view-only',
    })
    expect(rawRes.ok).toBe(true)
    expect((rawRes.data as { windows: unknown[] }).windows).toHaveLength(sampleNoisyWindows.length)
    expect(seenArgv[1]).toEqual(['list_windows', '{}'])

    // Rejects invalid non-boolean includeSystemWindows
    const badRes = await adapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'list-windows',
      params: { includeSystemWindows: 'yes' },
      callerNodeId: 'node_a',
      targetNodeId: 'node_b',
      isRemoteCaller: false,
      accessLevel: 'view-only',
    })
    expect(badRes.ok).toBe(false)
    expect(badRes.errorCode).toBe('INVALID_PARAMS')
  })
})
