import { describe, expect, it, vi } from 'vitest'
import { NativeSettingsReconciliation } from '../packages/cli/src/renderer/native-settings-reconciliation.js'
import type { NativeModelSelectionControl } from '../packages/cli/src/renderer/adapter/native-model-provider-seat.js'
import type { SelectionSnapshot } from '../packages/cli/src/renderer/native-model-provider-state.js'
import { harness, message, settle } from './fixtures/native-model-provider-transport-harness.js'

describe('confirmed native settings effort reconciliation', () => {
  const snapshot: SelectionSnapshot = {
    available: true,
    busy: false,
    threadId: 'thread',
    modelProvider: 'provider',
    model: 'model',
    reasoningEffort: 'low',
  }
  const control = (effort: string) => ({ model: 'model', reasoningEffort: effort } as NativeModelSelectionControl)
  const create = () =>
    new NativeSettingsReconciliation({
      invalidate: vi.fn(),
      publish: vi.fn(),
      ready: () => true,
      reconcile: vi.fn(),
      matchesStorage: () => false,
    })

  it('retains a confirmed high setting until the old native control commits it', () => {
    const r = create()
    r.update({ modelProvider: 'provider', model: 'model', reasoningEffort: 'high' })
    expect(r.protect(snapshot, control('low')).reasoningEffort).toBe('high')
    expect(r.protect(snapshot, control('low')).reasoningEffort).toBe('high')
    expect(r.protect({ ...snapshot, reasoningEffort: 'high' }, control('high')).reasoningEffort).toBe('high')
    // Receipt retires on native acknowledgement; it is not a permanent override.
    expect(r.protect(snapshot, control('low')).reasoningEffort).toBe('low')
  })

  it('preserves a subsequent intentional low choice while React still shows high', () => {
    const r = create()
    r.update({ modelProvider: 'provider', model: 'model', reasoningEffort: 'high' })
    r.update({ modelProvider: 'provider', model: 'model', reasoningEffort: 'low' })
    expect(r.protect({ ...snapshot, reasoningEffort: 'high' }, control('high')).reasoningEffort).toBe('low')
  })

  it('does not borrow a receipt after a model change or navigation reset', () => {
    const r = create()
    r.update({ modelProvider: 'provider', model: 'model', reasoningEffort: 'high' })
    expect(r.protect({ ...snapshot, model: 'other' }, control('low')).reasoningEffort).toBe('low')
    r.update({ modelProvider: 'provider', model: 'model', reasoningEffort: 'high' })
    r.reset()
    expect(r.protect(snapshot, control('low')).reasoningEffort).toBe('low')
  })

  it('never treats a display value or missing model as a settings receipt', () => {
    const r = create()
    expect(r.protect({ ...snapshot, reasoningEffort: 'high' }, control('low')).reasoningEffort).toBe('high')
    expect(r.protect(snapshot, control('low')).reasoningEffort).toBe('low')
    r.update({ reasoningEffort: 'high' })
    expect(r.protect(snapshot, control('low')).reasoningEffort).toBe('low')
  })

  it('clears the receipt on a provider change even when the model string stays the same', () => {
    const r = create()
    r.update({ modelProvider: 'provider', model: 'model', reasoningEffort: 'high' })
    expect(r.protect({ ...snapshot, modelProvider: 'other' }, control('low')).reasoningEffort).toBe('low')
  })

  it('synchronizes persisted high on a cold thread even when the model already matches', async () => {
    const h = await harness((request, view) => {
      if (request.method !== 'thread/read') return
      queueMicrotask(() =>
        message(view, {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: request.id,
            result: {
              thread: {
                id: 'thread-1',
                status: { type: 'idle' },
                model: 'model-a',
                modelProvider: 'provider-a',
                reasoningEffort: 'high',
              },
            },
          },
        })
      )
      return true
    }, (provider, model) =>
      provider === 'provider-a' && model === 'model-a'
        ? { efforts: ['low', 'high'], defaultEffort: 'low' }
        : undefined)
    try {
      const props = (h.trigger as any).__reactFiber$test.return.memoizedProps
      const client = (h.transport as any).selectionClient
      for (let i = 0; i < 20 && client.configurationActive(); i++) await settle()
      expect(client.configurationActive()).toBe(false)
      const synchronize = vi.spyOn(client, 'synchronizeEffective')
      const refresh = vi.spyOn(client, 'refreshProjection')
      props.reasoningEffort = 'low'
      h.dom.window.dispatchEvent(new h.dom.window.Event('focus'))
      await settle()
      await settle()
      await settle()
      expect(h.transport.getSnapshot().reasoningEffort).toBe('high')
      expect(refresh.mock.calls.map(call => call[0])).toContainEqual(
        expect.objectContaining({ idle: true, reasoningEffort: 'high' }),
      )
      expect(synchronize).toHaveBeenCalledWith({ providerId: 'provider-a', model: 'model-a' }, 'high')
      // Matching model is insufficient: a cold composer must execute the same
      // persisted effort, not merely show it until another control refresh.
      expect(props.reasoningEffort).toBe('high')
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('keeps actual threadSettings effort when a focus read settles with stale menu props', async () => {
    const h = await harness()
    const props = (h.trigger as any).__reactFiber$test.return.memoizedProps
    let release!: (
      value: { available: true; revision: number; effective: { providerId: string; model: string } },
    ) => void
    try {
      props.reasoningEffort = 'low'
      h.dom.window.dispatchEvent(new h.dom.window.Event('focus'))
      await settle()
      await settle()
      expect(h.transport.getSnapshot().reasoningEffort).toBe('low')
      h.channel.selectionRead.mockImplementationOnce(() =>
        new Promise(resolve => {
          release = resolve
        })
      )
      h.dom.window.dispatchEvent(new h.dom.window.Event('focus'))
      await settle()
      expect(release).toBeTypeOf('function')
      message(h.dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: {
          method: 'thread/settings/updated',
          params: {
            threadId: 'thread-1',
            threadSettings: { model: 'model-a', modelProvider: 'provider-a', effort: 'high' },
          },
        },
      })
      expect(h.transport.getSnapshot().reasoningEffort).toBe('high')
      release({ available: true, revision: 2, effective: { providerId: 'provider-a', model: 'model-a' } })
      await settle()
      await settle()
      expect(h.transport.getSnapshot().reasoningEffort).toBe('high')
      message(h.dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: {
          method: 'thread/settings/updated',
          params: {
            threadId: 'thread-1',
            threadSettings: { model: 'model-a', modelProvider: 'provider-a', effort: 'low' },
          },
        },
      })
      expect(h.transport.getSnapshot().reasoningEffort).toBe('low')
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })
})
