import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import {
  type AdbCommandRunInput,
  type AdbCommandRunner,
  createMobileAdbCapabilityAdapter,
  encodeAndroidShellInputText,
  handleMeshLocalManagerHttpRequest,
  handleMeshPeerHttpRoutes,
  isValidMeshNodeDescriptor,
  MESH_DEFAULT_ZONE_ID,
  MeshCapabilityManager,
  MeshNodeService,
  MOBILE_ADB_CAPABILITY_ID,
  parseAdbDevicesOutput,
  parseAndroidUiXml,
  parseDumpsysBattery,
  parsePngDimensions,
  parseWmSizeOutput,
  resetMeshCapabilityRegistriesForTests,
  resolveAdbBinaryCandidates,
  toAdbEndpointId,
} from '../packages/cli/src/mesh/index.js'

const OWNER_PRINCIPAL: ManagerPrincipal = {
  kind: 'owner',
  accountId: 'local-owner',
  role: 'admin',
  displayName: 'Local Owner',
}

// Valid 1x1 PNG buffer (width=1, height=1) with IHDR header
const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
)

const SAMPLE_ADB_DEVICES_L = `List of devices attached
* daemon not running; starting now at tcp:5037
* daemon started successfully
R5CT123ABC             device usb:1-1 product:tokay model:Pixel_9 device:tokay transport_id:1
192.168.1.42:5555      device product:husky model:Pixel_8_Pro device:husky transport_id:2
0A99887766             unauthorized usb:1-2 transport_id:3
emulator-5554          offline transport_id:4
`

const SAMPLE_UI_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.cordisx.demo" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="立即提交" resource-id="com.cordisx.demo:id/btn_submit" class="android.widget.Button" package="com.cordisx.demo" content-desc="Submit Button" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" selected="false" bounds="[720,2100][1020,2220]" />
  </node>
</hierarchy>
UI hierchary dumped to: /dev/tty`

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  resetMeshCapabilityRegistriesForTests()
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

async function createTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-adb-'))
  cleanupQueue.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('ADB parsers, binary resolution & security validators', () => {
  it('parses adb devices -l with USB, wireless TCP/IP, unauthorized, and offline states', () => {
    const devices = parseAdbDevicesOutput(SAMPLE_ADB_DEVICES_L)
    expect(devices).toHaveLength(4)

    expect(devices[0]).toMatchObject({
      serial: 'R5CT123ABC',
      state: 'device',
      carrier: 'usb',
      isTcp: false,
      model: 'Pixel 9',
      device: 'tokay',
      transportId: '1',
      displayName: 'Pixel 9 (R5CT123ABC)',
    })
    expect(devices[1]).toMatchObject({
      serial: '192.168.1.42:5555',
      state: 'device',
      carrier: 'adb',
      isTcp: true,
      model: 'Pixel 8 Pro',
      device: 'husky',
      transportId: '2',
      displayName: 'Pixel 8 Pro (192.168.1.42:5555)',
    })
    expect(devices[2]).toMatchObject({
      serial: '0A99887766',
      state: 'unauthorized',
      carrier: 'usb',
    })
    expect(devices[3]).toMatchObject({
      serial: 'emulator-5554',
      state: 'offline',
      carrier: 'usb',
    })
  })

  it('normalizes uppercase and TCP serials to valid Mesh endpoint IDs', () => {
    expect(toAdbEndpointId('R5CT123ABC')).toBe('mobile-adb:r5ct123abc')
    expect(toAdbEndpointId('192.168.1.42:5555')).toBe('mobile-adb:192.168.1.42:5555')
    expect(toAdbEndpointId('emulator-5554')).toBe('mobile-adb:emulator-5554')
  })

  it('resolves ADB binary candidates from ADB_PATH, PATH, macOS SDK, and Homebrew', () => {
    const candidates = resolveAdbBinaryCandidates({
      env: { ADB_PATH: '/custom/adb' },
      homeDir: '/Users/dev',
      fileExists: p => p === '/Users/dev/Library/Android/sdk/platform-tools/adb' || p === '/opt/homebrew/bin/adb',
    })
    expect(candidates).toEqual([
      '/custom/adb',
      'adb',
      '/Users/dev/Library/Android/sdk/platform-tools/adb',
      '/opt/homebrew/bin/adb',
    ])
  })

  it('parses PNG dimensions, wm size, dumpsys battery, and uiautomator XML', () => {
    expect(parsePngDimensions(VALID_1X1_PNG)).toEqual({ width: 1, height: 1 })
    expect(parseWmSizeOutput('Physical size: 1080x2400\nOverride size: 720x1600\n')).toEqual({
      resolution: '720x1600',
      width: 720,
      height: 1600,
    })
    expect(parseDumpsysBattery('  AC powered: false\n  USB powered: true\n  status: 2\n  level: 84\n')).toEqual({
      batteryLevel: 84,
      batteryCharging: true,
    })
    const nodes = parseAndroidUiXml(SAMPLE_UI_XML)
    expect(nodes).toHaveLength(2)
    expect(nodes[1]).toMatchObject({
      className: 'android.widget.Button',
      resourceId: 'com.cordisx.demo:id/btn_submit',
      text: '立即提交',
      contentDesc: 'Submit Button',
      clickable: true,
      depth: 1,
      bounds: { x: 720, y: 2100, width: 300, height: 120 },
    })
    expect(encodeAndroidShellInputText("hello $(rm -rf /) 'world'")).toBe("'hello%s$(rm%s-rf%s/)%s'\\''world'\\'''")
  })
})

describe('MobileAdbCapabilityAdapter fail-closed security, injection defense & actions', () => {
  it('gracefully reports available=false when adb binary is not installed (ENOENT)', async () => {
    const adapter = createMobileAdbCapabilityAdapter({
      binaryPath: '/nonexistent/adb',
      disableEndpointProjection: true,
      runner: async () => ({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        spawnErrorCode: 'ENOENT',
        spawnErrorMessage: 'spawn /nonexistent/adb ENOENT',
      }),
    })

    const desc = await adapter.describe()
    expect(desc.id).toBe(MOBILE_ADB_CAPABILITY_ID)
    expect(desc.available).toBe(false)
    expect(desc.defaultAccessLevel).toBe('disabled')
    expect(desc.unavailableReason).toContain('adb CLI not installed')
  })

  it('rejects shell metacharacters, command substitution, invalid packages, keyevents, URLs, and host:port', async () => {
    const calls: AdbCommandRunInput[] = []
    const adapter = createMobileAdbCapabilityAdapter({
      binaryPath: 'adb',
      disableEndpointProjection: true,
      runner: async input => {
        calls.push(input)
        return {
          exitCode: 0,
          stdout: 'Android Debug Bridge version 1.0.41',
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      },
    })

    const invoke = (action: string, params: Record<string, unknown>) =>
      adapter.invoke({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action,
        params,
        callerNodeId: 'node_111111111111111111111111',
        targetNodeId: 'node_111111111111111111111111',
        isRemoteCaller: false,
        accessLevel: 'full-control',
      })

    expect((await invoke('tap', { serial: 'R5CT;rm -rf /', x: 10, y: 20 })).errorCode).toBe('INVALID_PARAMS')
    expect((await invoke('tap', { serial: '$(whoami)', x: 10, y: 20 })).errorCode).toBe('INVALID_PARAMS')
    expect((await invoke('tap', { serial: '-H', x: 10, y: 20 })).errorCode).toBe('INVALID_PARAMS')
    expect((await invoke('launch-app', { serial: 'R5CT123ABC', packageName: 'com.foo;id' })).errorCode).toBe(
      'INVALID_PARAMS',
    )
    expect((await invoke('launch-app', { serial: 'R5CT123ABC', packageName: '$(cat /etc/passwd)' })).errorCode).toBe(
      'INVALID_PARAMS',
    )
    expect((await invoke('keyevent', { serial: 'R5CT123ABC', key: 'POWER;reboot' })).errorCode).toBe('INVALID_PARAMS')
    expect((await invoke('keyevent', { serial: 'R5CT123ABC', key: 'POWER' })).errorCode).toBe('INVALID_PARAMS')
    expect((await invoke('open-url', { serial: 'R5CT123ABC', url: 'https://example.com/$(id)' })).errorCode).toBe(
      'INVALID_PARAMS',
    )
    expect((await invoke('open-url', { serial: 'R5CT123ABC', url: 'file:///etc/passwd' })).errorCode).toBe(
      'INVALID_PARAMS',
    )
    expect((await invoke('connect-wireless', { hostPort: '192.168.1.42:5555;id' })).errorCode).toBe('INVALID_PARAMS')
    expect((await invoke('connect-wireless', { hostPort: '192.168.1.42:99999' })).errorCode).toBe('INVALID_PARAMS')
    expect((await invoke('input-text', { serial: 'R5CT123ABC', text: 'abc\nreboot' })).errorCode).toBe('INVALID_PARAMS')
    expect(
      (await invoke('tap', JSON.parse('{"__proto__":{"polluted":true},"serial":"R5CT123ABC","x":1,"y":1}'))).errorCode,
    )
      .toBe('INVALID_PARAMS')

    // Zero adb commands should have been executed for rejected inputs!
    expect(calls).toHaveLength(0)
  })

  it('executes screenshot, dump-ui (/dev/tty + /sdcard/.cx-ui.xml fallback cleanup), tap, swipe, keyevent, input-text', async () => {
    const calls: AdbCommandRunInput[] = []
    let failTtyDump = false

    const runner: AdbCommandRunner = async input => {
      calls.push(input)
      const joined = input.argv.join(' ')
      if (input.argv[0] === 'version') {
        return {
          exitCode: 0,
          stdout: 'Android Debug Bridge version 1.0.41\n',
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      }
      if (joined.includes('exec-out screencap -p')) {
        return {
          exitCode: 0,
          stdout: VALID_1X1_PNG.toString('binary'),
          stdoutBuffer: VALID_1X1_PNG,
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      }
      if (joined.includes('exec-out uiautomator dump /dev/tty')) {
        if (failTtyDump) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'ERROR: could not get idle state',
            timedOut: false,
            truncated: false,
          }
        }
        return { exitCode: 0, stdout: SAMPLE_UI_XML, stderr: '', timedOut: false, truncated: false }
      }
      if (joined.includes('exec-out cat /sdcard/.cx-ui.xml')) {
        return { exitCode: 0, stdout: SAMPLE_UI_XML, stderr: '', timedOut: false, truncated: false }
      }
      if (input.argv[0] === 'connect') {
        return { exitCode: 0, stdout: `connected to ${input.argv[1]}`, stderr: '', timedOut: false, truncated: false }
      }
      if (input.argv[0] === 'devices') {
        return { exitCode: 0, stdout: SAMPLE_ADB_DEVICES_L, stderr: '', timedOut: false, truncated: false }
      }
      return { exitCode: 0, stdout: 'OK\n', stderr: '', timedOut: false, truncated: false }
    }

    const adapter = createMobileAdbCapabilityAdapter({
      binaryPath: 'adb',
      disableEndpointProjection: true,
      runner,
    })

    const invoke = (action: string, params: Record<string, unknown>) =>
      adapter.invoke({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action,
        params,
        callerNodeId: 'node_111111111111111111111111',
        targetNodeId: 'node_111111111111111111111111',
        isRemoteCaller: false,
        accessLevel: 'full-control',
      })

    const shot = await invoke('screenshot', { serial: 'R5CT123ABC' })
    expect(shot.ok).toBe(true)
    expect((shot.data as { width: number; height: number; dataUrl: string }).width).toBe(1)
    expect((shot.data as { dataUrl: string }).dataUrl).toMatch(/^data:image\/png;base64,/u)

    // Primary /dev/tty dump
    const dump1 = await invoke('dump-ui', { serial: 'R5CT123ABC' })
    expect(dump1.ok).toBe(true)
    expect((dump1.data as { nodes: unknown[] }).nodes).toHaveLength(2)

    // Fallback to /sdcard/.cx-ui.xml + pull + rm -f cleanup
    failTtyDump = true
    const dump2 = await invoke('dump-ui', { serial: 'R5CT123ABC' })
    expect(dump2.ok).toBe(true)
    expect(calls.some(c => c.argv.join(' ') === '-s R5CT123ABC shell uiautomator dump /sdcard/.cx-ui.xml')).toBe(true)
    expect(calls.some(c => c.argv.join(' ') === '-s R5CT123ABC exec-out cat /sdcard/.cx-ui.xml')).toBe(true)
    expect(calls.some(c => c.argv.join(' ') === '-s R5CT123ABC shell rm -f /sdcard/.cx-ui.xml')).toBe(true)

    // Unicode input-text uses base64 broadcast (zero shell injection!)
    const unicodeRes = await invoke('input-text', { serial: 'R5CT123ABC', text: '你好安卓' })
    expect(unicodeRes.ok).toBe(true)
    expect(calls.some(c => c.argv.includes('ADB_INPUT_B64'))).toBe(true)

    // Keyevent allowlist
    const keyRes = await invoke('keyevent', { serial: 'R5CT123ABC', key: 'back' })
    expect(keyRes.ok).toBe(true)
    expect(calls.some(c => c.argv.join(' ') === '-s R5CT123ABC shell input keyevent KEYCODE_BACK')).toBe(true)
  })

  it('enforces fail-closed 5-tier access levels in MeshCapabilityManager', async () => {
    const homeDir = await createTempHome()
    const adapter = createMobileAdbCapabilityAdapter({
      binaryPath: 'adb',
      disableEndpointProjection: true,
      runner: async input => {
        if (input.argv[0] === 'version') {
          return {
            exitCode: 0,
            stdout: 'Android Debug Bridge version 1.0.41',
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        if (input.argv[0] === 'devices') {
          return { exitCode: 0, stdout: SAMPLE_ADB_DEVICES_L, stderr: '', timedOut: false, truncated: false }
        }
        if (input.argv.includes('uiautomator')) {
          return { exitCode: 0, stdout: SAMPLE_UI_XML, stderr: '', timedOut: false, truncated: false }
        }
        return { exitCode: 0, stdout: 'OK', stderr: '', timedOut: false, truncated: false }
      },
    })

    const manager = new MeshCapabilityManager(homeDir, {
      includeGlobalRegistries: false,
      initialHandlers: [adapter],
    })
    const nodeId = 'node_111111111111111111111111'

    // Default policy is disabled (fail-closed)
    const defaultPolicy = await manager.getPolicy(MOBILE_ADB_CAPABILITY_ID)
    expect(defaultPolicy.enabled).toBe(false)
    expect(defaultPolicy.accessLevel).toBe('disabled')

    const deniedDisabled = await manager.invokeLocal({
      capabilityId: MOBILE_ADB_CAPABILITY_ID,
      action: 'list-devices',
      callerNodeId: nodeId,
      targetNodeId: nodeId,
    })
    expect(deniedDisabled.ok).toBe(false)
    if (!deniedDisabled.ok) expect(deniedDisabled.code).toBe('CAPABILITY_DISABLED')

    // view-only allows list-devices, blocks dump-ui & tap
    await manager.setPolicy(MOBILE_ADB_CAPABILITY_ID, { enabled: true, accessLevel: 'view-only' })
    expect(
      (await manager.invokeLocal({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action: 'list-devices',
        callerNodeId: nodeId,
        targetNodeId: nodeId,
      })).ok,
    ).toBe(true)
    const deniedDump = await manager.invokeLocal({
      capabilityId: MOBILE_ADB_CAPABILITY_ID,
      action: 'dump-ui',
      params: { serial: 'R5CT123ABC' },
      callerNodeId: nodeId,
      targetNodeId: nodeId,
    })
    expect(deniedDump.ok).toBe(false)
    if (!deniedDump.ok) expect(deniedDump.code).toBe('CAPABILITY_ACCESS_DENIED')

    // comment-inspect allows dump-ui, blocks tap
    await manager.setPolicy(MOBILE_ADB_CAPABILITY_ID, { enabled: true, accessLevel: 'comment-inspect' })
    expect(
      (await manager.invokeLocal({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action: 'dump-ui',
        params: { serial: 'R5CT123ABC' },
        callerNodeId: nodeId,
        targetNodeId: nodeId,
      })).ok,
    ).toBe(true)
    expect(
      (await manager.invokeLocal({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action: 'tap',
        params: { serial: 'R5CT123ABC', x: 100, y: 200 },
        callerNodeId: nodeId,
        targetNodeId: nodeId,
      })).ok,
    ).toBe(false)

    // interact allows tap, blocks launch-app & blocks viewer role
    await manager.setPolicy(MOBILE_ADB_CAPABILITY_ID, { enabled: true, accessLevel: 'interact' })
    expect(
      (await manager.invokeLocal({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action: 'tap',
        params: { serial: 'R5CT123ABC', x: 100, y: 200 },
        callerNodeId: nodeId,
        targetNodeId: nodeId,
      })).ok,
    ).toBe(true)
    expect(
      (await manager.invokeLocal({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action: 'tap',
        params: { serial: 'R5CT123ABC', x: 100, y: 200 },
        callerNodeId: nodeId,
        targetNodeId: nodeId,
        callerRole: 'viewer',
      })).ok,
    ).toBe(false)
    expect(
      (await manager.invokeLocal({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action: 'launch-app',
        params: { serial: 'R5CT123ABC', packageName: 'com.cordisx.demo' },
        callerNodeId: nodeId,
        targetNodeId: nodeId,
      })).ok,
    ).toBe(false)

    // full-control allows launch-app
    await manager.setPolicy(MOBILE_ADB_CAPABILITY_ID, { enabled: true, accessLevel: 'full-control' })
    expect(
      (await manager.invokeLocal({
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        action: 'launch-app',
        params: { serial: 'R5CT123ABC', packageName: 'com.cordisx.demo' },
        callerNodeId: nodeId,
        targetNodeId: nodeId,
      })).ok,
    ).toBe(true)
  })
})

describe('Mesh auto-wiring, physical Android device projection & remote HTTP invocation', () => {
  it('auto-registers mobile-adb in MeshNodeService, projects USB & wireless phones into topology, and serves remote invoke', async () => {
    let devicesOutput = SAMPLE_ADB_DEVICES_L
    const adbRunner: AdbCommandRunner = async input => {
      if (input.argv[0] === 'version') {
        return {
          exitCode: 0,
          stdout: 'Android Debug Bridge version 1.0.41\n',
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      }
      if (input.argv[0] === 'devices') {
        return { exitCode: 0, stdout: devicesOutput, stderr: '', timedOut: false, truncated: false }
      }
      if (input.argv.includes('screencap')) {
        return {
          exitCode: 0,
          stdout: VALID_1X1_PNG.toString('binary'),
          stdoutBuffer: VALID_1X1_PNG,
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      }
      return { exitCode: 0, stdout: 'OK', stderr: '', timedOut: false, truncated: false }
    }

    const macHome = await createTempHome()
    let macOrigin = ''
    const macService = new MeshNodeService({
      homeDir: macHome,
      autoInitIfPresent: false,
      disableBuiltinCuaAdapter: true,
      includeGlobalCapabilities: false,
      adbAdapterOptions: {
        binaryPath: 'adb',
        runner: adbRunner,
        probeCacheTtlMs: 0,
        discoveryCacheTtlMs: 0,
      },
      getEndpoints: () => (macOrigin ? [{ transport: 'lan-http', url: macOrigin, priority: 10 }] : []),
    })
    await macService.init({ displayName: 'Work Mac', zoneId: MESH_DEFAULT_ZONE_ID })
    await macService.capabilities.setPolicy(MOBILE_ADB_CAPABILITY_ID, { enabled: true, accessLevel: 'interact' })

    const descriptor = await macService.getSelfDescriptor(undefined, MESH_DEFAULT_ZONE_ID)
    expect(isValidMeshNodeDescriptor(descriptor)).toBe(true)
    expect(descriptor.capabilities.deviceCapabilities?.some(c => c.id === MOBILE_ADB_CAPABILITY_ID)).toBe(true)
    // Only the 2 online 'device' rows should be projected (unauthorized & offline excluded)
    expect(descriptor.capabilities.deviceEndpoints).toHaveLength(2)
    expect(descriptor.capabilities.deviceEndpoints?.find(ep => ep.id === 'mobile-adb:r5ct123abc')).toMatchObject({
      displayName: 'Pixel 9 (R5CT123ABC)',
      kind: 'mobile',
      deviceClass: 'physical',
      carrier: 'usb',
      capabilityId: 'mobile-adb',
      health: 'healthy',
    })
    expect(descriptor.capabilities.deviceEndpoints?.find(ep => ep.id === 'mobile-adb:192.168.1.42:5555')).toMatchObject(
      {
        displayName: 'Pixel 8 Pro (192.168.1.42:5555)',
        kind: 'mobile',
        deviceClass: 'physical',
        carrier: 'adb',
        capabilityId: 'mobile-adb',
        health: 'healthy',
      },
    )

    // Verify topology graph projects Mac --[usb]--> Pixel 9 and Mac --[adb]--> Pixel 8 Pro
    const topo = await macService.topology.buildTopologyGraph(macService)
    const macNodeId = descriptor.nodeId
    const pixel9Node = topo.nodes.find(n => n.nodeId === `${macNodeId}/mobile-adb:r5ct123abc`)
    const pixel8Node = topo.nodes.find(n => n.nodeId === `${macNodeId}/mobile-adb:192.168.1.42:5555`)
    expect(pixel9Node).toMatchObject({
      deviceKind: 'mobile',
      deviceClass: 'physical',
      carrier: 'usb',
      parentNodeId: macNodeId,
      isDeviceEndpoint: true,
    })
    expect(pixel8Node).toMatchObject({
      deviceKind: 'mobile',
      deviceClass: 'physical',
      carrier: 'adb',
      parentNodeId: macNodeId,
      isDeviceEndpoint: true,
    })
    expect(
      topo.edges.some(e =>
        e.sourceNodeId === macNodeId && e.targetNodeId === pixel9Node?.nodeId && e.transportKind === 'usb'
      ),
    ).toBe(true)
    expect(
      topo.edges.some(e =>
        e.sourceNodeId === macNodeId && e.targetNodeId === pixel8Node?.nodeId && e.transportKind === 'adb'
      ),
    ).toBe(true)

    // Unplugging Pixel 8 removes its endpoint cleanly
    devicesOutput = 'List of devices attached\nR5CT123ABC device model:Pixel_9 transport_id:1\n'
    const refreshed = await macService.getSelfDescriptor(undefined, MESH_DEFAULT_ZONE_ID)
    expect(refreshed.capabilities.deviceEndpoints).toHaveLength(1)
    expect(refreshed.capabilities.deviceEndpoints?.[0]?.id).toBe('mobile-adb:r5ct123abc')

    // Start local HTTP route server & test /api/mesh/nodes/self/capabilities/mobile-adb/invoke
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', macOrigin || 'http://127.0.0.1')
      if (await handleMeshPeerHttpRoutes({ request: req, response: res, service: macService })) return
      if (
        await handleMeshLocalManagerHttpRequest({
          request: req,
          response: res,
          url,
          service: macService,
          principal: OWNER_PRINCIPAL,
          canManageMesh: true,
        })
      ) {
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    macOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    cleanupQueue.push(async () => {
      await macService.close()
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })

    const invokeRes = await fetch(`${macOrigin}/api/mesh/nodes/self/capabilities/mobile-adb/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'screenshot', params: { serial: 'R5CT123ABC' } }),
    })
    expect(invokeRes.status).toBe(200)
    const body = (await invokeRes.json()) as { ok: boolean; result?: { ok: boolean; data?: { dataUrl?: string } } }
    expect(body.ok).toBe(true)
    expect(body.result?.ok).toBe(true)
    expect(body.result?.data?.dataUrl).toMatch(/^data:image\/png;base64,/u)
  })
})
