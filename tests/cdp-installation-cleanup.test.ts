import { describe, expect, it, vi } from 'vitest'
import { createDocumentInstallationState } from '../packages/cli/src/launcher/cdp-installation-bootstrap.js'
import {
  CdpInstallationTargetRetiredError,
  failInstallation,
} from '../packages/cli/src/launcher/cdp-installation-cleanup.js'
import { CdpConnectionClosedError, type CdpSession, type CdpTarget } from '../packages/cli/src/launcher/cdp-session.js'
import { productionGraphNetworkError } from '../packages/cli/src/launcher/production-graph-network.js'

const TARGET: CdpTarget = {
  id: 'secondary-1',
  type: 'page',
  title: 'ChatGPT',
  url: 'app://-/detached-window.html',
  webSocketDebuggerUrl: 'ws://127.0.0.1:43123/secondary-1',
}

function fakeSession(options: {
  closed?: boolean
  targetClosed?: boolean
  send?: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
} = {}) {
  let closed = options.closed ?? false
  let targetClosed = options.targetClosed ?? false
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (options.send) return await options.send(method, params)
    if (closed) throw new CdpConnectionClosedError('CDP connection is closed')
    return { result: { value: { ok: true } } }
  })
  const close = vi.fn(() => {
    closed = true
  })
  const session = {
    send,
    close,
    isClosed: () => closed,
    isTargetClosed: () => targetClosed,
  } as unknown as CdpSession
  return {
    session,
    send,
    close,
    markClosed: () => {
      closed = true
    },
    markTargetClosed: () => {
      closed = true
      targetClosed = true
    },
  }
}

describe('failInstallation retirement race handling', () => {
  it('confirms retirement on mid-import TypeError when target already closed and throws CdpInstallationTargetRetiredError', async () => {
    const fake = fakeSession({ closed: true })
    const doc = createDocumentInstallationState()
    doc.identifier = 'script-1'
    doc.loopbackReloadStarted = true
    const error = new TypeError(
      'Failed to fetch dynamically imported module: http://127.0.0.1:47123/cordisx-host-generation/abc/host-entry.js',
    )
    const confirmRetirement = vi.fn(async () => {
      fake.markTargetClosed()
    })

    const thrown = await failInstallation({
      error,
      session: fake.session,
      target: TARGET,
      document: doc,
      disposeHost: async () => undefined,
      viteDevelopment: false,
      loopbackModules: true,
      timeoutMs: 5_000,
      confirmRetirement,
    }).catch(caught => caught)

    expect(confirmRetirement).toHaveBeenCalledOnce()
    expect(fake.send).not.toHaveBeenCalled()
    expect(fake.close).toHaveBeenCalledOnce()
    expect(thrown).toBeInstanceOf(CdpInstallationTargetRetiredError)
    expect((thrown as CdpInstallationTargetRetiredError).target).toBe(TARGET)
    expect((thrown as CdpInstallationTargetRetiredError).cause).toBe(error)
  })

  it('triggers confirmRetirement when documentOperation hits CdpConnectionClosedError mid-cleanup', async () => {
    let confirmed = false
    const fake = fakeSession({
      closed: false,
      send: async () => {
        // Simulate target socket closing right when cleanup sends its first RPC.
        fake.markClosed()
        throw new CdpConnectionClosedError('CDP connection closed')
      },
    })
    const doc = createDocumentInstallationState()
    doc.identifier = 'script-1'
    doc.loopbackReloadStarted = true
    const error = productionGraphNetworkError({
      sequence: 1,
      stage: 'entry-import',
      errorText: 'net::ERR_ABORTED',
      canceled: true,
      observedAt: 1_000,
    })
    const confirmRetirement = vi.fn(async () => {
      if (fake.session.isClosed()) {
        confirmed = true
        fake.markTargetClosed()
      }
    })

    const thrown = await failInstallation({
      error,
      session: fake.session,
      target: TARGET,
      document: doc,
      disposeHost: async () => undefined,
      viteDevelopment: false,
      loopbackModules: true,
      timeoutMs: 5_000,
      confirmRetirement,
    }).catch(caught => caught)

    expect(confirmed).toBe(true)
    // Initial check ran while open (no-op), second check ran on CdpConnectionClosedError and confirmed retirement.
    expect(confirmRetirement).toHaveBeenCalledTimes(2)
    expect(fake.send).toHaveBeenCalledOnce()
    expect(thrown).toBeInstanceOf(CdpInstallationTargetRetiredError)
    expect((thrown as CdpInstallationTargetRetiredError).cause).toBe(error)
  })

  it('retries nativeChannel.dispose after confirming retirement on CdpConnectionClosedError', async () => {
    const fake = fakeSession({ closed: false })
    const doc = createDocumentInstallationState()
    doc.identifier = 'script-1'
    let disposeCalls = 0
    const nativeChannel = {
      dispose: vi.fn(async () => {
        disposeCalls += 1
        if (disposeCalls === 1) {
          fake.markClosed()
          throw new CdpConnectionClosedError('CDP connection closed')
        }
        if (!fake.session.isTargetClosed()) throw new CdpConnectionClosedError('still unconfirmed')
      }),
    }
    const confirmRetirement = vi.fn(async () => {
      if (fake.session.isClosed()) fake.markTargetClosed()
    })
    const error = new Error('CordisX Host entry import failed: net::ERR_ABORTED')

    const thrown = await failInstallation({
      error,
      session: fake.session,
      target: TARGET,
      document: doc,
      disposeHost: async () => undefined,
      nativeChannel,
      viteDevelopment: false,
      loopbackModules: true,
      timeoutMs: 5_000,
      confirmRetirement,
    }).catch(caught => caught)

    expect(nativeChannel.dispose).toHaveBeenCalledTimes(2)
    expect(thrown).toBeInstanceOf(CdpInstallationTargetRetiredError)
  })

  it('keeps genuine plugin activation errors terminal even when target closes cleanly', async () => {
    const fake = fakeSession({ closed: true })
    const doc = createDocumentInstallationState()
    doc.identifier = 'script-1'
    const error = new Error('fixture plugin activation failed')
    const confirmRetirement = vi.fn(async () => {
      fake.markTargetClosed()
    })

    const thrown = await failInstallation({
      error,
      session: fake.session,
      target: TARGET,
      document: doc,
      disposeHost: async () => undefined,
      viteDevelopment: false,
      loopbackModules: true,
      timeoutMs: 5_000,
      confirmRetirement,
    }).catch(caught => caught)

    expect(thrown).toBe(error)
    expect(thrown).not.toBeInstanceOf(CdpInstallationTargetRetiredError)
    expect(thrown).not.toBeInstanceOf(AggregateError)
  })

  it('does not reclassify non-canceled browser policy blocks as target retirement', async () => {
    const fake = fakeSession({ closed: true })
    const doc = createDocumentInstallationState()
    doc.identifier = 'script-1'
    const error = productionGraphNetworkError({
      sequence: 1,
      stage: 'entry-import',
      errorText: 'net::ERR_BLOCKED_BY_CLIENT',
      blockedReason: 'other',
      canceled: false,
      observedAt: 1_000,
    })

    const thrown = await failInstallation({
      error,
      session: fake.session,
      target: TARGET,
      document: doc,
      disposeHost: async () => undefined,
      viteDevelopment: false,
      loopbackModules: true,
      timeoutMs: 5_000,
      confirmRetirement: async () => {
        fake.markTargetClosed()
      },
    }).catch(caught => caught)

    expect(thrown).toBe(error)
    expect(thrown).not.toBeInstanceOf(CdpInstallationTargetRetiredError)
  })

  it('still throws AggregateError when socket closes without retirement confirmation', async () => {
    const fake = fakeSession({ closed: true })
    const doc = createDocumentInstallationState()
    doc.identifier = 'script-1'
    const error = new TypeError('Failed to fetch dynamically imported module')

    const thrown = await failInstallation({
      error,
      session: fake.session,
      target: TARGET,
      document: doc,
      disposeHost: async () => undefined,
      viteDevelopment: false,
      loopbackModules: true,
      timeoutMs: 5_000,
      confirmRetirement: async () => undefined,
    }).catch(caught => caught)

    expect(thrown).toBeInstanceOf(AggregateError)
    expect(String(thrown)).toContain('cleanup was incomplete')
  })

  it('still throws AggregateError when browser permission restoration fails after confirmed retirement', async () => {
    const fake = fakeSession({ closed: true })
    const doc = createDocumentInstallationState()
    doc.identifier = 'script-1'
    const error = new TypeError('Failed to fetch dynamically imported module')

    const thrown = await failInstallation({
      error,
      session: fake.session,
      target: TARGET,
      document: doc,
      disposeHost: async () => undefined,
      viteDevelopment: false,
      loopbackModules: true,
      timeoutMs: 5_000,
      permission: { name: 'loopback-network', origin: 'app://-' },
      permissions: {
        release: async () => {
          throw new Error('permission restore denied')
        },
      } as never,
      confirmRetirement: async () => {
        fake.markTargetClosed()
      },
    }).catch(caught => caught)

    expect(thrown).toBeInstanceOf(AggregateError)
    expect(String(thrown)).toContain('cleanup was incomplete')
  })
})
