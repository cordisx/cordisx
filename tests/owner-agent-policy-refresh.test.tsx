import React, { act } from 'react'
import { expect, it, vi } from 'vitest'
import { root } from './helpers/host-react-form.js'
import { useOwnerAgentPolicyRefresh } from '../packages/cli/src/renderer/manager/model/owner-agent-policy-refresh.js'

it('refreshes owner Session targets while the Web settings view is open', async () => {
  vi.useFakeTimers()
  let sessionIds = ['first']
  const query = vi.fn(async () => ({
    ownerAgentPolicySessions: [{ pluginId: 'plugin', moduleGeneration: 'gen', sessionIds }],
  }))
  const observe = vi.fn()
  const binding = { query } as never
  const model = { observeOwnerAgentPolicySessions: observe } as never
  const View = ({ enabled }: { enabled: boolean }) => {
    useOwnerAgentPolicyRefresh(model, binding, enabled)
    return null
  }
  try {
    await act(async () => {
      root.render(<View enabled />)
    })
    expect(observe).toHaveBeenLastCalledWith([{ pluginId: 'plugin', moduleGeneration: 'gen', sessionIds: ['first'] }])
    sessionIds = ['first', 'second']
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(observe).toHaveBeenLastCalledWith([{
      pluginId: 'plugin',
      moduleGeneration: 'gen',
      sessionIds: ['first', 'second'],
    }])
    await act(async () => {
      root.render(<View enabled={false} />)
    })
    const count = query.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(query).toHaveBeenCalledTimes(count)
  } finally {
    vi.useRealTimers()
  }
})
