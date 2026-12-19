import { describe, expect, it, vi } from 'vitest'
import { waitForInitialDocument } from '../packages/cli/src/launcher/cdp-document-ready.js'
import { CdpInstallationTargetRetiredError } from '../packages/cli/src/launcher/cdp-installation-cleanup.js'
import {
  CdpConnectionClosedError,
  CdpHandshakeError,
  type CdpTarget,
} from '../packages/cli/src/launcher/cdp-session.js'
import {
  classifyOwnedInstallRetry,
  MAX_STARTUP_TARGET_RETIREMENTS,
  MAX_STARTUP_TRANSIENT_RETRIES,
  transientProductionInstallReason,
} from '../packages/cli/src/launcher/cdp-startup-retry.js'
import { productionGraphNetworkError } from '../packages/cli/src/launcher/production-graph-network.js'

const workspaceTarget: CdpTarget = {
  id: 'workspace-0',
  type: 'page',
  title: 'ChatGPT',
  url: 'app://-/index.html',
  webSocketDebuggerUrl: 'ws://127.0.0.1:43123/workspace-0',
}

const helperTarget: CdpTarget = {
  id: 'detached-0',
  type: 'page',
  title: 'ChatGPT',
  url: 'app://-/detached-window.html?initialRoute=%2Fdetached-window',
  webSocketDebuggerUrl: 'ws://127.0.0.1:43123/detached-0',
}

const isWorkspaceTarget = (target: CdpTarget): boolean => target.url === 'app://-/index.html'

function baseContext(overrides: Partial<Parameters<typeof classifyOwnedInstallRetry>[0]> = {}) {
  return {
    error: new CdpHandshakeError(500),
    launcherOwnedNativeTarget: true,
    attemptedReloadTarget: 'production' as const,
    attemptedTarget: workspaceTarget,
    isWorkspaceTarget,
    ownedWorkspaceInstalled: false,
    installedCount: 0,
    ownedHostExited: false,
    retiredStartupTargets: new Set<string>(),
    startupTransientRetries: 0,
    secondaryTargetRetries: new Map<string, number>(),
    startupInstallationDeadline: 10_000,
    now: 1_000,
    ...overrides,
  }
}

describe('cold-start production installation retry classification', () => {
  it('classifies transient CDP 5xx handshakes and document-canceled ERR_ABORTED only', () => {
    expect(transientProductionInstallReason(new CdpHandshakeError(500))).toBe('cdp-handshake-5xx')
    expect(transientProductionInstallReason(new CdpHandshakeError(503))).toBe('cdp-handshake-5xx')
    expect(transientProductionInstallReason(new CdpHandshakeError(403))).toBeUndefined()
    expect(transientProductionInstallReason(new CdpHandshakeError(404))).toBeUndefined()
    expect(transientProductionInstallReason(new CdpHandshakeError(undefined))).toBeUndefined()

    expect(transientProductionInstallReason(productionGraphNetworkError({
      sequence: 1,
      stage: 'entry-import',
      errorText: 'net::ERR_ABORTED',
      canceled: true,
      observedAt: 1_000,
    }))).toBe('document-lifecycle-aborted')
    expect(transientProductionInstallReason(productionGraphNetworkError({
      sequence: 1,
      stage: 'manifest-fetch',
      errorText: 'net::ERR_ABORTED',
      canceled: true,
      observedAt: 1_000,
    }))).toBe('document-lifecycle-aborted')
    expect(transientProductionInstallReason(productionGraphNetworkError({
      sequence: 1,
      stage: 'entry-import',
      errorText: 'net::ERR_BLOCKED_BY_CLIENT',
      blockedReason: 'other',
      canceled: false,
      observedAt: 1_000,
    }))).toBeUndefined()
    expect(transientProductionInstallReason(productionGraphNetworkError({
      sequence: 1,
      stage: 'manifest-fetch',
      errorText: 'HTTP 503',
      httpStatus: 503,
      canceled: false,
      observedAt: 1_000,
    }))).toBeUndefined()
    expect(transientProductionInstallReason(new AggregateError([new CdpHandshakeError(500)], 'incomplete')))
      .toBeUndefined()
  })

  it('bounds transient startup retries by attempt count, deadline, host exit, and ownership', () => {
    const first = classifyOwnedInstallRetry(baseContext())
    expect(first).toMatchObject({
      kind: 'startup-transient',
      target: workspaceTarget,
      reason: 'cdp-handshake-5xx',
      statusCode: 500,
      count: 1,
      delayMs: 250,
    })

    const nearDeadline = classifyOwnedInstallRetry(baseContext({ now: 9_920, startupInstallationDeadline: 10_000 }))
    expect(nearDeadline?.delayMs).toBe(80)

    expect(classifyOwnedInstallRetry(baseContext({ startupTransientRetries: MAX_STARTUP_TRANSIENT_RETRIES })))
      .toBeUndefined()
    expect(classifyOwnedInstallRetry(baseContext({ now: 10_000, startupInstallationDeadline: 10_000 }))).toBeUndefined()
    expect(classifyOwnedInstallRetry(baseContext({ ownedHostExited: true }))).toBeUndefined()
    expect(classifyOwnedInstallRetry(baseContext({ launcherOwnedNativeTarget: false }))).toBeUndefined()
    expect(classifyOwnedInstallRetry(baseContext({ attemptedReloadTarget: 'Vite' }))).toBeUndefined()
  })

  it('handles initial workspace retirement and secondary helper retirement without weakening bounds', () => {
    const retiredWorkspace = new CdpInstallationTargetRetiredError(
      workspaceTarget,
      new CdpConnectionClosedError('closed'),
    )
    expect(classifyOwnedInstallRetry(baseContext({ error: retiredWorkspace }))).toMatchObject({
      kind: 'startup-retired',
      target: workspaceTarget,
      count: 1,
    })
    expect(classifyOwnedInstallRetry(baseContext({
      error: retiredWorkspace,
      retiredStartupTargets: new Set(['w-0', 'w-1', 'w-2']),
    }))).toBeUndefined()
    expect(MAX_STARTUP_TARGET_RETIREMENTS).toBe(3)

    const retiredHelper = new CdpInstallationTargetRetiredError(
      helperTarget,
      new CdpConnectionClosedError('closed'),
    )
    expect(classifyOwnedInstallRetry(baseContext({
      error: retiredHelper,
      attemptedTarget: helperTarget,
      ownedWorkspaceInstalled: true,
      installedCount: 1,
    }))).toMatchObject({
      kind: 'secondary-retired',
      target: helperTarget,
    })
    expect(classifyOwnedInstallRetry(baseContext({
      error: retiredHelper,
      attemptedTarget: helperTarget,
      ownedWorkspaceInstalled: true,
      installedCount: 1,
      ownedHostExited: true,
    }))).toBeUndefined()
  })

  it('bounds transient retries on secondary helper targets per target ID', () => {
    const retries = new Map<string, number>([[helperTarget.id, MAX_STARTUP_TRANSIENT_RETRIES - 1]])
    expect(classifyOwnedInstallRetry(baseContext({
      error: new CdpHandshakeError(500),
      attemptedTarget: helperTarget,
      ownedWorkspaceInstalled: true,
      installedCount: 1,
      secondaryTargetRetries: retries,
    }))).toMatchObject({
      kind: 'secondary-transient',
      target: helperTarget,
      count: MAX_STARTUP_TRANSIENT_RETRIES,
    })

    retries.set(helperTarget.id, MAX_STARTUP_TRANSIENT_RETRIES)
    expect(classifyOwnedInstallRetry(baseContext({
      error: new CdpHandshakeError(500),
      attemptedTarget: helperTarget,
      ownedWorkspaceInstalled: true,
      installedCount: 1,
      secondaryTargetRetries: retries,
    }))).toBeUndefined()

    const secondaryWorkspace: CdpTarget = { ...workspaceTarget, id: 'workspace-secondary' }
    expect(classifyOwnedInstallRetry(baseContext({
      error: new CdpHandshakeError(500),
      attemptedTarget: secondaryWorkspace,
      ownedWorkspaceInstalled: true,
      installedCount: 1,
      secondaryTargetRetries: new Map(),
    }))).toMatchObject({
      kind: 'secondary-transient',
      target: secondaryWorkspace,
      count: 1,
    })
  })
})

describe('waitForInitialDocument transient navigation handling', () => {
  it('keeps polling through transient execution context destruction during initial document load', async () => {
    const send = vi.fn()
      .mockRejectedValueOnce(new Error('CDP -32000: Execution context was destroyed.'))
      .mockRejectedValueOnce(new Error('CDP -32000: Inspected target navigated'))
      .mockResolvedValueOnce({ result: { value: true } })

    await expect(waitForInitialDocument({ send }, 2_000)).resolves.toBeUndefined()
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('rethrows closed-connection errors immediately instead of masking target failure', async () => {
    const send = vi.fn().mockRejectedValueOnce(new CdpConnectionClosedError('CDP connection closed'))
    await expect(waitForInitialDocument({ send }, 2_000)).rejects.toThrow('CDP connection closed')
    expect(send).toHaveBeenCalledOnce()
  })
})
