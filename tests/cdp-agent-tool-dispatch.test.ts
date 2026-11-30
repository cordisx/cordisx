import { expect, it, vi } from 'vitest'
import { cdpAgentToolDispatch } from '../packages/cli/src/launcher/cdp-agent-tool-dispatch.js'

it('routes tool callbacks to the owning renderer and rejects late or invalid results', async () => {
  let closed = false
  const send = vi.fn(async () => ({ result: { value: { status: 'accepted' } } }))
  const dispatch = cdpAgentToolDispatch({ send } as never, 7, () => closed)
  expect(await dispatch({ action: 'validate', registrationId: 'tool' })).toEqual({ status: 'accepted' })
  expect(send).toHaveBeenCalledWith(
    'Runtime.evaluate',
    expect.objectContaining({
      contextId: 7,
      awaitPromise: true,
      returnByValue: true,
    }),
    25_000,
  )
  closed = true
  await expect(dispatch({ action: 'validate' })).rejects.toThrow('closed')
  expect(send).toHaveBeenCalledOnce()
  await expect(cdpAgentToolDispatch({ send } as never, undefined, () => false)({})).rejects.toThrow('context')
  const late = cdpAgentToolDispatch(
    {
      send: async () => {
        closed = true
        return { result: { value: true } }
      },
    } as never,
    7,
    () => closed,
  )
  closed = false
  await expect(late({ action: 'invoke' })).rejects.toThrow('unavailable')
})
