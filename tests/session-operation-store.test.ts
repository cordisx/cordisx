import { createHash } from 'node:crypto'
import { fork } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { SessionOperationLedger } from '../packages/cli/src/launcher/session-operation-ledger.js'
import { SessionOperationStore } from '../packages/cli/src/launcher/session-operation-store.js'
import { SessionNativeOperations } from '../packages/cli/src/launcher/session-native-operations.js'
import { SessionEventLog } from '../packages/cli/src/launcher/session-event-log.js'

const directory = () => mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-operation-store-'))

it('binds source, operation and target with a private keyed fingerprint', async () => {
  const root = await directory(), args = { operationId: 'op', sessionId: 'target', text: 'private-synthetic-message' }
  const first = new SessionOperationStore(root, 'desktop'), effect = vi.fn(async () => ({ status: 'accepted' }))
  try {
    expect(await first.once('send', args, 'source-a', effect)).toMatchObject({ status: 'accepted' })
    const second = new SessionOperationStore(root, 'desktop')
    expect(await second.once('send', args, 'source-a', effect)).toMatchObject({
      status: 'reconciliation-required',
      reason: 'completed-result-not-retained',
      repeated: true,
    })
    expect(await second.once('send', { ...args, sessionId: 'other' }, 'source-a', effect))
      .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
    expect(await second.once('send', args, 'source-b', effect)).toMatchObject({ status: 'accepted' })
    expect(effect).toHaveBeenCalledTimes(2)
    const folder = path.join(root, 'desktop'), names = await readdir(folder)
    const files = names.filter(name => name.endsWith('.json'))
    expect(files).toHaveLength(2)
    const contents = (await Promise.all(files.map(name => readFile(path.join(folder, name), 'utf8')))).join('\n')
    expect(contents).not.toContain(args.text)
    expect(contents).not.toContain(
      createHash('sha256').update(JSON.stringify({ kind: 'send', args, source: 'source-a' })).digest('hex'),
    )
    expect((await stat(path.join(folder, 'fingerprint.key'))).mode & 0o777).toBe(0o600)
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not repeat an unknown result or block a different operation', async () => {
  const root = await directory(), store = new SessionOperationStore(root, 'desktop')
  const uncertain = vi.fn(async () => ({ status: 'reconciliation-required', reason: 'synthetic' }))
  try {
    const args = { operationId: 'unknown', sessionId: 'target' }
    await store.once('send', args, 'source', uncertain)
    const restarted = new SessionOperationStore(root, 'desktop')
    expect(await restarted.once('send', args, 'source', uncertain)).toMatchObject({
      status: 'reconciliation-required',
      reason: 'operation-outcome-unknown',
    })
    expect(uncertain).toHaveBeenCalledOnce()
    expect(
      await restarted.once('send', { ...args, operationId: 'next' }, 'source', async () => ({ status: 'accepted' })),
    )
      .toMatchObject({ status: 'accepted' })
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([false, true])('does not report a malformed result as not dispatched with deferred=%s', async defer => {
  const root = await directory(), store = new SessionOperationStore(root, 'desktop')
  const args = { operationId: 'malformed-result', sessionId: 'target' }
  const effect = vi.fn(async () => undefined as never)
  try {
    expect(await store.once('send', args, 'source', effect, defer)).toMatchObject({
      status: 'reconciliation-required',
      reason: 'operation-outcome-unknown',
    })
    expect(await new SessionOperationStore(root, 'desktop').once('send', args, 'source', effect, defer))
      .toMatchObject({ status: 'reconciliation-required', reason: 'operation-outcome-unknown' })
    expect(effect).toHaveBeenCalledOnce()
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not treat a deferred effect without a dispatch marker as safely completed', async () => {
  const root = await directory(), store = new SessionOperationStore(root, 'desktop')
  const args = { operationId: 'missing-dispatch-marker', sessionId: 'target' }
  const effect = vi.fn(async () => ({ status: 'accepted' }))
  try {
    expect(await store.once('send', args, 'source', effect, true)).toMatchObject({
      status: 'reconciliation-required',
      reason: 'operation-outcome-unknown',
    })
    expect(await new SessionOperationStore(root, 'desktop').once('send', args, 'source', effect, true))
      .toMatchObject({ status: 'reconciliation-required', reason: 'operation-outcome-unknown', repeated: true })
    expect(effect).toHaveBeenCalledOnce()
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it('releases a deferred operation when writing its dispatch marker fails before native is called', async () => {
  const root = await directory(), args = { operationId: 'marker-failure', sessionId: 'target' }
  const store = new SessionOperationStore(root, 'desktop', {
    beforeDispatch: async () => {
      throw Error('synthetic')
    },
  })
  const native = vi.fn(async () => ({ status: 'accepted' }))
  try {
    expect(
      await store.once('send', args, 'source', async mark => {
        await mark()
        return await native()
      }, true),
    ).toMatchObject({ status: 'unavailable', dispatch: 'not-dispatched' })
    expect(native).not.toHaveBeenCalled()
    expect(
      await new SessionOperationStore(root, 'desktop').once('send', args, 'source', async mark => {
        await mark()
        return await native()
      }, true),
    ).toMatchObject({ status: 'accepted' })
    expect(native).toHaveBeenCalledOnce()
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps old operations unconfirmed when the fingerprint key is lost and accepts a new ID', async () => {
  const root = await directory(), args = { operationId: 'prior', sessionId: 'target' }
  try {
    await new SessionOperationStore(root, 'desktop').once('send', args, 'source', async () => ({ status: 'accepted' }))
    await rm(path.join(root, 'desktop', 'fingerprint.key'))
    const replacement = new SessionOperationStore(root, 'desktop'), effect = vi.fn(async () => ({ status: 'accepted' }))
    expect(await replacement.once('send', args, 'source', effect)).toMatchObject({
      status: 'reconciliation-required',
      reason: 'operation-key-changed',
    })
    expect(await replacement.once('send', { ...args, operationId: 'new' }, 'source', effect)).toMatchObject({
      status: 'accepted',
    })
    expect(effect).toHaveBeenCalledOnce()
    await replacement.prune(Date.now() + 40 * 24 * 60 * 60 * 1000)
    expect(await replacement.once('send', args, 'source', effect)).toMatchObject({
      status: 'reconciliation-required',
      reason: 'operation-key-changed',
    })
    expect(effect).toHaveBeenCalledOnce()
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it('allows over 1024 independent operations without a global capacity gate', async () => {
  const ledger = new SessionOperationLedger(), effect = vi.fn(async () => ({ status: 'accepted' }))
  for (let index = 0; index < 1100; index++) {
    expect(await ledger.once('send', { operationId: `synthetic-${index}` }, 'source', effect)).toMatchObject({
      status: 'accepted',
    })
  }
  expect(effect).toHaveBeenCalledTimes(1100)
})

it('prunes only expired definite outcomes, retaining unknown records', async () => {
  const root = await directory(), store = new SessionOperationStore(root, 'desktop')
  try {
    await store.once('create', { operationId: 'done' }, 'source', async () => ({ status: 'accepted' }))
    await store.once(
      'create',
      { operationId: 'unknown' },
      'source',
      async () => ({ status: 'reconciliation-required' }),
    )
    const folder = path.join(root, 'desktop')
    for (const name of (await readdir(folder)).filter(item => item.endsWith('.json'))) {
      const file = path.join(folder, name), entry = JSON.parse(await readFile(file, 'utf8'))
      entry.updatedAt = 1
      await writeFile(file, JSON.stringify(entry), { mode: 0o600 })
    }
    await store.prune(40 * 24 * 60 * 60 * 1000)
    const remaining = (await readdir(folder)).filter(item => item.endsWith('.json'))
    expect(remaining).toHaveLength(1)
    expect(JSON.parse(await readFile(path.join(folder, remaining[0]!), 'utf8')).phase).toBe('unknown')
    const effect = vi.fn(async () => ({ status: 'accepted' }))
    expect(
      await new SessionOperationStore(root, 'desktop').once('create', { operationId: 'unknown' }, 'source', effect),
    )
      .toMatchObject({ status: 'reconciliation-required', reason: 'operation-outcome-unknown' })
    expect(effect).not.toHaveBeenCalled()
    expect(await new SessionOperationStore(root, 'desktop').once('create', { operationId: 'done' }, 'source', effect))
      .toMatchObject({ status: 'accepted' })
    expect(effect).toHaveBeenCalledOnce()
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['prepared', 'dispatching', 'deferred-dispatching'])('recovers an actual process crash in %s', async phase => {
  const root = await directory()
  const child = fork(path.resolve('tests/fixtures/session-operation-crash.ts'), [root, phase], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fixture did not reach checkpoint')), 10_000)
      child.once('message', () => {
        clearTimeout(timer)
        resolve()
      })
      child.once('error', reject)
      child.once('exit', () => {
        clearTimeout(timer)
        reject(new Error('fixture exited early'))
      })
    })
    child.kill('SIGKILL')
    await new Promise<void>(resolve => child.once('exit', () => resolve()))
    const store = new SessionOperationStore(root, 'desktop')
    const effect = vi.fn(async () => ({ status: 'accepted' }))
    const result = await store.once(
      'create',
      { operationId: 'crash', params: { cwd: '/synthetic' } },
      'synthetic-source',
      effect,
    )
    if (phase === 'prepared') {
      expect(result).toMatchObject({ status: 'accepted' })
      expect(effect).toHaveBeenCalledOnce()
    } else {
      expect(result).toMatchObject({ status: 'reconciliation-required', reason: 'operation-outcome-unknown' })
      expect(effect).not.toHaveBeenCalled()
    }
    expect(await store.once('create', { operationId: 'independent' }, 'synthetic-source', effect))
      .toMatchObject({ status: 'accepted' })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['beforeDispatch', 'afterDispatchRecord'] as const)(
  'revokes a known pre-dispatch failure at %s and retries the same operation',
  async hook => {
    const root = await directory(), args = { operationId: 'retry', sessionId: 'synthetic' }
    try {
      const store = new SessionOperationStore(root, 'desktop', {
        [hook]: async () => {
          throw new Error('fixture')
        },
      })
      const effect = vi.fn(async () => ({ status: 'accepted' }))
      expect(await store.once('send', args, 'source', effect)).toMatchObject({
        status: 'unavailable',
        reason: 'operation-storage-unavailable',
      })
      expect(effect).not.toHaveBeenCalled()
      expect(await new SessionOperationStore(root, 'desktop').once('send', args, 'source', effect))
        .toMatchObject({ status: 'accepted' })
      expect(effect).toHaveBeenCalledOnce()
    } finally {
      await SessionOperationStore.waitForMaintenance()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('allows an explicitly undispatched native send to retry without replaying unknown effects', async () => {
  const root = await directory(), args = { operationId: 'retry-native', sessionId: 'synthetic' }
  try {
    const ledger = new SessionOperationLedger({ root, namespace: 'desktop' })
    const rejected = await ledger.once('send', args, 'source', async () => ({
      status: 'rejected',
      reason: 'synthetic-preflight',
      dispatch: 'not-dispatched',
    }))
    expect(rejected).toMatchObject({ status: 'rejected', dispatch: 'not-dispatched' })
    const effect = vi.fn(async () => ({ status: 'accepted' }))
    expect(await ledger.once('send', args, 'source', effect)).toMatchObject({ status: 'accepted' })
    expect(effect).toHaveBeenCalledOnce()
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it('revokes a native create intent when its authority check fails before dispatch', async () => {
  const root = await directory(),
    args = {
      kind: 'native',
      operationId: 'native-create',
      params: { modelProvider: 'openai', model: 'synthetic-model' },
    }
  const nativeRequest = vi.fn(async () => ({
    thread: { id: 'synthetic-thread' },
    modelProvider: 'openai',
    model: 'synthetic-model',
  }))
  const events = new SessionEventLog({
    subscribeSessionEvents: () => () => {},
    respondSessionRequest: async () => ({ status: 'unavailable' }),
  })
  const suite = new SessionNativeOperations(
    { nativeRequest },
    {} as never,
    async () => [],
    events,
    undefined,
    false,
    { root, namespace: 'desktop' },
  )
  try {
    const run = async (allowed: boolean) =>
      await suite.once(
        'create',
        args,
        'source',
        async () => await suite.nativeEffect('thread/start', args, 'source', async () => allowed),
      )
    expect(await run(false)).toMatchObject({
      status: 'rejected',
      reason: 'session-authority-changed',
      dispatch: 'not-dispatched',
    })
    expect(nativeRequest).not.toHaveBeenCalled()
    expect(await run(true)).toMatchObject({ status: 'accepted' })
    expect(nativeRequest).toHaveBeenCalledOnce()
  } finally {
    events.close()
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it('prevents duplicate effects from concurrent independent owners', async () => {
  const root = await directory(), args = { operationId: 'concurrent', sessionId: 'synthetic' }
  let release: (() => void) | undefined
  const entered = Promise.withResolvers<void>(),
    hold = new Promise<void>(resolve => {
      release = resolve
    })
  const effect = vi.fn(async () => {
    entered.resolve()
    await hold
    return { status: 'accepted' }
  })
  try {
    const first = new SessionOperationStore(root, 'desktop').once('send', args, 'source', effect)
    await entered.promise
    expect(await new SessionOperationStore(root, 'desktop').once('send', args, 'source', effect))
      .toMatchObject({ status: 'unavailable', reason: 'operation-in-progress' })
    release?.()
    expect(await first).toMatchObject({ status: 'accepted' })
    expect(effect).toHaveBeenCalledOnce()
  } finally {
    release?.()
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not block new durable operations after 1024 uncertain outcomes or a restart', async () => {
  const root = await directory(), store = new SessionOperationStore(root, 'desktop')
  try {
    let next = 0
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < 1025) {
        const index = next++
        expect(
          await store.once('create', { operationId: `unknown-${index}` }, 'source', async () => ({
            status: 'reconciliation-required',
          })),
        ).toMatchObject({ status: 'reconciliation-required' })
      }
    }))
    const restarted = new SessionOperationStore(root, 'desktop'), effect = vi.fn(async () => ({ status: 'accepted' }))
    expect(await restarted.once('create', { operationId: 'unknown-0' }, 'source', effect))
      .toMatchObject({ status: 'reconciliation-required', reason: 'operation-outcome-unknown' })
    expect(await restarted.once('create', { operationId: 'new' }, 'source', effect)).toMatchObject({
      status: 'accepted',
    })
    expect(effect).toHaveBeenCalledOnce()
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)

it.skipIf(!process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE)(
  'does not repeat a real app-server thread/start after the caller dies before recording its result',
  async () => {
    const root = await directory()
    const child = fork(path.resolve('tests/fixtures/session-operation-native-crash.ts'), [
      root,
      process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE!,
    ], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('native fixture did not start a thread')), 20_000)
        child.once('message', message => {
          clearTimeout(timer)
          if ((message as { nativeStartAccepted?: boolean }).nativeStartAccepted) resolve()
          else reject(new Error('unexpected fixture message'))
        })
        child.once('error', reject)
        child.once('exit', () => {
          clearTimeout(timer)
          reject(new Error('fixture exited early'))
        })
      })
      child.kill('SIGKILL')
      await new Promise<void>(resolve => child.once('exit', () => resolve()))
      const store = new SessionOperationStore(root, 'desktop')
      const effect = vi.fn(async () => ({ status: 'accepted' }))
      expect(
        await store.once('create', { operationId: 'native-crash', params: { cwd: root } }, 'synthetic-source', effect),
      )
        .toMatchObject({ status: 'reconciliation-required', reason: 'operation-outcome-unknown' })
      expect(effect).not.toHaveBeenCalled()
      expect(await store.once('create', { operationId: 'new' }, 'synthetic-source', effect)).toMatchObject({
        status: 'accepted',
      })
      expect(effect).toHaveBeenCalledOnce()
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await SessionOperationStore.waitForMaintenance()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)
