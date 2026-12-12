import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteTerminalProviderClient } from '../packages/cli/src/launcher/remote-terminal-provider-client.js'
import type { TerminalProviderRequest, TerminalProviderResult } from '../packages/cli/src/launcher/terminal-provider.js'
import { harness, threadAction, threadScope } from './fixtures/native-submission-controller-harness.js'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const selection = { providerId: 'provider-b', model: 'model-b' }
const provider = {
  name: 'remote',
  base_url: 'http://127.0.0.1:54321/v1',
  wire_api: 'responses',
  requires_openai_auth: false,
  auth: {
    command: '/usr/bin/node',
    args: ['/private/broker', 'opaque'],
    cwd: '/private',
    timeout_ms: 5000,
    refresh_interval_ms: 200,
  },
}

describe('remote terminal provider lease resilience', () => {
  it('does not borrow a synchronously retired thread lease for queue/steer', async () => {
    let clock = 1000
    const client = new RemoteTerminalProviderClient({ homeDir: '/not-used', profileId: 'default' }, {
      now: () => clock,
      connect: async () => async (request: TerminalProviderRequest): Promise<TerminalProviderResult> => {
        if (request.kind === 'list') {
          return {
            kind: 'list',
            providers: [{
              providerId: selection.providerId,
              title: 'Remote',
              managed: true,
              models: [{ id: selection.model, label: selection.model }],
            }],
          }
        }
        if (request.kind === 'prepare') {
          return {
            kind: 'prepared',
            leaseId: 'lease-1',
            providerId: selection.providerId,
            model: selection.model,
            provider,
            serviceFingerprint: 'c'.repeat(64),
          }
        }
        if (request.kind === 'renew') return { kind: 'renewed' }
        return { kind: 'released' }
      },
    })
    cleanups.push(() => client.close())
    await client.refresh()

    const h = harness({
      now: () => 1000,
      scope: threadScope,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => client.prepare(selected, signal),
      validateSelection: selected => client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    h.setSnapshot({ revision: 4, effective: selection })

    const prepared = await h.controller.prepareSubmission(threadScope, threadAction)
    if (prepared.kind !== 'allow-original') throw new Error('Expected prepared send')
    const request = { operationToken: prepared.operationToken, requestId: 42 }
    await h.controller.consumeMarkedRequest({ ...request, method: 'turn/start', threadId: 'thread-1' })
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(true)
    await h.controller.completeMarkedRequest({ ...request, succeeded: true })

    expect(h.controller.borrowRemoteQueueLease({ ...selection, threadId: 'thread-1' })).toBeDefined()
    clock += 60_001
    expect(h.controller.borrowRemoteQueueLease({ ...selection, threadId: 'thread-1' })).toBeUndefined()
  })

  it('survives a transient transport error during keepalive and explicit lease renewal without retiring', async () => {
    vi.useFakeTimers()
    try {
      let clock = 1000
      let renewFailures = 0
      let renewMode: 'ok' | 'econnreset' | 'retired' = 'ok'
      const calls: TerminalProviderRequest[] = []
      const client = new RemoteTerminalProviderClient({ homeDir: '/not-used', profileId: 'default' }, {
        now: () => clock,
        connect: async () => async (request: TerminalProviderRequest): Promise<TerminalProviderResult> => {
          calls.push(request)
          if (request.kind === 'list') {
            return {
              kind: 'list',
              providers: [{
                providerId: selection.providerId,
                title: 'Remote',
                managed: true,
                models: [{ id: selection.model, label: selection.model }],
              }],
            }
          }
          if (request.kind === 'prepare') {
            return {
              kind: 'prepared',
              leaseId: 'lease-1',
              providerId: selection.providerId,
              model: selection.model,
              provider,
              serviceFingerprint: 'c'.repeat(64),
            }
          }
          if (request.kind === 'renew') {
            if (renewMode === 'econnreset' && renewFailures > 0) {
              renewFailures--
              throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
            }
            if (renewMode === 'retired') throw new Error('Terminal provider lease expired')
            return { kind: 'renewed' }
          }
          return { kind: 'released' }
        },
      })
      cleanups.push(() => client.close())
      await client.refresh()
      const lease = await client.prepare(selection)
      expect(lease.current?.()).toBe(true)

      // Background 10s keepalive hits a transient ECONNRESET while 50s of TTL remain: must not dispose/release.
      renewMode = 'econnreset'
      renewFailures = 1
      clock += 10_000
      await vi.advanceTimersByTimeAsync(10_000)
      expect(lease.current?.()).toBe(true)
      expect(calls.filter(call => call.kind === 'release')).toHaveLength(0)

      // Next keepalive succeeds and extends the lease.
      clock += 10_000
      await vi.advanceTimersByTimeAsync(10_000)
      expect(lease.current?.()).toBe(true)
      expect(calls.filter(call => call.kind === 'release')).toHaveLength(0)

      // Explicit validate() retries once on transient ECONNRESET and succeeds.
      renewFailures = 1
      expect(await lease.validate()).toBe(true)
      expect(lease.current?.()).toBe(true)
      expect(calls.filter(call => call.kind === 'release')).toHaveLength(0)

      // Explicit validate() with persistent ECONNRESET fails closed without releasing before TTL expiry.
      renewFailures = 2
      expect(await lease.validate()).toBe(false)
      expect(lease.current?.()).toBe(true)
      expect(calls.filter(call => call.kind === 'release')).toHaveLength(0)

      // Definitive server rejection immediately retires and releases the lease.
      renewMode = 'retired'
      expect(await lease.validate()).toBe(false)
      expect(lease.current?.()).toBe(false)
      expect(calls.filter(call => call.kind === 'release')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
