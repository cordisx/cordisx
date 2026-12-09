import { createHash, webcrypto } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import {
  beginNativeProviderPrepareTrace,
  linkNativeSendTrace,
  SEND_DIAGNOSTIC_CHANNEL,
  traceNativeQuestionStatus,
  traceNativeQueueBind,
  traceNativeQueueMetadata,
  traceNativeQueueRetryAction,
  traceNativeQueueRetryButton,
  traceNativeQueueRetryEntry,
  traceNativeQueueRetryPrepare,
  traceNativeSubmit,
} from '../packages/cli/src/renderer/native-send-diagnostics.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('observes retry entry and preparation failures without retaining queued data', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
  expect(traceNativeQueueRetryEntry('private-thread', () => 'entered')).toBe('entered')
  await expect(traceNativeQueueRetryPrepare('private-thread', 'start', async () => {
    throw new Error('private-payload')
  })).rejects.toThrow('private-payload')
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(4))
  const events = debug.mock.calls.map(([, value]) => JSON.parse(value as string))
  expect(events.map(event => [event.phase, event.state, event.method])).toEqual([
    ['queue-retry-entry', 'pending', 'unknown'],
    ['queue-retry-entry', 'ready', 'unknown'],
    ['queue-retry-prepare', 'pending', 'turn/start'],
    ['queue-retry-prepare', 'failed', 'turn/start'],
  ])
  expect(JSON.stringify(events)).not.toMatch(/private-thread|private-payload/u)
})

it('distinguishes a missing native retry row from an available thread', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
  traceNativeQueueRetryAction('private-thread', true, false)
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(2))
  const events = debug.mock.calls.map(([, value]) => JSON.parse(value as string))
  expect(events.map(event => [event.phase, event.state])).toEqual([
    ['queue-retry-thread', 'ready'],
    ['queue-retry-row', 'failed'],
  ])
  expect(events[0].requestRef).toBe(events[1].requestRef)
  expect(JSON.stringify(events)).not.toContain('private-thread')
})

it('records whether the native retry button received a trusted click without content', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
  traceNativeQueueRetryButton(true)
  traceNativeQueueRetryButton(false)
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(2))
  const events = debug.mock.calls.map(([, value]) => JSON.parse(value as string))
  expect(events.map(event => [event.phase, event.state])).toEqual(expect.arrayContaining([
    ['queue-retry-button', 'ready'],
    ['queue-retry-button', 'failed'],
  ]))
})

it('records a failed question preflight without exposing its thread or answer', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
  expect(await traceNativeQuestionStatus('thread-private', async () => undefined)).toBeUndefined()
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(2))
  const events = debug.mock.calls.map(([, value]) => JSON.parse(value as string))
  expect(events.map(event => [event.phase, event.state])).toEqual([
    ['question-status', 'pending'],
    ['question-status', 'failed'],
  ])
  expect(JSON.stringify(events)).not.toContain('thread-private')
})

it('correlates the renderer preparation with the same submitted action', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
  const descriptor = {
    target: 'local',
    thread: 'thread',
    response: false,
    followUp: 'local',
    followUpThread: 'thread',
    defaultAction: 'steer',
    explicitAction: undefined,
    edit: null,
    promptOverride: false,
  }
  await traceNativeSubmit(descriptor, async () => {
    const owned = { ...descriptor }
    linkNativeSendTrace(descriptor, owned)
    const finish = beginNativeProviderPrepareTrace(owned, 'thread', 'ordinary-send')
    finish('ready')
    return { allow: true }
  })
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(4))
  const events = debug.mock.calls.map(([, value]) => JSON.parse(value as string))
  expect(events.map(event => [event.phase, event.state])).toEqual([
    ['composer-submit', 'pending'],
    ['submission-prepare', 'pending'],
    ['submission-prepare', 'ready'],
    ['composer-submit', 'ready'],
  ])
  expect(new Set(events.map(event => event.requestRef)).size).toBe(1)
})

it('observes submission and binding without recording conversation content', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
  const descriptor = {
    target: 'local',
    thread: 'thread-private',
    response: true,
    followUp: 'local',
    followUpThread: 'thread-private',
    defaultAction: 'steer',
    explicitAction: undefined,
    edit: null,
    promptOverride: false,
    queueText: 'SECRET_MESSAGE',
  }
  expect(await traceNativeSubmit(descriptor, async () => ({ allow: true }))).toEqual({ allow: true })
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(2))
  expect(
    await traceNativeQueueBind('thread-private', { __cordisxQueueKind: 'steer' }, async step => {
      step('queue-bind-owner', 'ready')
      step('queue-bind-context', 'failed')
      return undefined
    }),
  )
    .toBeUndefined()
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(6))
  const entries = debug.mock.calls.map(([channel, value]) => {
    expect(channel).toBe(SEND_DIAGNOSTIC_CHANNEL)
    return JSON.parse(value as string)
  })
  expect(entries.map(entry => [entry.phase, entry.state, entry.method])).toEqual([
    ['composer-submit', 'pending', 'turn/steer'],
    ['composer-submit', 'ready', 'turn/steer'],
    ['queue-bind', 'pending', 'turn/steer'],
    ['queue-bind-owner', 'ready', 'turn/steer'],
    ['queue-bind-context', 'failed', 'turn/steer'],
    ['queue-bind', 'failed', 'turn/steer'],
  ])
  expect(
    entries.every(entry =>
      entry.threadRef === createHash('sha256').update('thread-private').digest('hex').slice(0, 20)
    ),
  ).toBe(true)
  expect(JSON.stringify(entries)).not.toMatch(/SECRET_MESSAGE|thread-private/u)
})

it('never changes a submission when diagnostics cannot run', async () => {
  vi.stubGlobal('crypto', undefined)
  const descriptor = {
    target: 'local',
    thread: 'thread',
    response: false,
    followUp: 'local',
    followUpThread: 'thread',
    defaultAction: 'steer',
    explicitAction: undefined,
    edit: null,
    promptOverride: false,
  }
  expect(await traceNativeSubmit(descriptor, async () => ({ allow: true }))).toEqual({ allow: true })
  await expect(traceNativeQueueBind('thread', undefined, async () => {
    throw new Error('failure')
  })).rejects.toThrow('failure')
})

it('records known metadata presence without exposing names or values from unknown fields', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
  const descriptor = {
    target: 'local',
    thread: 'thread-private',
    response: true,
    followUp: 'local',
    followUpThread: 'thread-private',
    defaultAction: 'steer',
    explicitAction: 'steer',
    edit: null,
    promptOverride: false,
    queueText: 'SECRET_MESSAGE',
    queueMetadata: { source: 'codex', browser_preview_history_requested: 'true', SECRET_KEY: 'SECRET_VALUE' },
  }
  await traceNativeSubmit(descriptor, async () => {
    traceNativeQueueMetadata(descriptor)
    return { allow: true }
  })
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(5))
  const entries = debug.mock.calls.map(([, value]) => JSON.parse(value as string))
  expect(entries.map(entry => [entry.phase, entry.state])).toContainEqual(['queue-prepare-meta-preview', 'ready'])
  expect(entries.map(entry => [entry.phase, entry.state])).toContainEqual(['queue-prepare-meta-other', 'ready'])
  expect(JSON.stringify(entries)).not.toMatch(/SECRET_MESSAGE|SECRET_KEY|SECRET_VALUE|thread-private/u)
})
