import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { ThreadObservationFence } from '../packages/cli/src/launcher/thread-observation-fence.js'

const createdRoots: string[] = []
afterEach(async () => {
  if (process.env.CORDISX_TEST_TEMP_ROOT) {
    createdRoots.length = 0
    return
  }
  while (createdRoots.length > 0) {
    const dir = createdRoots.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function fixture() {
  const parent = process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir()
  const root = await mkdtemp(path.join(parent, 'execution-equivalence-'))
  createdRoots.push(root)
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  return preferences
}

const native = { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' }
const params = { threadId: 'synthetic', ...native, input: [{ type: 'text', text: 'fixture' }] }

it('retains a queued capture across an identical, fully settled authoritative observation', async () => {
  const preferences = await fixture()
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.observe('synthetic', native)
    const prepared = await preferences.prepare('turn/start', params)
    await preferences.observe('synthetic', native)
    expect(await preferences.pinQueueDispatch(prepared.captureId!)).toBe(true)
    expect(prepared.params).toMatchObject(params)
    await preferences.complete(prepared.captureId!, true, { turn: { id: 'synthetic-turn' } })
    expect(await preferences.pinQueueDispatch(prepared.captureId!)).toBe(false)
  } finally {
    await preferences.close()
  }
})

it('keeps an observation unresolved on timeout and lets it settle later', async () => {
  const fence = new ThreadObservationFence()
  const complete = fence.begin('synthetic')
  expect(await fence.wait('synthetic', 10)).toBe(false)
  expect(fence.hasPending('synthetic')).toBe(true)
  complete()
  expect(await fence.wait('synthetic', 10)).toBe(true)
})

it('waits for a matching in-flight observation before pinning and never waits under the thread lock', async () => {
  const preferences = await fixture()
  let release!: () => void
  let started!: () => void
  const blocked = new Promise<void>(resolve => release = resolve)
  const entered = new Promise<void>(resolve => started = resolve)
  let pause = false
  preferences.bindConfiguration(async (_method, value) => value, async () => {
    if (pause) {
      started()
      await blocked
    }
  })
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.observe('synthetic', native)
    const prepared = await preferences.prepare('turn/start', params)
    pause = true
    const observation = preferences.observe('synthetic', native)
    await entered
    let finished = false
    const pinned = preferences.pinQueueDispatch(prepared.captureId!).then(result => {
      finished = true
      return result
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(finished).toBe(false)
    release()
    await observation
    expect(await pinned).toBe(true)
    await preferences.unpinQueueDispatch(prepared.captureId!)
    await preferences.abandon(prepared.captureId!)
  } finally {
    release()
    await preferences.close()
  }
})

it.each([
  { label: 'unchanged', observation: native, expected: true },
  { label: 'changed', observation: { approvalPolicy: 'on-request' }, expected: false },
])('reconciles an $label observation arriving while the dispatch intent is written', async scenario => {
  const preferences = await fixture()
  let release!: () => void
  let started!: () => void
  const blocked = new Promise<void>(resolve => release = resolve)
  const entered = new Promise<void>(resolve => started = resolve)
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.observe('synthetic', native)
    const prepared = await preferences.prepare('turn/start', params)
    const journal = (preferences as unknown as {
      dispatchJournal: { register: (id: string, thread: string) => Promise<void> }
    }).dispatchJournal
    const original = journal.register.bind(journal)
    let first = true
    journal.register = async (id, thread) => {
      if (first) {
        first = false
        started()
        await blocked
      }
      await original(id, thread)
    }
    const pin = preferences.pinQueueDispatch(prepared.captureId!)
    await entered
    const observation = preferences.observe('synthetic', scenario.observation)
    release()
    await observation
    expect(await pin).toBe(scenario.expected)
    if (scenario.expected) await preferences.unpinQueueDispatch(prepared.captureId!)
    await preferences.abandon(prepared.captureId!)
  } finally {
    release()
    await preferences.close()
  }
})

it('settles a fresh authoritative observation before preparing an initially unconfirmed request', async () => {
  const preferences = await fixture()
  let release!: () => void
  let started!: () => void
  const blocked = new Promise<void>(resolve => release = resolve)
  const entered = new Promise<void>(resolve => started = resolve)
  let pause = false
  preferences.bindConfiguration(async (_method, value) => value, async () => {
    if (pause) {
      started()
      await blocked
    }
  })
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.invalidateObservation('synthetic', { sandboxPolicy: native.sandboxPolicy })
    pause = true
    const observation = preferences.observe('synthetic', native)
    await entered
    let finished = false
    const preparing = preferences.prepare('turn/start', params).then(result => {
      finished = true
      return result
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(finished).toBe(false)
    release()
    await observation
    const prepared = await preparing
    expect(prepared.params).toMatchObject(params)
    await preferences.abandon(prepared.captureId!)
  } finally {
    release()
    await preferences.close()
  }
})

it('does not dispatch when the in-flight authority observation fails', async () => {
  const preferences = await fixture()
  let release!: () => void
  let started!: () => void
  const blocked = new Promise<void>(resolve => release = resolve)
  const entered = new Promise<void>(resolve => started = resolve)
  let fail = false
  preferences.bindConfiguration(async (_method, value) => value, async () => {
    if (fail) {
      started()
      await blocked
      throw new Error('synthetic observation failure')
    }
  })
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.observe('synthetic', native)
    const prepared = await preferences.prepare('turn/start', params)
    fail = true
    const observation = preferences.observe('synthetic', native).catch(error => error)
    await entered
    const pinned = preferences.pinQueueDispatch(prepared.captureId!)
    release()
    expect(await observation).toBeInstanceOf(Error)
    expect(await pinned).toBe(false)
    await preferences.abandon(prepared.captureId!)
  } finally {
    release()
    await preferences.close()
  }
})

it('retains target binding checks for observations containing model identity', async () => {
  const preferences = await fixture()
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    const observed = { ...native, modelProvider: 'synthetic-provider', model: 'synthetic-model' }
    await preferences.observe('synthetic', observed)
    const prepared = await preferences.prepare('turn/start', params)
    await preferences.observe('synthetic', observed)
    expect(await preferences.pinQueueDispatch(prepared.captureId!)).toBe(false)
    await preferences.abandon(prepared.captureId!)
  } finally {
    await preferences.close()
  }
})

it('rejects a capture after a real permission change, even if it later changes back', async () => {
  const preferences = await fixture()
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.observe('synthetic', native)
    const prepared = await preferences.prepare('turn/start', params)
    await preferences.observe('synthetic', { approvalPolicy: 'on-request' })
    await preferences.observe('synthetic', { approvalPolicy: 'never' })
    expect(await preferences.pinQueueDispatch(prepared.captureId!)).toBe(false)
    await preferences.abandon(prepared.captureId!)
  } finally {
    await preferences.close()
  }
})

it('does not infer an unknown authority from a request that matches an older saved setting', async () => {
  const preferences = await fixture()
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.invalidateObservation('synthetic', { sandboxPolicy: { type: 'readOnly' } })
    await expect(preferences.prepare('turn/start', params)).rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
  } finally {
    await preferences.close()
  }
})

it('allows a later explicit request to pin and reconcile after a previous dispatch outcome is unknown', async () => {
  const preferences = await fixture()
  try {
    await preferences.set('local', 'synthetic', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.observe('synthetic', native)
    const first = await preferences.prepare('turn/start', params)
    expect(await preferences.pinQueueDispatch(first.captureId!)).toBe(true)
    await preferences.uncertain(first.captureId!)
    expect(preferences.read('local', 'synthetic')).toMatchObject({
      application: 'unknown',
      code: 'NATIVE_EFFECT_UNCERTAIN',
    })
    const later = await preferences.prepare('turn/start', params)
    expect(await preferences.pinQueueDispatch(later.captureId!)).toBe(true)
    await preferences.complete(later.captureId!, true, {
      turn: { id: 'later-turn' },
      sandbox: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
    })
    expect(preferences.read('local', 'synthetic')?.code).toBeUndefined()
    expect(preferences.read('local', 'synthetic')).toMatchObject({ application: 'applied' })
  } finally {
    await preferences.close()
  }
})
