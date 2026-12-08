import { expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { callNativeWithExecution } from '../packages/cli/assets/launcher/native-private-execution-call.mjs'
import { createNativePrivateCalls } from '../packages/cli/assets/launcher/native-private-calls.mjs'
import { createNativeIntermediaryWriter } from '../packages/cli/assets/launcher/native-intermediary-writer.mjs'

function fixture() {
  let revision = 'full', sequence = 0, pinAllowed = true
  const captures = new Map<string, string>(), events: string[] = [], writes: any[] = []
  const chatControl = {
    prepare: vi.fn(async (_method: string, params: any) => ({
      captureId: `capture-${++sequence}`,
      params: { ...params, sandboxPolicy: { type: revision === 'full' ? 'dangerFullAccess' : 'readOnly' } },
    })),
    track: vi.fn((id: string, capture: string) => {
      captures.set(id, capture)
    }),
    abandon: vi.fn(async (id: string) => {
      events.push('abandon')
      captures.delete(id)
    }),
    abandonCapture: vi.fn(async () => {
      events.push('abandon-capture')
    }),
    uncertain: vi.fn(async (id: string) => {
      events.push('uncertain')
      captures.delete(id)
    }),
    uncertainCapture: vi.fn(async () => {
      events.push('uncertain-capture')
    }),
    pinQueue: vi.fn(async () => {
      events.push('pin')
      return pinAllowed
    }),
    unpinQueue: vi.fn(async () => {
      events.push('unpin')
    }),
    complete: vi.fn(async () => {
      events.push('complete')
    }),
    completeTracked: vi.fn(async (id: string) => {
      events.push('complete')
      captures.delete(id)
    }),
  }
  const gate = { before: vi.fn(async () => true), error: undefined as Error | undefined }
  const input = {
    chatControl,
    stream: () => ({}),
    calls: new Map(),
    fence: { owns: () => true },
    reservations: { register: () => ({ lease: 'synthetic' }) },
    stripOptions: (value: any) => value,
    contextCapture: { invalidate: vi.fn(), prepare: vi.fn(), bind: vi.fn(), finish: vi.fn() },
    call: async (
      _stream: unknown,
      _calls: unknown,
      request: any,
      _timeout: unknown,
      beforeSend: any,
      _lease: unknown,
      _source: unknown,
      beforeWrite: any,
      afterWrite: any,
    ) => {
      const frame = { ...request, id: 'private-1' }
      beforeSend(frame.id)
      let writing = false
      try {
        if (!await beforeWrite(frame)) throw Object.assign(new Error('not written'), { nativeNotWritten: true })
        writing = true
        if (gate.error) throw gate.error
        writes.push(structuredClone(frame))
        await afterWrite()
        events.push('native-response')
        return { turn: { id: 'synthetic' } }
      } catch (error) {
        if (!writing && error && typeof error === 'object') Object.assign(error, { nativeNotWritten: true })
        await afterWrite(error)
        throw error
      }
    },
  }
  const request = {
    threadId: 'synthetic',
    input: [{ type: 'text', text: 'synthetic' }, { type: 'localImage', path: '/synthetic.png' }],
  }
  const run = () => callNativeWithExecution(input, 'turn/start', request, undefined, false, undefined, gate.before)
  return {
    input,
    chatControl,
    gate,
    events,
    writes,
    request,
    run,
    setRevision: (value: string) => {
      revision = value
    },
    denyPin: () => {
      pinAllowed = false
    },
  }
}

it('recomputes at the native write, preserves payload and releases the lock before the response', async () => {
  const f = fixture()
  f.input.contextCapture.prepare.mockImplementation(async () => {
    f.setRevision('restricted')
  })
  await f.run()
  expect(f.gate.before).toHaveBeenCalledOnce()
  expect(f.writes).toHaveLength(1)
  expect(f.writes[0].params).toMatchObject({ ...f.request, sandboxPolicy: { type: 'readOnly' } })
  expect(f.events.indexOf('unpin')).toBeLessThan(f.events.indexOf('native-response'))
  expect(f.events).toContain('complete')
})

it('abandons an explicitly rejected pre-write admission without dispatch or replay', async () => {
  const f = fixture()
  f.gate.before.mockResolvedValue(false)
  await expect(f.run()).rejects.toThrow('not written')
  expect(f.gate.before).toHaveBeenCalledOnce()
  expect(f.writes).toHaveLength(0)
  expect(f.events).toEqual(['abandon', 'pin', 'unpin', 'abandon'])
  expect(f.events).not.toContain('uncertain')
})

it('keeps a failed native write uncertain and never replays it', async () => {
  const f = fixture()
  f.gate.error = new Error('synthetic transport lost after write attempt')
  await expect(f.run()).rejects.toThrow('synthetic transport lost')
  expect(f.gate.before).toHaveBeenCalledOnce()
  expect(f.events).toEqual(['abandon', 'pin', 'unpin', 'uncertain'])
  expect(f.events).not.toContain('complete')
})

it('never writes when owner revisions cannot be pinned after bounded reprepare', async () => {
  const f = fixture()
  f.denyPin()
  await expect(f.run()).rejects.toThrow('Execution settings changed before dispatch')
  expect(f.writes).toHaveLength(0)
  expect(f.chatControl.pinQueue).toHaveBeenCalledTimes(3)
  expect(f.events).not.toContain('uncertain')
})

it('holds the write fence until a timed-out in-flight write actually settles', async () => {
  const f = fixture()
  let finishWrite: (() => Promise<void>) | undefined
  f.input.call = async (_stream, _calls, request, _timeout, beforeSend, _lease, _source, beforeWrite, afterWrite) => {
    const frame = { ...request, id: 'private-1' }
    beforeSend(frame.id)
    expect(await beforeWrite(frame)).toBe(true)
    finishWrite = afterWrite
    throw new Error('synthetic response timeout during native write')
  }
  await expect(f.run()).rejects.toThrow('response timeout')
  expect(f.events).toEqual(['abandon', 'pin'])
  await finishWrite!()
  expect(f.events).toEqual(['abandon', 'pin', 'unpin', 'uncertain'])
  expect(f.gate.before).toHaveBeenCalledOnce()
})

it('classifies an already-destroyed native stream as certainly not written', async () => {
  const f = fixture()
  const stream = new PassThrough()
  stream.destroy()
  const writer = createNativeIntermediaryWriter({ nativeStream: () => stream })
  const calls = createNativePrivateCalls({ closed: () => false, nextId: () => 'private-1', write: writer, stop() {} })
  f.input.stream = () => stream
  f.input.call = calls.call
  await expect(f.run()).rejects.toMatchObject({ message: 'Native transport is closed', nativeNotWritten: true })
  expect(f.events).toEqual(['abandon'])
  expect(f.gate.before).not.toHaveBeenCalled()
})
