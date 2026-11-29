import React, { act } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { dom, root } from './helpers/host-react-form.js'

let ChannelTaskDefaultsPanel:
  typeof import('../packages/cli/src/renderer/manager/pages/ChannelTaskDefaultsPanel.js').ChannelTaskDefaultsPanel
beforeEach(async () => {
  ;({ ChannelTaskDefaultsPanel } = await import(
    '../packages/cli/src/renderer/manager/pages/ChannelTaskDefaultsPanel.js'
  ))
})

it('reflects another client changing the shared Channel runtime', async () => {
  let revision = 0, runtime = 'codex'
  const run = vi.fn(async (action: { kind: string }) => {
    if (action.kind === 'config') {
      return {
        status: 'applied' as const,
        task: { revision, config: { defaults: { runtime }, scopes: [], permissions: [] }, globalRuntime: 'codex' },
      }
    }
    return {
      status: 'applied' as const,
      task: {
        providers: [],
        runtimes: [{ id: 'codex', status: 'ok', providers: [] }, { id: 'agy', status: 'ok', providers: [] }],
        projects: [],
      },
    }
  })
  await act(async () => {
    root.render(<ChannelTaskDefaultsPanel run={run} locale="en" />)
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const runtimeControl = () => dom.window.document.querySelector('[data-config-path="defaults.runtime"]')!
  expect(dom.window.document.querySelector('[data-channel-task-form="defaults"]')).not.toBeNull()
  expect(runtimeControl().querySelector('input')?.value).toBe('Codex')
  runtime = 'agy'
  revision++
  await act(async () => await new Promise(resolve => setTimeout(resolve, 5_100)))
  expect(runtimeControl().querySelector('input')?.value).toBe('Antigravity')
})
