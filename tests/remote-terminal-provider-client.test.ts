import {
  nativeRemoteProviderSource,
  nativeRemoteUnmarkedGuard,
  nativeRoutedModelList,
} from '../packages/cli/src/launcher/native-remote-provider-source.js'
import { harness as channelHarness } from './fixtures/native-submission-channel-harness.js'
import { harness as intermediaryHarness } from './fixtures/native-intermediary-harness.js'
import { nativeModelProviderRegistry } from '../packages/cli/src/renderer/model-providers.js'
import { NativeProviderSelectionClient } from '../packages/cli/src/renderer/native-provider-selection-client.js'
import { catalogFixture, catalogView } from './helpers/catalog-management-fixture.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteTerminalProviderClient } from '../packages/cli/src/launcher/remote-terminal-provider-client.js'
import { connectExistingTerminalProvider } from '../packages/cli/src/launcher/existing-terminal-provider-rpc.js'
import {
  pluginManagementRpcPaths,
  startPluginManagementRpcServer,
} from '../packages/cli/src/launcher/management-rpc.js'
import { processStartIdentity } from '../packages/cli/src/cli/supervisor-state.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import type { TerminalProviderRequest, TerminalProviderResult } from '../packages/cli/src/launcher/terminal-provider.js'
import {
  draftAction,
  draftScope,
  harness,
  pendingDraft,
  threadAction,
  threadScope,
} from './fixtures/native-submission-controller-harness.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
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
async function fixture(options: { reasoning?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-remote-'))
  let models = ['model-b'], clock = 1000, seq = 0
  let gate: Promise<void> | undefined
  let loseAck = false, denyRenew = false
  let afterPrepare: (() => Promise<void>) | undefined
  const leases = new Map<string, string | undefined>()
  const leaseModels = new Map<string, string>()
  const calls: TerminalProviderRequest[] = []
  const handler = async (request: TerminalProviderRequest): Promise<TerminalProviderResult> => {
    calls.push(request)
    if (request.kind === 'list') {
      await gate
      return {
        kind: 'list',
        providers: [{
          providerId: 'provider-b',
          title: 'Remote',
          managed: true,
          models: models.map(id => ({
            id,
            label: id,
            ...(options.reasoning
              ? { reasoningCapabilities: { efforts: ['low', 'high'], defaultEffort: 'high' } }
              : {}),
          })),
        }, { providerId: 'configured-only', title: 'Local', managed: false, models: [] }],
      }
    }
    if (request.kind === 'prepare') {
      const leaseId = `lease-${++seq}`
      leases.set(leaseId, request.waiterId)
      leaseModels.set(leaseId, request.model)
      await afterPrepare?.()
      if (loseAck) throw new Error('Lost preparation ACK')
      return {
        kind: 'prepared',
        leaseId,
        providerId: request.providerId,
        model: request.model,
        provider,
        serviceFingerprint: 'c'.repeat(64),
      }
    }
    if (request.kind === 'cancel-wait') {
      for (const [id, waiter] of leases) {
        if (waiter === request.waiterId) {
          leases.delete(id)
          leaseModels.delete(id)
        }
      }
      return { kind: 'cancelled' }
    }
    if (request.kind === 'release') {
      leases.delete(request.leaseId)
      leaseModels.delete(request.leaseId)
      return { kind: 'released' }
    }
    if (request.kind === 'renew') {
      if (denyRenew || !leases.has(request.leaseId) || !models.includes(leaseModels.get(request.leaseId) ?? '')) {
        throw new Error('Retired')
      }
      return { kind: 'renewed' }
    }
    throw new Error('Unexpected request')
  }
  const server = await startPluginManagementRpcServer({
    homeDir: root,
    appId: 'codex',
    profileId: 'default',
    configPath: path.join(root, 'config.json'),
    generation: 'original-generation',
    processStartedAt: (await processStartIdentity(process.pid))!,
    service: {} as PluginManagementService,
    terminalProvider: handler,
  })
  cleanups.push(async () => {
    await server.close()
    await rm(root, { recursive: true, force: true })
  })
  const source = { homeDir: root, profileId: 'default' }
  const client = new RemoteTerminalProviderClient(source, { now: () => clock })
  cleanups.push(() => client.close())
  await client.refresh()
  return {
    client,
    source,
    calls,
    leases,
    server,
    setGate(value: Promise<void> | undefined) {
      gate = value
    },
    setAfterPrepare(value: () => Promise<void>) {
      afterPrepare = value
    },
    expire() {
      clock += 60_001
    },
    removeModel() {
      models = []
    },
    loseAck() {
      loseAck = true
    },
    denyRenew() {
      denyRenew = true
    },
    allowRenew() {
      denyRenew = false
    },
    async changeOwner(fields: Record<string, unknown>) {
      const filename = pluginManagementRpcPaths(root, 'codex', 'default').state
      const original = JSON.parse(await readFile(filename, 'utf8'))
      await writeFile(filename, JSON.stringify({ ...original, ...fields }))
    },
  }
}

describe('remote native provider consumer over private management RPC', () => {
  it('rejects a malformed image capability instead of treating it as an unknown legacy value', async () => {
    const client = new RemoteTerminalProviderClient({ homeDir: '/not-used', profileId: 'default' }, {
      connect: async () => async () => ({
        kind: 'list',
        providers: [{
          providerId: 'provider-b',
          title: 'Remote',
          managed: true,
          models: [{ id: 'model-b', label: 'Model', supportsImageInput: 'false' }],
        }],
      } as unknown as TerminalProviderResult),
    })
    cleanups.push(() => client.close())
    await expect(client.refresh()).rejects.toThrow('Invalid remote image capability')
    expect(await client.catalog()).toEqual([])
  })

  it('exposes a queue owner only for a current explicitly pinned owner and catalog', async () => {
    const f = await fixture()
    expect(f.client.queueOwner(selection)).toBeUndefined()
    const owner = {
      pid: process.pid,
      processStartedAt: (await processStartIdentity(process.pid))!,
      generation: 'original-generation',
    }
    const pinned = new RemoteTerminalProviderClient({ ...f.source, expectedOwner: owner })
    cleanups.push(() => pinned.close())
    await pinned.refresh()
    const initial = pinned.queueOwner(selection)
    expect(initial?.id).toMatch(/^[0-9a-f]{64}$/u)
    expect(initial?.generation).toMatch(/^[0-9a-f]{64}$/u)
    await pinned.refresh()
    expect(pinned.queueOwner(selection)).toEqual(initial)
    pinned.suspend()
    expect(pinned.queueOwner(selection)).toBeUndefined()
    await pinned.reconnect(owner)
    expect(pinned.queueOwner(selection)).toEqual(initial)
    f.removeModel()
    await pinned.refresh()
    expect(pinned.queueOwner(selection)).toBeUndefined()
  })

  it('retires old leases and stale reads before binding to the verified replacement owner', async () => {
    const f = await fixture()
    const lease = await f.client.prepare(selection)
    const gate = deferred<void>()
    f.setGate(gate.promise)
    const oldRead = f.client.refresh()
    void oldRead.catch(() => undefined)
    await new Promise(resolve => setImmediate(resolve))
    f.client.suspend()
    expect(await f.client.catalog()).toEqual([])
    expect(await lease.validate()).toBe(false)
    f.setGate(undefined)
    const owner = {
      pid: process.pid,
      processStartedAt: (await processStartIdentity(process.pid))!,
      generation: 'original-generation',
    }
    await expect(f.client.reconnect({ ...owner, generation: 'wrong-generation' })).rejects.toThrow()
    await f.client.reconnect(owner)
    expect((await f.client.catalog()).map(item => item.providerId)).toEqual(['provider-b'])
    gate.resolve()
    await expect(oldRead).rejects.toThrow()
    expect((await f.client.catalog()).map(item => item.providerId)).toEqual(['provider-b'])
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(1)
    const replacementLease = await f.client.prepare(selection)
    expect(await replacementLease.validate()).toBe(true)
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(2)
  })

  it('keeps old startup unknown, filters unmanaged entries, and never prepares during deferred discovery', async () => {
    const f = await fixture()
    const pending = deferred<void>()
    f.setGate(pending.promise)
    const client = new RemoteTerminalProviderClient(f.source)
    cleanups.push(() => client.close())
    expect(client.state).toBe('pending')
    expect(await client.catalog()).toEqual([])
    expect(client.startup).toBeUndefined()
    pending.resolve()
    await client.refresh()
    expect((await client.catalog()).map(p => p.providerId)).toEqual(['provider-b'])
    expect((await client.catalog())[0]).not.toHaveProperty('defaultModelId')
    expect(f.calls.every(call => call.kind === 'list')).toBe(true)
  })

  it('waits for the owner catalog before validating an explicit launch selection', async () => {
    const f = await fixture()
    const pending = deferred<void>()
    f.setGate(pending.promise)
    const remote = new RemoteTerminalProviderClient(f.source)
    cleanups.push(() => remote.close())
    const source = nativeRemoteProviderSource({
      remote,
      localSource: () => undefined,
      localCatalog: async () => [],
      validateLocal: async () => false,
    })
    expect(await source.catalog()).toEqual([])
    const ready = vi.fn()
    const refresh = source.refreshForSelection().then(ready)
    await new Promise(resolve => setImmediate(resolve))
    expect(ready).not.toHaveBeenCalled()
    pending.resolve()
    await refresh
    expect(await source.catalog()).toMatchObject([{ providerId: 'provider-b', models: [{ id: 'model-b' }] }])
    expect(f.calls.every(call => call.kind === 'list')).toBe(true)
  })

  it('shares the exact RPC transport with terminal but owns independent leases and closes only its leases', async () => {
    const f = await fixture()
    const terminal = await connectExistingTerminalProvider(f.source)
    const terminalLease = await terminal({ kind: 'prepare', ...selection })
    expect(terminalLease.kind).toBe('prepared')
    const native = await f.client.prepare(selection)
    expect(native.provider).toEqual(provider)
    expect(await native.validate()).toBe(true)
    expect(f.leases.size).toBe(2)
    await f.client.close()
    expect(f.leases.size).toBe(1)
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(2)
  })

  for (
    const fields of [
      { pid: 99999999 },
      { processStartedAt: 'replaced' },
      { token: 'changed-token' },
      { generation: 'replacement' },
      { profileId: 'other' },
      { configPath: '/other/config.json' },
    ]
  ) {
    it(`rejects owner replacement ${Object.keys(fields)[0]} before any further RPC`, async () => {
      const f = await fixture()
      const lease = await f.client.prepare(selection)
      const count = f.calls.length
      await f.changeOwner(fields)
      expect(await lease.validate()).toBe(false)
      expect(f.calls).toHaveLength(count)
      expect(f.leases.size).toBe(1) // No cleanup sent to a replacement owner; original TTL owns recovery.
    })
  }

  it('does not publish a prepared config if the owner changes before its ACK', async () => {
    const f = await fixture()
    f.setAfterPrepare(() => f.changeOwner({ generation: 'replacement' }))
    await expect(f.client.prepare(selection)).rejects.toThrow('owner changed')
    expect(f.calls.filter(call => call.kind === 'renew' || call.kind === 'release')).toEqual([])
  })

  for (const failure of ['removeModel', 'expire', 'denyRenew'] as const) {
    it(`rejects ${failure} without an additional prepare`, async () => {
      const f = await fixture()
      const lease = await f.client.prepare(selection)
      f[failure]()
      expect(await lease.validate()).toBe(false)
      expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(1)
      expect(f.leases.size).toBe(0)
    })
  }

  it('validates a lease through the owner renewal without fetching the catalog again', async () => {
    const f = await fixture()
    const lease = await f.client.prepare(selection)
    const lists = f.calls.filter(call => call.kind === 'list').length
    const renewals = f.calls.filter(call => call.kind === 'renew').length
    expect(await lease.validate()).toBe(true)
    expect(f.calls.filter(call => call.kind === 'list')).toHaveLength(lists)
    expect(f.calls.filter(call => call.kind === 'renew')).toHaveLength(renewals + 1)
    f.removeModel()
    expect(await lease.validate()).toBe(false)
  })

  it('cancels before prepare, after prepare, and lost ACK using only its waiter/lease', async () => {
    const f = await fixture()
    const abort = new AbortController()
    abort.abort()
    await expect(f.client.prepare(selection, abort.signal)).rejects.toThrow()
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(0)
    const late = new AbortController()
    f.setAfterPrepare(async () => {
      late.abort()
    })
    await expect(f.client.prepare(selection, late.signal)).rejects.toThrow()
    expect(f.leases.size).toBe(0)
    f.setAfterPrepare(async () => {})
    f.loseAck()
    await expect(f.client.prepare(selection)).rejects.toThrow()
    expect(f.leases.size).toBe(0)
  })

  it('composes with the actual native controller and revalidates at consume/authorization without extra prepare', async () => {
    const f = await fixture()
    const h = harness({
      now: () => 1000,
      pending: pendingDraft,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    const prepared = await h.controller.prepareSubmission(draftScope, draftAction)
    expect(prepared.kind).toBe('allow-original')
    if (prepared.kind !== 'allow-original') throw new Error('Expected token')
    const input = { operationToken: prepared.operationToken, requestId: 1 }
    const consumed = await h.controller.consumeMarkedRequest({ ...input, method: 'thread/start' })
    expect(consumed).toMatchObject({ kind: 'dispatch', configOverrides: { 'model_providers.provider-b': provider } })
    f.denyRenew()
    expect(await h.controller.authorizeMarkedRequest(input)).toBe(false)
    expect(h.commitEffective).not.toHaveBeenCalled()
    expect(h.clearPending).not.toHaveBeenCalled()
    expect(h.prepare).not.toHaveBeenCalled()
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(1)
  })

  it('fences subsequent effective remote sends and preserves intent on missing model ACK', async () => {
    const f = await fixture()
    const h = harness({
      now: () => 1000,
      scope: threadScope,
      pending: { ...pendingDraft, threadId: threadScope.threadId },
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    expect((await h.controller.commitSelection(threadScope)).kind).toBe('accepted')
    expect((await h.controller.prepareSubmission(threadScope, threadAction)).kind).toBe('allow-original')
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(1)
    f.removeModel()
    expect((await h.controller.prepareSubmission(threadScope, threadAction)).kind).toBe('reject')
    expect(h.clearPending).not.toHaveBeenCalled()
  })
  it('keeps a successful effective-send lease bound for the next send and releases it at close', async () => {
    const f = await fixture()
    const h = harness({
      now: () => 1000,
      scope: threadScope,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    h.setSnapshot({ revision: 4, effective: selection })
    const prepared = await h.controller.prepareSubmission(threadScope, threadAction)
    if (prepared.kind !== 'allow-original') throw new Error('Expected prepared send')
    expect(h.switchThread).toHaveBeenCalledOnce()
    const request = { operationToken: prepared.operationToken, requestId: 42 }
    expect((await h.controller.consumeMarkedRequest({ ...request, method: 'turn/start', threadId: 'thread-1' })).kind)
      .toBe('dispatch')
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(true)
    await h.controller.completeMarkedRequest({ ...request, succeeded: true })
    expect(f.leases.size).toBe(1)
    const renewals = f.calls.filter(call => call.kind === 'renew').length
    expect((await h.controller.prepareSubmission(threadScope, threadAction)).kind).toBe('allow-original')
    expect(f.calls.filter(call => call.kind === 'renew')).toHaveLength(renewals + 1)
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(1)
    await h.controller.dispose()
    expect(f.leases.size).toBe(0)
    expect(f.calls.filter(call => call.kind === 'release')).toHaveLength(1)
  })

  it('borrows the active thread lease for a queue without owning or outliving it', async () => {
    const f = await fixture()
    const h = harness({
      now: () => 1000,
      scope: threadScope,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    h.setSnapshot({ revision: 4, effective: selection })
    const prepared = await h.controller.prepareSubmission(threadScope, threadAction)
    if (prepared.kind !== 'allow-original') throw new Error('Expected prepared send')
    const request = { operationToken: prepared.operationToken, requestId: 42 }
    expect((await h.controller.consumeMarkedRequest({ ...request, method: 'turn/start', threadId: 'thread-1' })).kind)
      .toBe('dispatch')
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(true)
    await h.controller.completeMarkedRequest({ ...request, succeeded: true })
    const borrowed = h.controller.borrowRemoteQueueLease({ ...selection, threadId: 'thread-1' })
    expect(borrowed?.serviceFingerprint).toBe('c'.repeat(64))
    expect(await borrowed?.validate()).toBe(true)
    await borrowed?.dispose()
    expect(f.leases.size).toBe(1)
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(1)
    await h.controller.releaseThread('thread-1')
    expect(await borrowed?.validate()).toBe(false)
    expect(f.leases.size).toBe(0)
  })

  it.each(['expiry', 'reconnect'] as const)('reacquires a retired remote lease after %s', async retirement => {
    const f = await fixture()
    const h = harness({
      now: () => 1000,
      scope: threadScope,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    h.setSnapshot({ revision: 4, effective: selection })

    const first = await h.controller.prepareSubmission(threadScope, threadAction)
    if (first.kind !== 'allow-original') throw new Error('Expected prepared first send')
    const request = { operationToken: first.operationToken, requestId: 42 }
    expect((await h.controller.consumeMarkedRequest({ ...request, method: 'turn/start', threadId: 'thread-1' })).kind)
      .toBe('dispatch')
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(true)
    await h.controller.completeMarkedRequest({ ...request, succeeded: true })

    if (retirement === 'expiry') f.expire()
    else {
      f.client.suspend()
      await f.client.reconnect({
        pid: process.pid,
        processStartedAt: (await processStartIdentity(process.pid))!,
        generation: 'original-generation',
      })
    }
    const next = await h.controller.prepareSubmission(threadScope, threadAction)
    expect(next.kind).toBe('allow-original')
    if (next.kind !== 'allow-original') throw new Error('Expected a fresh send authorization')
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(2)
    expect(h.switchThread).toHaveBeenCalledTimes(2)
    const nextRequest = { operationToken: next.operationToken, requestId: 43 }
    expect(
      (await h.controller.consumeMarkedRequest({ ...nextRequest, method: 'turn/start', threadId: 'thread-1' })).kind,
    )
      .toBe('dispatch')
    expect(await h.controller.authorizeMarkedRequest(nextRequest)).toBe(true)
    await h.controller.completeMarkedRequest({ ...nextRequest, succeeded: true })
    expect(f.leases.size).toBe(1)
  })

  it('rejects a failed lease replacement and permits a later retry', async () => {
    const f = await fixture()
    const h = harness({
      now: () => 1000,
      scope: threadScope,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    h.setSnapshot({ revision: 4, effective: selection })
    const first = await h.controller.prepareSubmission(threadScope, threadAction)
    if (first.kind !== 'allow-original') throw new Error('Expected prepared first send')
    const request = { operationToken: first.operationToken, requestId: 42 }
    await h.controller.consumeMarkedRequest({ ...request, method: 'turn/start', threadId: 'thread-1' })
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(true)
    await h.controller.completeMarkedRequest({ ...request, succeeded: true })

    f.expire()
    f.denyRenew()
    expect((await h.controller.prepareSubmission(threadScope, threadAction)).kind).toBe('reject')
    expect(h.switchThread).toHaveBeenCalledOnce()
    expect(f.leases.size).toBe(0)

    f.allowRenew()
    expect((await h.controller.prepareSubmission(threadScope, threadAction)).kind).toBe('allow-original')
    expect(h.switchThread).toHaveBeenCalledTimes(2)
  })

  it('does not resume with a replacement lease after the selected model changes', async () => {
    const f = await fixture()
    const h = harness({
      now: () => 1000,
      scope: threadScope,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    h.setSnapshot({ revision: 4, effective: selection })
    const first = await h.controller.prepareSubmission(threadScope, threadAction)
    if (first.kind !== 'allow-original') throw new Error('Expected prepared first send')
    const request = { operationToken: first.operationToken, requestId: 42 }
    await h.controller.consumeMarkedRequest({ ...request, method: 'turn/start', threadId: 'thread-1' })
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(true)
    await h.controller.completeMarkedRequest({ ...request, succeeded: true })

    f.expire()
    f.setAfterPrepare(async () => {
      h.setSnapshot({ revision: 5, effective: { providerId: 'provider-b', model: 'other-model' } })
    })
    expect((await h.controller.prepareSubmission(threadScope, threadAction)).kind).toBe('reject')
    expect(h.switchThread).toHaveBeenCalledOnce()
    expect(f.leases.size).toBe(0)
  })

  it.each([false, true])(
    'keeps a local managed owner on a colliding remote ID even when its catalog is empty=%s',
    async empty => {
      const f = await fixture()
      const validateLocal = vi.fn(async () => true)
      const source = nativeRemoteProviderSource({
        remote: f.client,
        localSource: () => 'managed',
        localCatalog: async () => [{
          ...selection,
          pluginId: 'local',
          models: empty ? [] : [{ id: 'local-model', label: 'Local', aliases: [] }],
        }],
        validateLocal,
      })
      expect((await source.catalog())[0]?.models.map(model => model.id)).toEqual(empty ? [] : ['local-model'])
      expect(source.source('provider-b')).toBe('managed')
      expect(await source.validate({ providerId: 'provider-b', model: 'local-model' })).toBe(true)
      expect(validateLocal).toHaveBeenCalledOnce()
      expect(f.calls.every(call => call.kind === 'list')).toBe(true)
    },
  )

  it.each([false, true])(
    'uses the explicit remote owner instead of a shared native table with empty=%s models',
    async empty => {
      const f = await fixture()
      const validateLocal = vi.fn(async () => true)
      const source = nativeRemoteProviderSource({
        remote: f.client,
        localSource: () => 'config',
        localCatalog: async () => [{
          providerId: selection.providerId,
          pluginId: 'cordisx.codex-config',
          models: empty ? [] : [{ id: 'stale-model', label: 'Stale', aliases: [] }],
        }, {
          providerId: 'configured-only',
          pluginId: 'cordisx.codex-config',
          models: [{ id: 'local-model', label: 'Local', aliases: [] }],
        }],
        validateLocal,
      })
      const catalog = await source.catalog()
      expect(catalog.find(provider => provider.providerId === selection.providerId)?.models.map(model => model.id))
        .toEqual(['model-b'])
      expect(catalog.filter(provider => provider.providerId === selection.providerId)).toHaveLength(1)
      expect(source.source(selection.providerId)).toBe('remote')
      expect(await source.validate(selection)).toBe(true)
      expect(await source.validate({ ...selection, model: 'stale-model' })).toBe(false)
      expect(validateLocal).not.toHaveBeenCalled()
      const guard = nativeRemoteUnmarkedGuard({
        localSource: id => source.source(id) === 'remote' ? undefined : 'config',
        readThreadProvider: async () => selection.providerId,
      })
      expect(await guard({ threadId: 'thread-1' })).toBe(false)
      expect(await source.validate({ providerId: 'configured-only', model: 'local-model' })).toBe(true)
      expect(validateLocal).toHaveBeenCalledOnce()

      // A known remote service becoming unavailable must not borrow the old
      // native route as an automatic fallback, even if it still lists models.
      f.removeModel()
      await f.client.refresh()
      expect((await source.catalog()).find(provider => provider.providerId === selection.providerId)?.models)
        .toEqual([])
      expect(await source.validate(selection)).toBe(false)
      await f.client.close()
      expect((await source.catalog()).some(provider => provider.providerId === selection.providerId)).toBe(false)
      expect(source.source(selection.providerId)).toBe('remote')
      expect(await source.validate(selection)).toBe(false)
      expect(validateLocal).toHaveBeenCalledOnce()
      expect(f.calls.every(call => call.kind === 'list')).toBe(true)
    },
  )

  it('keeps the remote catalog selectable through the production registry with local management attached', async () => {
    const f = await fixture()
    const source = nativeRemoteProviderSource({
      remote: f.client,
      localSource: () => 'config',
      localCatalog: async () => [{
        providerId: selection.providerId,
        pluginId: 'cordisx.codex-config',
        models: [{ id: 'stale-model', label: 'Stale', aliases: [] }],
      }, {
        providerId: 'configured-only',
        pluginId: 'cordisx.codex-config',
        models: [{ id: 'local-model', label: 'Local', aliases: [] }],
      }],
      validateLocal: async () => true,
    })
    const management = catalogFixture([catalogView({
      providerId: selection.providerId,
      bindingRef: `codex-config:${selection.providerId}`,
      sourceKind: 'native',
      rows: [],
    })])
    const channel = {
      catalogRead: source.catalog,
      catalogSnapshotRead: async () => ({ epoch: 'test-remote', sequence: 1, providers: await source.catalog() }),
      catalogSubscribe: f.client.subscribe,
      ...management.channel,
    }
    const page = globalThis as typeof globalThis & { __cordisxNativeProviderCommandChannel?: typeof channel }
    const previous = page.__cordisxNativeProviderCommandChannel
    page.__cordisxNativeProviderCommandChannel = channel
    const registry = nativeModelProviderRegistry()
    try {
      await registry.management!.refresh()
      await registry.refresh()
      expect(registry.snapshot().providers.find(provider => provider.providerId === selection.providerId)?.models)
        .toEqual([{ id: 'model-b', label: 'model-b', aliases: [] }])
      // An unrelated local source still requires its own management view.
      expect(registry.snapshot().providers.find(provider => provider.providerId === 'configured-only')?.models)
        .toEqual([])
      expect(await source.validate(selection)).toBe(true)
      f.removeModel()
      await f.client.refresh()
      await vi.waitFor(() => {
        expect(registry.snapshot().providers.find(provider => provider.providerId === selection.providerId)?.models)
          .toEqual([])
      })
      await f.client.close()
      await registry.refresh()
      expect(registry.snapshot().providers.some(provider => provider.providerId === selection.providerId)).toBe(false)
      expect(f.calls.every(call => call.kind === 'list')).toBe(true)
    } finally {
      registry.dispose()
      management.client.dispose()
      if (previous === undefined) delete page.__cordisxNativeProviderCommandChannel
      else page.__cordisxNativeProviderCommandChannel = previous
    }
  })

  it('installs the real private selection channel while the first remote list is unresolved, then sends only an exact choice', async () => {
    const f = await fixture()
    const gate = deferred<void>()
    f.setGate(gate.promise)
    const remote = new RemoteTerminalProviderClient(f.source)
    cleanups.push(() => remote.close())
    let rows: Awaited<ReturnType<typeof remote.catalog>> = []
    const h = await channelHarness({
      realController: true,
      catalog: () => rows.map(row => ({ ...row, label: row.title ?? row.providerId })),
      catalogSubscribe: listener =>
        remote.subscribe(() => {
          void remote.catalog().then(value => {
            rows = value
            listener()
          })
        }),
      controllerOptions: {
        providerSource: id => remote.owns(id) ? 'remote' : undefined,
        prepareRemoteProvider: (selected, signal) => remote.prepare(selected, signal),
        validateSelection: selected => remote.validateSelection(selected),
      },
    })
    cleanups.push(async () => {
      await h.installed.dispose()
      await h.actual.dispose()
    })
    expect(await h.channel.catalogRead()).toEqual([])
    expect(remote.startup).toBeUndefined()
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(0)
    gate.resolve()
    await remote.refresh()
    rows = await remote.catalog()
    expect((await h.channel.catalogRead())[0].providerId).toBe('provider-b')
    await h.channel.selectionRead({ scope: h.draft, effective: { providerId: 'openai', model: 'native' } })
    await expect(h.channel.selectionSelect({ scope: h.draft, providerId: 'provider-b', model: 'absent' })).rejects
      .toThrow()
    await h.channel.selectionSelect({ scope: h.draft, ...selection })
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(0)
    const prepared = await h.actual.prepareSubmission(h.draft, draftAction)
    expect(prepared.kind).toBe('allow-original')
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(1)
    expect(h.prepare).not.toHaveBeenCalled()
  })

  it('recovers an existing remote model list and forwards one precisely authorized follow-up', async () => {
    const f = await fixture({ reasoning: true })
    const rows = await f.client.catalog()
    const channel = await channelHarness({
      realController: true,
      catalog: () => rows.map(row => ({ ...row, label: row.title ?? row.providerId })),
      controllerOptions: {
        providerSource: () => 'remote',
        prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
        validateSelection: selected => f.client.validateSelection(selected),
      },
    })
    cleanups.push(async () => {
      await channel.installed.dispose()
      await channel.actual.dispose()
    })
    const scope = { ...channel.draft, threadId: 'thread-1' }
    channel.setLive(scope)
    await channel.channel.selectionRead({ scope, effective: selection })
    const renderer = new NativeProviderSelectionClient(
      channel.channel,
      () => ({ scope, idle: true, effective: selection }),
      vi.fn(),
      async () => {},
      () => 'synthetic-send',
    )
    await renderer.refresh()
    cleanups.push(async () => renderer.dispose())
    const intermediary = await intermediaryHarness(channel.actual, 'native-model-list-app-server.mjs')
    cleanups.push(() => intermediary.close())
    const source = nativeRemoteProviderSource({
      remote: f.client,
      localSource: () => undefined,
      localCatalog: async () => [],
      validateLocal: async () => false,
    })
    intermediary.server.bindManagedModelList(nativeRoutedModelList({
      source: source.source,
      catalog: source.catalog,
      remote: f.client,
    }))
    intermediary.server.bindUnmarkedProviderGuard(nativeRemoteUnmarkedGuard({
      localSource: () => undefined,
      readThreadProvider: async () => selection.providerId,
    }))
    intermediary.send({ id: 'unmarked', method: 'turn/start', params: { threadId: scope.threadId } })
    expect(JSON.parse(await intermediary.read()).error).toMatchObject({
      code: -32000,
      data: { code: 'CX-SEND-EXACT-AUTH' },
    })
    intermediary.send({ id: 'models', method: 'model/list', params: { modelProvider: selection.providerId } })
    expect(JSON.parse(await intermediary.read())).toMatchObject({
      id: 'models',
      result: { data: [expect.objectContaining({ id: selection.model, defaultReasoningEffort: 'high' })] },
    })
    intermediary.send({
      id: 'bind-remote-thread',
      method: 'thread/resume',
      params: { threadId: scope.threadId, modelProvider: selection.providerId, model: selection.model },
    })
    expect(JSON.parse(await intermediary.read())).toMatchObject({
      id: 'bind-remote-thread',
      result: { thread: { id: scope.threadId, modelProvider: selection.providerId, model: selection.model } },
    })
    const admitted = await renderer.submitHook({
      target: 'local',
      thread: scope.threadId,
      response: false,
      followUp: 'local',
      followUpThread: scope.threadId,
      defaultAction: 'steer',
      explicitAction: undefined,
      edit: undefined,
      promptOverride: false,
    })
    expect(admitted).toMatchObject({ allow: true, operationToken: expect.any(String) })
    if (!admitted.allow || !admitted.operationToken) throw new Error('Expected exact Send authorization')
    const params = {
      threadId: scope.threadId,
      input: [{ type: 'text', text: 'synthetic follow-up' }],
      config: { 'cordisx.operation_token': admitted.operationToken },
    }
    intermediary.send({ id: 'authorized', method: 'turn/start', params })
    expect(JSON.parse(await intermediary.read())).toMatchObject({
      id: 'authorized',
      result: { received: { threadId: scope.threadId, input: params.input } },
    })
    intermediary.send({ id: 'reused', method: 'turn/start', params })
    expect(JSON.parse(await intermediary.read()).error).toBeDefined()
  })

  it('uses the actual intermediary consume/authorize path and refuses an unmarked remote send', async () => {
    const f = await fixture()
    const h = harness({
      now: () => 1000,
      pending: pendingDraft,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    const intermediary = await intermediaryHarness(h.controller)
    cleanups.push(() => intermediary.close())
    intermediary.server.bindUnmarkedProviderGuard(
      nativeRemoteUnmarkedGuard({ localSource: () => undefined, readThreadProvider: async () => 'provider-b' }),
    )
    intermediary.send({ id: 'unmarked', method: 'turn/start', params: { threadId: 'thread-1', input: [] } })
    expect(JSON.parse(await intermediary.read()).error).toMatchObject({
      code: -32000,
      data: { code: 'CX-SEND-EXACT-AUTH' },
    })
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(0)
    const prepared = await h.controller.prepareSubmission(draftScope, draftAction)
    if (prepared.kind !== 'allow-original') throw new Error('Expected token')
    f.denyRenew()
    intermediary.send({
      id: 'marked',
      method: 'thread/start',
      params: { config: { 'cordisx.operation_token': prepared.operationToken } },
    })
    expect(JSON.parse(await intermediary.read()).error).toBeDefined()
    expect(h.commitEffective).not.toHaveBeenCalled()
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(1)
  })

  it('cancels an in-flight preparation on preview close without creating an effective model acknowledgement', async () => {
    const f = await fixture()
    const gate = deferred<void>(), entered = deferred<void>()
    f.setAfterPrepare(async () => {
      entered.resolve()
      await gate.promise
    })
    const h = harness({
      now: () => 1000,
      pending: pendingDraft,
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    const preparing = h.controller.prepareSubmission(draftScope, draftAction)
    await entered.promise
    await h.controller.dispose()
    gate.resolve()
    expect((await preparing).kind).toBe('reject')
    expect(f.leases.size).toBe(0)
    expect(h.commitEffective).not.toHaveBeenCalled()
  })
  it('uses the production guard before remote discovery resolves, preserving confirmed native/config requests', async () => {
    const f = await fixture()
    const gate = deferred<void>()
    f.setGate(gate.promise)
    const remote = new RemoteTerminalProviderClient(f.source)
    cleanups.push(() => remote.close())
    const intermediary = await intermediaryHarness()
    cleanups.push(() => intermediary.close())
    let localReady = false
    const guard = nativeRemoteUnmarkedGuard({
      localSource: id => localReady && id === 'configured' ? 'config' : undefined,
      readThreadProvider: async () => 'provider-b',
    })
    intermediary.server.bindUnmarkedProviderGuard(guard)
    intermediary.send({
      id: 'pending-remote',
      method: 'thread/start',
      params: { modelProvider: 'provider-b', model: 'model-b' },
    })
    expect(JSON.parse(await intermediary.read()).error).toBeDefined()
    intermediary.send({ id: 'native', method: 'thread/start', params: { modelProvider: 'openai' } })
    expect(JSON.parse(await intermediary.read()).result.received.modelProvider).toBe('openai')
    localReady = true
    intermediary.send({ id: 'configured', method: 'thread/start', params: { modelProvider: 'configured' } })
    expect(JSON.parse(await intermediary.read()).result.received.modelProvider).toBe('configured')
    gate.resolve()
    await remote.refresh()
    await f.changeOwner({ generation: 'retired' })
    intermediary.send({ id: 'retired', method: 'turn/start', params: { threadId: 'thread-1' } })
    expect(JSON.parse(await intermediary.read()).error).toBeDefined()
    expect(f.calls.filter(call => call.kind === 'prepare')).toHaveLength(0)
  })
  it('does not report a successful resume ACK when the original lease retired', async () => {
    const f = await fixture()
    const h = harness({
      providerSource: () => 'remote',
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
    })
    cleanups.push(() => h.controller.dispose())
    const prepared = await h.controller.prepareThreadResume({ threadId: 'thread-1', ...selection })
    if (prepared.kind !== 'resume') throw new Error('Expected prepared resume')
    f.denyRenew()
    expect(
      await h.controller.completeThreadResume({
        threadId: 'thread-1',
        resumeToken: prepared.resumeToken,
        succeeded: true,
      }),
    ).toBe(false)
    expect(f.leases.size).toBe(0)
  })

  it('recovers a remote managed provider resume via fallback model when persisted model is retired or missing', async () => {
    const f = await fixture()
    const h = harness({
      providerSource: id => f.client.owns(id) ? 'remote' : undefined,
      prepareRemoteProvider: (selected, signal) => f.client.prepare(selected, signal),
      validateSelection: selected => f.client.validateSelection(selected),
      resolveResumeFallbackModel: id => f.client.resolveFallbackModel(id),
    })
    cleanups.push(() => h.controller.dispose())
    await f.client.refresh()

    for (const persistedModel of ['gpt-6.3-astra', 'gpt-5.6-sol', undefined]) {
      const prepared = await h.controller.prepareThreadResume({
        threadId: 'thread-remote-retired',
        providerId: 'provider-b',
        ...(persistedModel === undefined ? {} : { model: persistedModel }),
      })
      expect(prepared.kind).toBe('resume')
      if (prepared.kind !== 'resume') throw new Error('Expected remote fallback resume')
      expect(prepared.model).toBe('model-b')
      expect(prepared.configOverrides).toMatchObject({
        model_provider: 'provider-b',
        model: 'model-b',
        'model_providers.provider-b': expect.objectContaining({ wire_api: 'responses' }),
      })
      await expect(h.controller.completeThreadResume({
        threadId: 'thread-remote-retired',
        resumeToken: prepared.resumeToken,
        succeeded: true,
      })).resolves.toBe(true)
    }

    // Truly unconfigured remote provider still rejects.
    await expect(h.controller.prepareThreadResume({
      threadId: 'thread-unconfigured',
      providerId: 'unconfigured-remote',
      model: 'gpt-6.3-astra',
    })).resolves.toEqual({ kind: 'reject', reason: 'unknown-provider' })

    // Suspended/offline remote owner no longer admits fallback resumes.
    f.client.suspend()
    await expect(h.controller.prepareThreadResume({
      threadId: 'thread-remote-offline',
      providerId: 'provider-b',
      model: 'gpt-6.3-astra',
    })).resolves.toEqual({ kind: 'reject', reason: 'unknown-provider' })
  })
})
