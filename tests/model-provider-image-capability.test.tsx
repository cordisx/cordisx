import { describe, expect, it } from 'vitest'
import { click, modelTrigger, providerTrigger, setup } from './fixtures/model-provider-selector-harness.js'
import { modelProviderCopy } from '../packages/cli/src/renderer/model-provider-copy.js'
import { nativeSendFailureCode } from '../packages/cli/src/renderer/native-send-failure.js'

describe('model image input capability', () => {
  it.each([true, false, undefined] as const)(
    'omits image capability badges, notes, and choice titles when supportsImageInput is %s',
    async supportsImageInput => {
      await setup('model', false, {
        firstModels: [{
          id: 'model',
          label: 'Model',
          ...(supportsImageInput === undefined ? {} : { supportsImageInput }),
        }],
      })
      expect(document.querySelector('.cxmp-image-capability')).toBeNull()
      expect(document.querySelector('[data-image-capability]')).toBeNull()
      await click(modelTrigger)
      expect(document.querySelector('.cxmp-image-note')).toBeNull()
      await click('.cxmp-model-disclosure')
      const choice = document.querySelector<HTMLButtonElement>('.cxmp-model-choice')
      expect(choice).not.toBeNull()
      expect(choice?.disabled).toBe(false)
      expect(choice?.getAttribute('title')).toBeNull()
    },
  )

  it('switches to a provider model with supportsImageInput false without showing capability hints', async () => {
    const { select } = await setup('shared', false, {
      firstModels: [{ id: 'shared', label: 'Model', supportsImageInput: true }],
      secondModels: [{ id: 'shared', label: 'Other provider', supportsImageInput: false }],
    })
    expect(document.querySelector('.cxmp-image-capability')).toBeNull()
    await click(providerTrigger)
    await click('[role="menuitemradio"][aria-checked="false"]')
    expect(select).toHaveBeenCalledWith({ providerId: 'second', model: 'shared' })
    expect(document.querySelector('.cxmp-image-capability')).toBeNull()
    expect(document.querySelector('[data-image-capability]')).toBeNull()
    await click(modelTrigger)
    expect(document.querySelector('.cxmp-image-note')).toBeNull()
  })

  it('removes redundant image capability copy while preserving send failure messages', () => {
    const zh = modelProviderCopy('zh')
    const en = modelProviderCopy('en')
    for (
      const key of [
        'imageInputUnknownLabel',
        'imageInputUnknown',
        'imageInputUnsupportedLabel',
        'imageInputUnsupported',
      ]
    ) {
      expect(key in zh).toBe(false)
      expect(key in en).toBe(false)
    }
    expect(nativeSendFailureCode('CX-SEND-IMAGE')).toBe('CX-SEND-IMAGE')
    expect(zh.nativeSendFailures['CX-SEND-IMAGE']).toContain('CX-SEND-IMAGE')
    expect(en.nativeSendFailures['CX-SEND-IMAGE']).toContain('CX-SEND-IMAGE')
  })
})
