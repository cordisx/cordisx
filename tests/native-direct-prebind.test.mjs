import assert from 'node:assert/strict'
import { test } from 'vitest'
import { prebindDesktopTarget } from '../packages/cli/assets/launcher/native-direct-prebind.mjs'

const request = () => ({
  id: 'request',
  method: 'turn/start',
  params: { threadId: 'target', input: [], toolOutput: { output: 'synthetic' } },
})
const fixture = () => {
  let thread = { id: 'target', status: { type: 'notLoaded' }, modelProvider: 'provider', model: 'model' }
  let route, blocked = false, cancelled = false
  const calls = []
  const ports = {
    busy: () => false,
    begin: () => calls.push('begin'),
    end: () => calls.push('end'),
    cancelled: () => cancelled,
    targetAllowed: async () => !blocked,
    route: () => route,
    nativeCall: async (method, params) => {
      calls.push(method)
      if (method === 'thread/read') return { thread: { ...thread } }
      if (method === 'thread/resume') {
        assert.equal(params.threadId, 'target')
        thread = { ...thread, status: { type: 'idle' } }
        route = 'generation'
        return { thread, modelProvider: 'provider', model: 'model' }
      }
      throw new Error('No turn writes or unsubscribe allowed')
    },
    controlCall: async (type, params) => {
      calls.push(type)
      if (type === 'resume') return { kind: 'resume', resumeToken: 'synthetic-token-long', configOverrides: {} }
      assert.equal(type, 'resume-complete')
      calls.push(params.succeeded ? 'committed' : 'cancelled')
      return true
    },
  }
  return {
    ports,
    calls,
    block: () => {
      blocked = true
    },
    cancel: () => {
      cancelled = true
    },
    thread: value => {
      thread = value
    },
    changeRoute: value => {
      route = value
    },
  }
}

test('binds the same unloaded managed target before the caller writes the unchanged frame', async () => {
  const f = fixture(), original = request(), before = structuredClone(original)
  assert.deepEqual(await prebindDesktopTarget(original, f.ports), {
    threadId: 'target',
    providerId: 'provider',
    route: 'generation',
  })
  assert.deepEqual(original, before)
  assert.deepEqual(f.calls, [
    'begin',
    'thread/read',
    'resume',
    'thread/resume',
    'resume-complete',
    'committed',
    'thread/read',
    'end',
  ])
})

test('does not resume a Channel-owned target, loaded target, or changed provider', async () => {
  for (
    const arrange of [
      f => f.block(),
      f => f.thread({ id: 'target', status: { type: 'active' }, modelProvider: 'provider', model: 'model' }),
      (_f, r) => {
        r.params.modelProvider = 'different'
      },
    ]
  ) {
    const f = fixture(), r = request()
    arrange(f, r)
    assert.equal(await prebindDesktopTarget(r, f.ports), undefined)
    assert.ok(!f.calls.includes('thread/resume'))
  }
})

test('cancels preparation on a concurrent cancellation and rejects changed routes', async () => {
  const f = fixture(), originalControl = f.ports.controlCall
  f.ports.controlCall = async (type, params) => {
    const value = await originalControl(type, params)
    if (type === 'resume') f.cancel()
    return value
  }
  assert.equal(await prebindDesktopTarget(request(), f.ports), undefined)
  assert.ok(f.calls.includes('cancelled'))
  assert.ok(!f.calls.includes('thread/resume'))
  const g = fixture(), originalRead = g.ports.nativeCall
  g.ports.nativeCall = async (method, params) => {
    const value = await originalRead(method, params)
    if (method === 'thread/read' && value.thread.status.type === 'idle') g.changeRoute('changed')
    return value
  }
  assert.equal(await prebindDesktopTarget(request(), g.ports), undefined)
})

test('does not reject a successfully resumed target merely for an unknown or active status', async () => {
  for (const status of [undefined, { type: 'active' }]) {
    const f = fixture(), native = f.ports.nativeCall
    f.ports.nativeCall = async (method, params) => {
      const value = await native(method, params)
      if (method === 'thread/resume' || method === 'thread/read' && value.thread.status?.type === 'idle') {
        return { ...value, thread: { ...value.thread, status } }
      }
      return value
    }
    assert.ok(await prebindDesktopTarget(request(), f.ports))
  }
})
