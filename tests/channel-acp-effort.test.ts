import { expect, it, vi } from 'vitest'
import { applyChannelAcpEffort } from '../packages/cli/src/launcher/channel-acp-effort.js'

const options = (currentValue: string) => [{
  id: 'effort',
  type: 'select',
  currentValue,
  options: [{ value: 'default' }, { value: 'low' }, { value: 'high' }],
}]

it('sets only an advertised Claude effort and requires exact readback', async () => {
  const set = vi.fn(async (value: string) => ({ configOptions: options(value) }))
  expect(
    await applyChannelAcpEffort({
      runtime: 'claude-code',
      effort: 'high',
      options: options('default'),
      set,
    }),
  ).toEqual(options('high'))
  expect(set).toHaveBeenCalledExactlyOnceWith('high')
  await applyChannelAcpEffort({
    runtime: 'claude-code',
    effort: 'inherit',
    options: options('high'),
    set,
  })
  expect(set).toHaveBeenLastCalledWith('default')
  await expect(applyChannelAcpEffort({
    runtime: 'claude-code',
    effort: 'max',
    options: options('default'),
    set,
  })).rejects.toThrow('ACP_EFFORT_NOT_ADVERTISED')
  await expect(applyChannelAcpEffort({
    runtime: 'claude-code',
    effort: 'high',
    options: options('default'),
    set: async () => ({ configOptions: options('low') }),
  })).rejects.toThrow('ACP_EFFORT_READBACK_MISMATCH')
  await expect(applyChannelAcpEffort({
    runtime: 'agy',
    effort: 'high',
    options: options('default'),
    set,
  })).rejects.toThrow('ACP_EFFORT_UNAVAILABLE')
})
