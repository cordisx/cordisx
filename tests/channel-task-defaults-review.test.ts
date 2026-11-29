import { JSDOM } from 'jsdom'
import { expect, it } from 'vitest'
import {
  consumeChannelTaskDefaultsSubmit,
  registerChannelTaskDefaultsForm,
  registerChannelTaskDefaultsPanel,
} from '../packages/cli/src/renderer/channel-task-defaults-review.js'

it('does not treat a synthetic submission as user approval', () => {
  const dom = new JSDOM('<main><form></form></main>')
  try {
    const document = dom.window.document
    const panel = registerChannelTaskDefaultsPanel(document.querySelector('main')!, new AbortController().signal)
    const form = document.querySelector('form')!
    const action = {
      kind: 'save' as const,
      expectedRevision: 0,
      config: { defaults: {}, scopes: [], permissions: [] },
    }
    const release = registerChannelTaskDefaultsForm(panel.handle, form, () => action)
    let accepted = true
    form.addEventListener('submit', event => {
      accepted = consumeChannelTaskDefaultsSubmit(panel.handle, event, action)
      event.preventDefault()
    })
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
    expect(accepted).toBe(false)
    release()
    panel.close()
  } finally {
    dom.window.close()
  }
})
