import { expect, it, vi } from 'vitest'
import { createNativeManagedModelListRecovery } from '../packages/cli/assets/launcher/native-managed-model-list-recovery.mjs'

const missing = (id: string, providerId: string) => ({
  id,
  error: { code: -32600, data: { type: 'modelProviderNotConfigured', modelProvider: providerId } },
})
const request = (id: string, providerId: string) => ({
  id,
  method: 'model/list',
  params: { modelProvider: providerId },
})

it('permits Desktop image attempts for correlated native models without altering other fields', async () => {
  const writeDesktop = vi.fn(async () => {})
  const recovery = createNativeManagedModelListRecovery({
    controlCall: vi.fn(),
    writeDesktop,
    emitDiagnostic: vi.fn(),
    stop: vi.fn(),
  })
  try {
    recovery.issued(request('models', 'openai'))
    expect(recovery.received({
      id: 'models',
      result: {
        nextCursor: null,
        data: [
          { id: 'declared-text', inputModalities: ['text'] },
          { id: 'undeclared' },
          { id: 'existing', inputModalities: ['text', 'image'] },
        ],
      },
    }, 'original')).toBe(true)
    expect(writeDesktop).toHaveBeenCalledWith({
      id: 'models',
      result: {
        nextCursor: null,
        data: [
          { id: 'declared-text', inputModalities: ['text', 'image'] },
          { id: 'undeclared', inputModalities: ['text', 'image'] },
          { id: 'existing', inputModalities: ['text', 'image'] },
        ],
      },
    })
    expect(writeDesktop).toHaveBeenCalledTimes(1)
  } finally {
    recovery.clear()
  }
})

const success = (id: string) => ({ id, result: { data: [{ id: 'native' }], nextCursor: null } })

it('projects only an explicitly scoped successful list through the current Host ownership check', async () => {
  const result = { data: [{ id: 'owned-model', inputModalities: ['text', 'image'] }], nextCursor: null }
  const controlCall = vi.fn(async () => result)
  const writeDesktop = vi.fn(async () => {})
  const emitDiagnostic = vi.fn()
  const recovery = createNativeManagedModelListRecovery({ controlCall, writeDesktop, emitDiagnostic, stop: vi.fn() })
  try {
    recovery.issued(request('owned', 'managed'))
    expect(recovery.received(success('owned'), 'original')).toBe(true)
    await vi.waitFor(() => expect(writeDesktop).toHaveBeenCalledWith({ id: 'owned', result }))
    expect(controlCall).toHaveBeenCalledWith('managed-model-list', { providerId: 'managed' })
    expect(emitDiagnostic).toHaveBeenCalledWith({ event: 'model-list-recovered', reason: 'managed-provider-catalog' })
    recovery.issued(request('openai', 'openai'))
    recovery.issued({ id: 'unscoped', method: 'model/list', params: {} })
    expect(recovery.received(success('openai'), 'official')).toBe(true)
    expect(recovery.received(success('unscoped'), 'unscoped')).toBe(true)
    expect(controlCall).toHaveBeenCalledTimes(1)
  } finally {
    recovery.clear()
  }
})

it.each([undefined, null, { data: 'invalid', nextCursor: null }])(
  'preserves successful native results when the current Host does not supply an owned catalog: %s',
  async result => {
    const writeDesktop = vi.fn(async () => {})
    const recovery = createNativeManagedModelListRecovery({
      controlCall: async () => result,
      writeDesktop,
      emitDiagnostic: vi.fn(),
      stop: vi.fn(),
    })
    try {
      recovery.issued(request('unowned', 'unowned'))
      expect(recovery.received(success('unowned'), 'original-success')).toBe(true)
      await vi.waitFor(() =>
        expect(writeDesktop).toHaveBeenCalledWith({
          id: 'unowned',
          result: { data: [{ id: 'native', inputModalities: ['text', 'image'] }], nextCursor: null },
        })
      )
      expect(writeDesktop).toHaveBeenCalledTimes(1)
    } finally {
      recovery.clear()
    }
  },
)

it('preserves a successful native result when its request ID becomes ambiguous during Host lookup', async () => {
  let resolve!: (value: unknown) => void
  const pending = new Promise<unknown>(done => {
    resolve = done
  })
  const writeDesktop = vi.fn(async () => {})
  const recovery = createNativeManagedModelListRecovery({
    controlCall: () => pending,
    writeDesktop,
    emitDiagnostic: vi.fn(),
    stop: vi.fn(),
  })
  try {
    recovery.issued(request('same', 'one'))
    expect(recovery.received(success('same'), 'first-success')).toBe(true)
    recovery.issued(request('same', 'two'))
    expect(recovery.received(success('same'), 'second-success')).toBe(false)
    resolve({ data: [{ id: 'owned' }], nextCursor: null })
    await vi.waitFor(() => expect(writeDesktop).toHaveBeenCalledWith('first-success'))
    expect(writeDesktop).toHaveBeenCalledTimes(1)
  } finally {
    recovery.clear()
  }
})

it('retains ambiguous request IDs until every outstanding native response has returned', () => {
  const controlCall = vi.fn()
  const recovery = createNativeManagedModelListRecovery({
    controlCall,
    writeDesktop: vi.fn(),
    emitDiagnostic: vi.fn(),
    stop: vi.fn(),
  })
  try {
    recovery.issued(request('same', 'one'))
    recovery.issued(request('same', 'two'))
    expect(recovery.received(missing('same', 'one'), 'first')).toBe(false)
    recovery.issued(request('same', 'three'))
    expect(recovery.received(missing('same', 'two'), 'second')).toBe(false)
    expect(recovery.received(missing('same', 'three'), 'third')).toBe(false)
    expect(controlCall).not.toHaveBeenCalled()
  } finally {
    recovery.clear()
  }
})

it('preserves the native failure if an ID becomes ambiguous during catalog recovery', async () => {
  let resolve!: (value: unknown) => void
  const pending = new Promise<unknown>(done => {
    resolve = done
  })
  const writeDesktop = vi.fn(async () => {})
  const recovery = createNativeManagedModelListRecovery({
    controlCall: () => pending,
    writeDesktop,
    emitDiagnostic: vi.fn(),
    stop: vi.fn(),
  })
  try {
    recovery.issued(request('same', 'one'))
    expect(recovery.received(missing('same', 'one'), 'original-native-failure')).toBe(true)
    recovery.issued(request('same', 'two'))
    expect(recovery.received(missing('same', 'two'), 'second-native-failure')).toBe(false)
    resolve({ data: [{ id: 'one-model' }], nextCursor: null })
    await vi.waitFor(() => expect(writeDesktop).toHaveBeenCalledWith('original-native-failure'))
    expect(writeDesktop).toHaveBeenCalledTimes(1)
  } finally {
    recovery.clear()
  }
})
