import React, { act } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { dom, root } from './helpers/host-react-form.js'

let ChatExecutionForm: typeof import('../packages/cli/src/renderer/chat-execution-form.js').ChatExecutionForm
beforeEach(async () => {
  ;({ ChatExecutionForm } = await import('../packages/cli/src/renderer/chat-execution-form.js'))
})

it.each(['zh-CN', 'en-US'] as const)(
  'shows the native readback as unconfirmed without requesting authorization in %s',
  async locale => {
    const initial = {
      contract: 'cordisx.chat-execution-readback/v1' as const,
      schemaVersion: 1 as const,
      profileId: 'synthetic',
      hostGeneration: 'synthetic',
      scope: 'chat' as const,
      revision: 1,
      settings: { execution: 'read-only' as const },
      application: 'unknown' as const,
      code: 'NATIVE_OBSERVATION_UNCONFIRMED',
    }
    const read = vi.fn(async () => initial), save = vi.fn(), onResult = vi.fn()
    await act(async () =>
      root.render(
        <ChatExecutionForm
          initial={initial}
          locale={locale}
          signal={new AbortController().signal}
          read={read}
          save={save}
          onResult={onResult}
        />,
      )
    )
    const status = dom.window.document.querySelector('.cxf-status')?.textContent ?? ''
    if (locale === 'zh-CN') {
      expect(status).toMatch(/(原生|状态).*(待|未确认)|(待|未确认).*(原生|回读)/u)
      expect(status).not.toMatch(/下一\s*turn\s*应用|再次授权|重新授权/u)
    } else {
      expect(status).toMatch(
        /(native|status).*(pending|await|unconfirm)|(?:pending|await|unconfirm).*(native|readback)/iu,
      )
      expect(status).not.toMatch(/applies on the next turn|authori[sz]e again/iu)
    }
    const controls = [...dom.window.document.querySelectorAll<HTMLInputElement>('[data-config-path="execution"] input')]
    expect(controls.length).toBeGreaterThan(0)
    expect(controls.some(input => !input.disabled)).toBe(true)
    expect(read).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(onResult).not.toHaveBeenCalled()
  },
)
