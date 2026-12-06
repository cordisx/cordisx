import { describe, expect, it } from 'vitest'
import { click, modelTrigger, providerTrigger, setup } from './fixtures/model-provider-selector-harness.js'
import { modelProviderCopy } from '../packages/cli/src/renderer/model-provider-copy.js'
import { nativeSendFailureCode } from '../packages/cli/src/renderer/native-send-failure.js'

describe('model image input capability', () => {
  it.each(
    [
      [true, null],
      [false, 'unsupported'],
      [undefined, 'unknown'],
    ] as const,
  )('shows the correct capability for %s', async (supportsImageInput, expected) => {
    await setup('model', false, {
      firstModels: [{
        id: 'model',
        label: 'Model',
        ...(supportsImageInput === undefined ? {} : { supportsImageInput }),
      }],
    })
    expect(document.querySelector('.cxmp-image-capability')?.getAttribute('data-image-capability') ?? null).toBe(
      expected,
    )
    await click(modelTrigger)
    expect(document.querySelector('.cxmp-image-note')?.getAttribute('data-image-capability') ?? null).toBe(expected)
  })

  it('updates capability only after selecting the new provider and model', async () => {
    const { select } = await setup('shared', false, {
      firstModels: [{ id: 'shared', label: 'Model', supportsImageInput: true }],
      secondModels: [{ id: 'shared', label: 'Other provider', supportsImageInput: false }],
    })
    expect(document.querySelector('.cxmp-image-capability')).toBeNull()
    await click(providerTrigger)
    await click('[role="menuitemradio"][aria-checked="false"]')
    expect(select).toHaveBeenCalledWith({ providerId: 'second', model: 'shared' })
    expect(document.querySelector('.cxmp-image-capability')?.getAttribute('data-image-capability')).toBe('unsupported')
  })

  it('distinguishes a pre-dispatch image rejection in both locales', () => {
    expect(nativeSendFailureCode('CX-SEND-IMAGE')).toBe('CX-SEND-IMAGE')
    expect(modelProviderCopy('zh').nativeSendFailures['CX-SEND-IMAGE']).toContain('暂时无法核实')
    expect(modelProviderCopy('en').nativeSendFailures['CX-SEND-IMAGE']).toContain('could not be verified')
  })
})
