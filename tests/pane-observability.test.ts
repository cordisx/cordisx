import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HELP } from '../packages/cli/src/cli/help.js'
import type { ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { handleAuthenticatedPaneObservabilityRoutes } from '../packages/cli/src/cli/manager-web-pane-observability-routes.js'
import { executePaneActivityCommand } from '../packages/cli/src/cli/pane-activity-command.js'
import {
  DEFAULT_PANE_OBSERVABILITY_CONFIG,
  HOST_PANE_OBSERVABILITY_NAMESPACE,
  isValidPaneStorageBaseDir,
  isValidPaneStorageSubdir,
} from '../packages/cli/src/config/layered-config.js'
import {
  PaneActivityStore,
  PaneObservabilityService,
  PaneRecordingStore,
  REDACTED_PLACEHOLDER,
  resolvePaneObservabilityPaths,
} from '../packages/cli/src/pane-observability/index.js'
import { evaluateEffectivePermissions } from '../packages/cli/src/rbac-policy.js'
import type { CdpClient } from '../packages/plugin-browser-cdp/src/cdp-client.js'
import { BrowserCdpSessionService } from '../packages/plugin-browser-cdp/src/session-service.js'

const tempDirs: string[] = []

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-pane-obs-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function mockHttpCall(input: {
  readonly method: string
  readonly pathname: string
  readonly body?: unknown
}): {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly readResult: () => { readonly status: number; readonly json: Record<string, unknown> }
} {
  const payload = input.body !== undefined ? JSON.stringify(input.body) : ''
  const request = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as unknown as IncomingMessage
  request.method = input.method
  request.url = input.pathname
  request.headers = { 'content-type': 'application/json' }

  let status = 200
  let rawBody = ''
  const response = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return response
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) rawBody += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      ;(response as { writableEnded: boolean }).writableEnded = true
      return response
    },
  } as unknown as ServerResponse

  return {
    request,
    response,
    url: new URL(input.pathname, 'http://127.0.0.1:19646'),
    readResult: () => ({ status, json: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {} }),
  }
}

describe('host.pane-observability layered config & storage path safety', () => {
  it('resolves defaults, platform overrides, user overrides, and enforces platform lockedKeys', async () => {
    const homeDir = await makeTempHome()
    const service = new PaneObservabilityService({ homeDir })

    const initial = await service.resolveConfig('member_0001')
    expect(initial.namespace).toBe(HOST_PANE_OBSERVABILITY_NAMESPACE)
    expect(initial.config).toEqual(DEFAULT_PANE_OBSERVABILITY_CONFIG)
    expect(initial.resolvedStorage.baseDir).toBe(path.join(homeDir, 'pane-artifacts'))
    expect(initial.resolvedStorage.logsDir).toBe(path.join(homeDir, 'pane-artifacts', 'logs'))
    expect(initial.resolvedStorage.recordingsDir).toBe(path.join(homeDir, 'pane-artifacts', 'recordings'))

    // Platform sets custom subdir & locks storage.baseDir + activityLog.redactSensitiveInputs
    const customBase = path.join(homeDir, 'org-artifacts')
    const platRes = await service.updatePlatformConfig({
      values: {
        storage: { baseDir: customBase, logsSubdir: 'audit-logs' },
        recording: { enabled: true, fps: 5 },
      },
      lockedKeys: ['storage.baseDir', 'activityLog.redactSensitiveInputs'],
    })
    expect(platRes.ok).toBe(true)

    // User can override unlocked keys
    const userOk = await service.updateUserConfig('member_0001', {
      recording: { fps: 1, quality: 'high' },
    })
    expect(userOk.ok).toBe(true)
    if (userOk.ok) {
      expect(userOk.snapshot.config.recording.fps).toBe(1)
      expect(userOk.snapshot.config.recording.quality).toBe('high')
      expect(userOk.snapshot.config.recording.enabled).toBe(true)
      expect(userOk.snapshot.provenance['recording.fps']).toBe('user')
      expect(userOk.snapshot.provenance['recording.enabled']).toBe('platform')
      expect(userOk.snapshot.resolvedStorage.baseDir).toBe(customBase)
      expect(userOk.snapshot.resolvedStorage.logsDir).toBe(path.join(customBase, 'audit-logs'))
    }

    // User CANNOT override platform-locked storage.baseDir or redactSensitiveInputs
    const lockedBaseAttempt = await service.updateUserConfig('member_0001', {
      storage: { baseDir: path.join(homeDir, 'rogue-dir') },
    })
    expect(lockedBaseAttempt.ok).toBe(false)
    if (!lockedBaseAttempt.ok) {
      expect(lockedBaseAttempt.status).toBe(403)
      expect(lockedBaseAttempt.error).toBe('CONFIG_KEY_LOCKED')
    }

    const lockedRedactAttempt = await service.updateUserConfig('member_0001', {
      'activityLog.redactSensitiveInputs': false,
    })
    expect(lockedRedactAttempt.ok).toBe(false)
    if (!lockedRedactAttempt.ok) {
      expect(lockedRedactAttempt.status).toBe(403)
      expect(lockedRedactAttempt.error).toBe('CONFIG_KEY_LOCKED')
    }
  })

  it('rejects path traversal, system roots, and invalid subdirectory names', async () => {
    const homeDir = await makeTempHome()
    const service = new PaneObservabilityService({ homeDir })

    for (const badBase of ['../escape', '<CORDISX_HOME>/../outside', '/etc', '/usr', 'foo\0bar', 'a/../../b']) {
      expect(isValidPaneStorageBaseDir(badBase)).toBe(false)
      const res = await service.updatePlatformConfig({ values: { storage: { baseDir: badBase } } })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.status).toBe(400)
    }

    for (const badSubdir of ['../logs', '/abs', 'a\\b', 'logs/../x', '', '.']) {
      expect(isValidPaneStorageSubdir(badSubdir)).toBe(false)
      const res = await service.updatePlatformConfig({ values: { storage: { logsSubdir: badSubdir } } })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.status).toBe(400)
    }

    expect(() =>
      resolvePaneObservabilityPaths(homeDir, {
        baseDir: '../outside',
        logsSubdir: 'logs',
        recordingsSubdir: 'recordings',
      })
    ).toThrow()
  })
})

describe('PaneActivityStore redaction, filtering, summary & retention pruning', () => {
  it('redacts secrets/passwords, filters by conversation/since, summarizes for AI, and prunes old/oversized logs', async () => {
    const homeDir = await makeTempHome()
    const logsDir = path.join(homeDir, 'logs')
    const store = new PaneActivityStore()
    const cfg = DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog

    const t1 = new Date('2026-12-16T05:00:00.000Z')
    const t2 = new Date('2026-12-16T05:50:00.000Z')
    const t3 = new Date('2026-12-16T05:55:00.000Z')

    const nav = await store.record(
      logsDir,
      {
        conversationId: 'conv-alpha',
        paneId: 'browser-1',
        paneType: 'browser-cdp',
        action: 'navigate',
        summary: 'Opened dashboard with token Bearer supersecret12345678 and key cxk_live_abcdef123456',
        url: 'https://app.example.com/settings?token=my_secret_tok&tab=general',
        metadata: { apiKey: 'cxk_secret_999999999', safeKey: 'ok' },
      },
      cfg,
      { now: t1 },
    )
    expect(nav.recorded).toBe(true)
    if (nav.recorded) {
      expect(nav.event.summary).not.toContain('supersecret12345678')
      expect(nav.event.summary).not.toContain('cxk_live_abcdef123456')
      expect(nav.event.summary).toContain(REDACTED_PLACEHOLDER)
      expect(nav.event.url).not.toContain('my_secret_tok')
      expect(nav.event.url).toContain('tab=general')
      expect(nav.event.metadata?.apiKey).toBe(REDACTED_PLACEHOLDER)
      expect(nav.event.metadata?.safeKey).toBe('ok')
    }

    const pw = await store.record(
      logsDir,
      {
        conversationId: 'conv-alpha',
        paneId: 'browser-1',
        paneType: 'browser-cdp',
        action: 'type_text',
        summary: 'Typed Hunter2! into password box',
        selector: 'input[type="password"]',
        targetLabel: 'Password',
        metadata: { inputType: 'password', text: 'Hunter2!' },
      },
      cfg,
      { now: t2 },
    )
    expect(pw.recorded).toBe(true)
    if (pw.recorded) {
      expect(pw.event.summary).not.toContain('Hunter2!')
      expect(pw.event.summary).toContain(REDACTED_PLACEHOLDER)
      expect(pw.event.metadata?.text).toBe(REDACTED_PLACEHOLDER)
    }

    await store.record(
      logsDir,
      {
        conversationId: 'conv-alpha',
        paneId: 'browser-1',
        paneType: 'browser-cdp',
        action: 'review_comment',
        summary: 'Commented: fix CTA contrast',
        targetLabel: 'Submit button',
        selector: 'button.cta',
        recordingId: 'rec_20261216_abc12345',
      },
      cfg,
      { now: t3 },
    )

    await store.record(
      logsDir,
      {
        conversationId: 'conv-beta',
        paneId: 'desktop-1',
        paneType: 'desktop-cua',
        action: 'click',
        summary: 'Clicked Finder window',
      },
      cfg,
      { now: t3 },
    )

    // Filter by conversation + relative since window (15m from 06:00 -> t2 & t3)
    const nowMs = Date.parse('2026-12-16T06:00:00.000Z')
    const recentAlpha = await store.query(
      logsDir,
      { conversationId: 'conv-alpha', since: '15m' },
      { nowMs },
    )
    expect(recentAlpha.total).toBe(2)
    expect(recentAlpha.events.map(e => e.action)).toEqual(['type_text', 'review_comment'])

    // Summary narrative + markdown
    const summary = await store.summarize(logsDir, { conversationId: 'conv-alpha' }, { nowMs })
    expect(summary.totalEvents).toBe(3)
    expect(summary.reviewComments[0]).toContain('fix CTA contrast')
    expect(summary.recordingIds).toEqual(['rec_20261216_abc12345'])
    expect(summary.markdown).toContain('### Sidebar User Activity (3 events)')
    expect(summary.markdown).toContain('browser-cdp')

    // Retention pruning removes expired daily file
    const oldFile = path.join(logsDir, '2026-11-01.jsonl')
    await writeFile(
      oldFile,
      '{"id":"old","ts":"2026-11-01T00:00:00.000Z","paneId":"p","paneType":"b","action":"click","summary":"old"}\n',
    )
    const oldDate = new Date('2026-11-01T00:00:00.000Z')
    await utimes(oldFile, oldDate, oldDate)

    const pruned = await store.prune(logsDir, { retentionDays: 14, maxStorageMb: 512 }, { nowMs })
    expect(pruned.removedFiles).toBeGreaterThanOrEqual(1)
  })
})

describe('PaneRecordingStore lifecycle & optional ffmpeg muxing', () => {
  it('supports start -> appendFrame -> stop (fallback frames & mocked ffmpeg) -> list/get/delete', async () => {
    const homeDir = await makeTempHome()
    const recordingsDir = path.join(homeDir, 'recordings')

    // Case 1: ffmpeg unavailable -> gracefully keeps frames + manifest
    const noFfmpegStore = new PaneRecordingStore({ disableFfmpeg: true })
    const rec1 = await noFfmpegStore.start(
      recordingsDir,
      { conversationId: 'conv-1', paneId: 'pane-1', paneType: 'browser-cdp' },
      DEFAULT_PANE_OBSERVABILITY_CONFIG.recording,
    )
    expect(rec1.status).toBe('recording')
    expect(noFfmpegStore.getActiveRecordingIdForPane('pane-1')).toBe(rec1.id)

    const frame1 = await noFfmpegStore.appendFrame(recordingsDir, rec1.id, {
      dataBase64: Buffer.from('fake-jpeg-frame-1').toString('base64'),
      format: 'jpeg',
    })
    expect(frame1.frameIndex).toBe(1)
    expect(frame1.recording.frameCount).toBe(1)

    const stopped1 = await noFfmpegStore.stop(recordingsDir, rec1.id)
    expect(stopped1?.status).toBe('stopped')
    expect(stopped1?.format).toBe('frames')
    expect(stopped1?.muxedWithFfmpeg).toBe(false)
    expect(noFfmpegStore.getActiveRecordingIdForPane('pane-1')).toBeUndefined()

    const detail1 = await noFfmpegStore.get(recordingsDir, rec1.id)
    expect(detail1?.frames).toEqual(['frame-000001.jpg'])

    // Case 2: ffmpeg available -> muxes into recording.webm
    const muxSpy = vi.fn(async ({ outputVideoPath }: { readonly outputVideoPath: string }) => {
      await writeFile(outputVideoPath, Buffer.from('webm-muxed-bytes'))
      return true
    })
    const ffmpegStore = new PaneRecordingStore({ ffmpegMuxer: muxSpy })
    const rec2 = await ffmpegStore.start(
      recordingsDir,
      { conversationId: 'conv-1', paneId: 'pane-2', paneType: 'browser-cdp' },
      DEFAULT_PANE_OBSERVABILITY_CONFIG.recording,
    )
    await ffmpegStore.appendFrame(recordingsDir, rec2.id, {
      dataBase64: Buffer.from('fake-webp-frame-1').toString('base64'),
      format: 'webp',
    })
    const stopped2 = await ffmpegStore.stop(recordingsDir, rec2.id)
    expect(muxSpy).toHaveBeenCalledTimes(1)
    expect(stopped2?.format).toBe('webm')
    expect(stopped2?.muxedWithFfmpeg).toBe(true)
    expect(stopped2?.videoPath).toMatch(/recording\.webm$/u)

    const listed = await ffmpegStore.list(recordingsDir, { conversationId: 'conv-1' })
    expect(listed.length).toBe(2)

    expect(await ffmpegStore.delete(recordingsDir, rec1.id)).toBe(true)
    expect(await ffmpegStore.delete(recordingsDir, '../escape')).toBe(false)
    expect((await ffmpegStore.list(recordingsDir)).length).toBe(1)
  })
})

describe('HTTP routes, browser-cdp auto-hooks, and cordisx pane-activity CLI', () => {
  it('enforces RBAC on HTTP routes and executes full config/events/recordings flow', async () => {
    const homeDir = await makeTempHome()
    const service = new PaneObservabilityService({ homeDir, recordingStoreOptions: { disableFfmpeg: true } })
    const adminPrincipal: ManagerPrincipal = {
      kind: 'owner',
      accountId: 'local-owner',
      role: 'admin',
      displayName: 'Owner',
    }
    const memberPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: 'member_0002',
      role: 'member',
      displayName: 'Member',
    }
    const guestPrincipal: ManagerPrincipal = {
      kind: 'guest',
      accountId: 'guest',
      role: 'guest',
      shareId: 'share_1234567890123456',
      displayName: 'Guest',
    }
    const adminPolicy = evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
    const memberPolicy = evaluateEffectivePermissions({ isAdmin: false, roleId: 'member' })
    const guestPolicy = evaluateEffectivePermissions({ isAdmin: false, roleId: 'guest' })

    // Guest is forbidden
    const guestCall = mockHttpCall({ method: 'GET', pathname: '/api/pane-observability/config' })
    await handleAuthenticatedPaneObservabilityRoutes({
      ...guestCall,
      principal: guestPrincipal,
      policy: guestPolicy,
      service,
    })
    expect(guestCall.readResult().status).toBe(403)

    // Non-admin member cannot mutate platform scope
    const memberPlatCall = mockHttpCall({
      method: 'PUT',
      pathname: '/api/pane-observability/config',
      body: { scope: 'platform', values: { recording: { enabled: true } } },
    })
    await handleAuthenticatedPaneObservabilityRoutes({
      ...memberPlatCall,
      principal: memberPrincipal,
      policy: memberPolicy,
      service,
    })
    expect(memberPlatCall.readResult().status).toBe(403)

    // Admin updates platform scope & locks storage.baseDir
    const adminPlatCall = mockHttpCall({
      method: 'PUT',
      pathname: '/api/pane-observability/config',
      body: { scope: 'platform', values: { recording: { enabled: true } }, lockedKeys: ['storage.baseDir'] },
    })
    await handleAuthenticatedPaneObservabilityRoutes({
      ...adminPlatCall,
      principal: adminPrincipal,
      policy: adminPolicy,
      service,
    })
    expect(adminPlatCall.readResult().status).toBe(200)

    // Frontend pane reports an event (#1537 contract)
    const postEvent = mockHttpCall({
      method: 'POST',
      pathname: '/api/pane-observability/events',
      body: {
        conversationId: 'conv-http-1',
        paneId: 'sidebar-pane-1',
        paneType: 'desktop-cua',
        action: 'click',
        summary: 'Clicked Save button',
        targetLabel: 'Save',
        bounds: { x: 10, y: 20, width: 80, height: 32 },
      },
    })
    await handleAuthenticatedPaneObservabilityRoutes({
      ...postEvent,
      principal: memberPrincipal,
      policy: memberPolicy,
      service,
    })
    expect(postEvent.readResult().status).toBe(201)

    // Query events + AI summary
    const getEvents = mockHttpCall({
      method: 'GET',
      pathname: '/api/pane-observability/events?conversationId=conv-http-1&limit=10',
    })
    await handleAuthenticatedPaneObservabilityRoutes({
      ...getEvents,
      principal: memberPrincipal,
      policy: memberPolicy,
      service,
    })
    expect(getEvents.readResult().status).toBe(200)
    expect((getEvents.readResult().json.events as unknown[]).length).toBe(1)
    expect(typeof getEvents.readResult().json.markdown).toBe('string')

    // Recording HTTP lifecycle
    const startRec = mockHttpCall({
      method: 'POST',
      pathname: '/api/pane-observability/recordings/start',
      body: { conversationId: 'conv-http-1', paneId: 'sidebar-pane-1', paneType: 'desktop-cua' },
    })
    await handleAuthenticatedPaneObservabilityRoutes({
      ...startRec,
      principal: memberPrincipal,
      policy: memberPolicy,
      service,
    })
    expect(startRec.readResult().status).toBe(201)
    const recId = (startRec.readResult().json.recording as { id: string }).id

    const frameCall = mockHttpCall({
      method: 'POST',
      pathname: `/api/pane-observability/recordings/${recId}/frame`,
      body: { dataBase64: Buffer.from('jpeg-bytes').toString('base64'), format: 'jpeg' },
    })
    await handleAuthenticatedPaneObservabilityRoutes({
      ...frameCall,
      principal: memberPrincipal,
      policy: memberPolicy,
      service,
    })
    expect(frameCall.readResult().status).toBe(200)

    const stopCall = mockHttpCall({
      method: 'POST',
      pathname: `/api/pane-observability/recordings/${recId}/stop`,
    })
    await handleAuthenticatedPaneObservabilityRoutes({
      ...stopCall,
      principal: memberPrincipal,
      policy: memberPolicy,
      service,
    })
    expect(stopCall.readResult().status).toBe(200)

    // CLI commands + auto-defaulting CORDISX_CONVERSATION_ID / CORDISX_THREAD_ID + --all
    const cliList = await executePaneActivityCommand(['list', '--json'], {
      homeDir,
      env: { CORDISX_CONVERSATION_ID: 'conv-http-1' },
    })
    const listParsed = JSON.parse(cliList.output) as { conversationId: string; events: unknown[] }
    expect(listParsed.conversationId).toBe('conv-http-1')
    expect(listParsed.events.length).toBe(1)

    const cliTail = await executePaneActivityCommand(['tail', '--limit', '5', '--json'], {
      homeDir,
      env: { CORDISX_THREAD_ID: 'conv-http-1' },
    })
    const tailParsed = JSON.parse(cliTail.output) as { events: unknown[] }
    expect(tailParsed.events.length).toBe(1)

    const cliAll = await executePaneActivityCommand(['list', '--all', '--json'], {
      homeDir,
      env: { CORDISX_CONVERSATION_ID: 'conv-nonexistent' },
    })
    const allParsed = JSON.parse(cliAll.output) as { conversationId: string | null; events: unknown[] }
    expect(allParsed.conversationId).toBeNull()
    expect(allParsed.events.length).toBe(1)

    const cliSummary = await executePaneActivityCommand(['summary', '--conversation', 'conv-http-1', '--json'], {
      homeDir,
    })
    const summaryParsed = JSON.parse(cliSummary.output) as { summary: { totalEvents: number } }
    expect(summaryParsed.summary.totalEvents).toBe(1)

    const cliRecordings = await executePaneActivityCommand(['recordings', '--conversation', 'conv-http-1', '--json'], {
      homeDir,
    })
    const recParsed = JSON.parse(cliRecordings.output) as { recordings: { id: string }[] }
    expect(recParsed.recordings.map(r => r.id)).toContain(recId)

    const cliConfig = await executePaneActivityCommand(['config', '--json'], { homeDir })
    const cfgParsed = JSON.parse(cliConfig.output) as { namespace: string; config: { recording: { enabled: boolean } } }
    expect(cfgParsed.namespace).toBe(HOST_PANE_OBSERVABILITY_NAMESPACE)
    expect(cfgParsed.config.recording.enabled).toBe(true)

    expect(HELP).toContain('cordisx pane-activity')
  })

  it('automatically captures redacted browser-cdp navigation/interaction events and auto-records frames', async () => {
    const homeDir = await makeTempHome()
    const service = new PaneObservabilityService({ homeDir, recordingStoreOptions: { disableFfmpeg: true } })
    await service.updatePlatformConfig({
      values: { recording: { enabled: true, mode: 'auto-on-interact', fps: 5 } },
    })

    let screencastCb:
      | ((
        frame: {
          data: string
          format: 'jpeg'
          sessionId: string
          targetId: string
          deviceWidth: number
          deviceHeight: number
          pageScaleFactor: number
          seq: number
          timestamp: number
        },
      ) => Promise<void> | void)
      | undefined
    const fakeClient = {
      connect: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      once: vi.fn(),
      getBrowserVersion: vi.fn(async () => ({ product: 'Chrome/130' })),
      listTargets: vi.fn(async () => [{ targetId: 't-1', type: 'page', title: 'Home', url: 'https://example.com' }]),
      attachToTarget: vi.fn(async () => 'sid-1'),
      navigate: vi.fn(async () => {}),
      send: vi.fn(async () => ({})),
      sendToTarget: vi.fn(async () => ({})),
      startScreencast: vi.fn(async (_t: string, _s: string, cb: typeof screencastCb) => {
        screencastCb = cb
        return { stop: vi.fn(async () => {}) }
      }),
    } as unknown as CdpClient

    const cdpService = new BrowserCdpSessionService({
      observabilityHooks: service.createBrowserCdpHooks(),
      cdpClientFactory: () => fakeClient,
      discoverFn: async () => [
        {
          id: 'ep-1',
          browserName: 'Chrome Test',
          wsUrl: 'ws://127.0.0.1:9222/devtools/browser/1',
          port: 9222,
          source: 'port-probe',
        },
      ],
    })
    await cdpService.discoverLocalBrowsers()

    const session = await cdpService.startSession({
      accountId: 'local-owner',
      policy: { isAdmin: true, can: () => true },
      discoveredEndpointId: 'ep-1',
      conversationId: 'conv-cdp-1',
      paneId: 'browser-pane-1',
    })
    await cdpService.navigate(session.sessionId, { action: 'goto', url: 'https://example.com/login?token=secret123' })
    await cdpService.interact(session.sessionId, { kind: 'click', x: 100, y: 200 })
    await cdpService.interact(session.sessionId, { kind: 'insertText', text: 'super-secret-password' })

    // Wait briefly for async fire-and-forget hooks to flush
    await new Promise(resolve => setTimeout(resolve, 60))

    // Screencast frame attaches to the auto-started recording
    await cdpService.startScreencast(session.sessionId, () => {})
    await screencastCb?.({
      data: Buffer.from('cdp-frame-bytes').toString('base64'),
      format: 'jpeg',
      sessionId: session.sessionId,
      targetId: 't-1',
      deviceWidth: 1280,
      deviceHeight: 800,
      pageScaleFactor: 1,
      seq: 1,
      timestamp: Date.now(),
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    await cdpService.stopSession(session.sessionId)
    await new Promise(resolve => setTimeout(resolve, 60))

    const events = await service.listEvents({ conversationId: 'conv-cdp-1' })
    expect(events.events.map(e => e.action)).toEqual([
      'pane_open',
      'navigate',
      'click',
      'insert_text',
      'session_stop',
    ])
    const insertEvent = events.events.find(e => e.action === 'insert_text')!
    expect(insertEvent.summary).not.toContain('super-secret-password')
    expect(insertEvent.summary).toContain('21 character')

    const navEvent = events.events.find(e => e.action === 'navigate')!
    expect(navEvent.url).not.toContain('secret123')

    const recordings = await service.listRecordings({ conversationId: 'conv-cdp-1' })
    expect(recordings.length).toBe(1)
    expect(recordings[0]!.frameCount).toBe(1)
    expect(recordings[0]!.status).toBe('stopped')
  })
})
