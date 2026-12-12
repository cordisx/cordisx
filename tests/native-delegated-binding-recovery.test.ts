import { afterEach, describe, expect, it } from 'vitest'
import { bindDelegatedProviderStamp } from '../packages/cli/src/launcher/native-delegated-binding.js'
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

describe('native delegated binding recovery', () => {
  it('auto-recovers a retired thread lease via remote.prepare and rebindRemoteLease across all 3 MCP scopes', async () => {
    let clock = 1000
    let prepareCount = 0
    let serviceFingerprint = 'a'.repeat(64)
    let providerHealthy = true
    const expectedOwner = { pid: 4242, processStartedAt: '2026-12-12T10:00:00Z', generation: 'gen-1' }

    const remote = new RemoteTerminalProviderClient(
      { homeDir: '/not-used', profileId: 'default', expectedOwner },
      {
        now: () => clock,
        connect: async () => async (request: TerminalProviderRequest): Promise<TerminalProviderResult> => {
          if (request.kind === 'list') {
            return {
              kind: 'list',
              providers: providerHealthy
                ? [{
                  providerId: selection.providerId,
                  title: 'Remote',
                  managed: true,
                  models: [{ id: selection.model, label: selection.model }],
                }]
                : [],
            }
          }
          if (request.kind === 'prepare') {
            if (!providerHealthy) throw new Error('provider unavailable')
            prepareCount++
            return {
              kind: 'prepared',
              leaseId: `lease-${prepareCount}`,
              providerId: selection.providerId,
              model: selection.model,
              provider,
              serviceFingerprint,
            }
          }
          if (request.kind === 'renew') return { kind: 'renewed' }
          return { kind: 'released' }
        },
      },
    )
    cleanups.push(() => remote.close())
    await remote.refresh()

    const h = harness({
      now: () => clock,
      scope: threadScope,
      providerSource: id => id === selection.providerId ? 'remote' : undefined,
      prepareRemoteProvider: (selected, signal) => remote.prepare(selected, signal),
      validateSelection: selected => remote.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    h.setSnapshot({ revision: 4, effective: selection })

    // Bind thread-1 initially via a normal Desktop composer send.
    const prepared = await h.controller.prepareSubmission(threadScope, threadAction)
    if (prepared.kind !== 'allow-original') throw new Error('Expected prepared send')
    const req = { operationToken: prepared.operationToken, requestId: 42 }
    await h.controller.consumeMarkedRequest({ ...req, method: 'turn/start', threadId: 'thread-1' })
    expect(await h.controller.authorizeMarkedRequest(req)).toBe(true)
    await h.controller.completeMarkedRequest({ ...req, succeeded: true })
    expect(prepareCount).toBe(1)

    let delegatedScope!: (value: {
      threadId: string
      providerId: string
      model?: string
      source: string
      turn: string
    }) => Promise<string | undefined>
    let directStartScope!: (value: {
      threadId: string
      providerId: string
      model?: string
      source?: string
      turn: string
    }) => Promise<string | undefined>
    let directSteerScope!: (value: {
      threadId: string
      providerId: string
      model?: string
      turn: string
    }) => Promise<string | undefined>

    let ownerAllowed = true
    bindDelegatedProviderStamp({
      attachedCodexMessages: async (_scope, matches) => ownerAllowed && (!matches || matches(expectedOwner)),
      source: id => id === selection.providerId ? 'remote' : undefined,
      cdp: { queueReplayAllowed: () => true },
      remote,
      controller: h.controller,
      control: {
        bindDelegatedScope: fn => {
          delegatedScope = fn
        },
        bindDirectStartScope: fn => {
          directStartScope = fn
        },
        bindDirectSteerScope: fn => {
          directSteerScope = fn
        },
      },
    })

    const initialStamp = await delegatedScope({
      threadId: 'thread-1',
      providerId: selection.providerId,
      model: selection.model,
      source: 'caller-thread',
      turn: 'turn-1',
    })
    expect(initialStamp).toMatch(/^[a-f0-9]{64}$/u)

    // Expire the initial bound lease (simulating transient keepalive failure / TTL expiry).
    clock += 60_001
    expect(h.controller.borrowRemoteQueueLease({ ...selection, threadId: 'thread-1' })).toBeUndefined()

    // Concurrent MCP calls recover once (coalesced), rebind thread-1, and yield identical stamps.
    const [delegatedAfter, directStartAfter, directSteerAfter] = await Promise.all([
      delegatedScope({
        threadId: 'thread-1',
        providerId: selection.providerId,
        model: selection.model,
        source: 'caller-thread',
        turn: 'turn-2',
      }),
      directStartScope({
        threadId: 'thread-1',
        providerId: selection.providerId,
        model: selection.model,
        source: 'caller-thread',
        turn: 'turn-2',
      }),
      directSteerScope({
        threadId: 'thread-1',
        providerId: selection.providerId,
        model: selection.model,
        turn: 'turn-2',
      }),
    ])
    expect(prepareCount).toBe(2)
    expect(delegatedAfter).toMatch(/^[a-f0-9]{64}$/u)
    expect(delegatedAfter).not.toBe(initialStamp)
    expect(directStartAfter).toBe(delegatedAfter)
    expect(directSteerAfter).toBe(delegatedAfter)

    // Subsequent re-validation/atDispatch checks borrow the rebound lease with zero extra prepare calls.
    const followUp = await directStartScope({
      threadId: 'thread-1',
      providerId: selection.providerId,
      model: selection.model,
      source: 'caller-thread',
      turn: 'turn-2',
    })
    expect(followUp).toBe(delegatedAfter)
    expect(prepareCount).toBe(2)

    // Managed service restart changes fingerprint; mid-operation check produces a different stamp (fails exact match)
    // and next fresh operation succeeds with the new fingerprint.
    serviceFingerprint = 'b'.repeat(64)
    clock += 60_001
    const afterRestart = await delegatedScope({
      threadId: 'thread-1',
      providerId: selection.providerId,
      model: selection.model,
      source: 'caller-thread',
      turn: 'turn-3',
    })
    expect(afterRestart).toMatch(/^[a-f0-9]{64}$/u)
    expect(afterRestart).not.toBe(delegatedAfter)
    expect(prepareCount).toBe(3)

    // Still fails closed when provider becomes unavailable / revoked.
    providerHealthy = false
    await remote.refresh()
    clock += 60_001
    expect(
      await delegatedScope({
        threadId: 'thread-1',
        providerId: selection.providerId,
        model: selection.model,
        source: 'caller-thread',
        turn: 'turn-4',
      }),
    ).toBeUndefined()
    expect(prepareCount).toBe(3)

    // Still fails closed when owner check fails even after provider recovers.
    providerHealthy = true
    await remote.refresh()
    ownerAllowed = false
    expect(
      await delegatedScope({
        threadId: 'thread-1',
        providerId: selection.providerId,
        model: selection.model,
        source: 'caller-thread',
        turn: 'turn-5',
      }),
    ).toBeUndefined()
    expect(prepareCount).toBe(3)
  })

  it('disposes freshly prepared lease and fails closed if remote owner changes mid-prepare', async () => {
    let owner = { id: 'owner-1', generation: 'gen-1' }
    let disposedCount = 0
    let rebindCalls = 0
    let delegatedScope!: (value: {
      threadId: string
      providerId: string
      model?: string
      source: string
      turn: string
    }) => Promise<string | undefined>

    bindDelegatedProviderStamp({
      attachedCodexMessages: async () => true,
      source: () => 'remote',
      cdp: { queueReplayAllowed: () => true },
      remote: {
        queueOwner: () => owner,
        matchesOwner: () => true,
        prepare: async () => {
          owner = { id: 'owner-1', generation: 'gen-changed' }
          return {
            provider: {},
            serviceGeneration: 'svc-2',
            serviceFingerprint: 'd'.repeat(64),
            validate: async () => true,
            dispose: async () => {
              disposedCount++
            },
          }
        },
      },
      controller: {
        boundRemoteIdentity: () => ({ model: 'model-b', generation: 'bound-1' }),
        borrowRemoteQueueLease: () => undefined,
        rebindRemoteLease: async () => {
          rebindCalls++
          return { model: 'model-b', generation: 'bound-2' }
        },
      },
      control: {
        bindDelegatedScope: fn => {
          delegatedScope = fn
        },
      },
    })

    const result = await delegatedScope({
      threadId: 'thread-1',
      providerId: 'provider-b',
      model: 'model-b',
      source: 'caller',
      turn: 'turn-1',
    })
    expect(result).toBeUndefined()
    expect(disposedCount).toBe(1)
    expect(rebindCalls).toBe(0)
  })
})
