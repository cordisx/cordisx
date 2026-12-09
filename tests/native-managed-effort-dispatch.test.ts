import { describe, expect, it } from 'vitest'
import { prepareManagedNativeDispatch } from '../packages/cli/assets/launcher/native-managed-dispatch.mjs'

describe('authorized native effort dispatch', () => {
  const marker = 'cordisx.operation_token'
  const object = (value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  const ports = {
    object,
    configuredOverrides: (existing: object, overrides: object) => ({ ...existing, ...overrides }),
  }
  const selection = { providerId: 'aiden', model: 'model', configOverrides: { model_provider: 'aiden' } }

  it.each(['low', 'high'])('keeps authorized %s on both native thread creation and config', reasoningEffort => {
    const params: Record<string, unknown> = { input: ['synthetic'], config: { [marker]: 'operation', unrelated: true } }
    prepareManagedNativeDispatch(
      { method: 'thread/start' },
      params,
      params.config,
      { ...selection, reasoningEffort },
      marker,
      ports,
    )
    expect(params).toMatchObject({
      modelProvider: 'aiden',
      model: 'model',
      reasoningEffort,
      config: { model_provider: 'aiden', model_reasoning_effort: reasoningEffort, unrelated: true },
      input: ['synthetic'],
    })
    expect(params.config).not.toHaveProperty(marker)
  })

  it('overwrites stale native low with the admitted effort while preserving other controls', () => {
    const params: Record<string, unknown> = {
      reasoningEffort: 'low',
      config: { model_reasoning_effort: 'low' },
      serviceTier: null,
    }
    prepareManagedNativeDispatch(
      { method: 'thread/start' },
      params,
      params.config,
      { ...selection, reasoningEffort: 'high' },
      marker,
      ports,
    )
    expect(params).toMatchObject({
      reasoningEffort: 'high',
      config: { model_reasoning_effort: 'high' },
      serviceTier: null,
    })
  })

  it('preserves native settings when the authorization omits an effort', () => {
    const params: Record<string, unknown> = { reasoningEffort: 'low', config: { model_reasoning_effort: 'low' } }
    prepareManagedNativeDispatch({ method: 'thread/start' }, params, params.config, selection, marker, ports)
    expect(params).toMatchObject({ reasoningEffort: 'low', config: { model_reasoning_effort: 'low' } })
  })

  it('keeps the actual follow-up request and collaboration mode on the admitted effort', () => {
    const params: Record<string, unknown> = {
      input: ['synthetic'],
      effort: 'low',
      config: { [marker]: 'operation' },
      collaborationMode: {
        mode: 'default',
        settings: { model: 'old-model', reasoning_effort: 'low', unrelated: true },
      },
    }
    prepareManagedNativeDispatch(
      { method: 'turn/start' },
      params,
      params.config,
      { ...selection, reasoningEffort: 'high' },
      marker,
      ports,
    )
    expect(params).toMatchObject({
      model: 'model',
      effort: 'high',
      input: ['synthetic'],
      collaborationMode: { mode: 'default', settings: { model: 'model', reasoning_effort: 'high', unrelated: true } },
    })
    expect(params).not.toHaveProperty('config')
  })
})
