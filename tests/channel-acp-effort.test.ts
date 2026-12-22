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

it('sets advertised DSH reasoning_effort including none->off alias and rejects unflagged DSH', async () => {
  const dshOptions = (currentValue: string) => [{
    id: 'reasoning_effort',
    type: 'select',
    currentValue,
    options: [{ value: 'off' }, { value: 'low' }, { value: 'high' }, { value: 'max' }],
  }]
  const set = vi.fn(async (value: string) => ({ configOptions: dshOptions(value) }))
  expect(
    await applyChannelAcpEffort({
      runtime: 'dsh',
      dshReasoningEffort: true,
      effort: 'max',
      options: dshOptions('high'),
      set,
    }),
  ).toEqual(dshOptions('max'))
  expect(set).toHaveBeenCalledExactlyOnceWith('max')
  expect(
    await applyChannelAcpEffort({
      runtime: 'dsh',
      dshReasoningEffort: true,
      effort: 'none',
      options: dshOptions('high'),
      set,
    }),
  ).toEqual(dshOptions('off'))
  expect(set).toHaveBeenLastCalledWith('off')
  await expect(applyChannelAcpEffort({
    runtime: 'dsh',
    effort: 'high',
    options: dshOptions('low'),
    set,
  })).rejects.toThrow('ACP_EFFORT_UNAVAILABLE')
  await expect(applyChannelAcpEffort({
    runtime: 'dsh',
    dshReasoningEffort: true,
    effort: 'medium',
    options: dshOptions('low'),
    set,
  })).rejects.toThrow('ACP_EFFORT_NOT_ADVERTISED')
  await expect(applyChannelAcpEffort({
    runtime: 'dsh',
    dshReasoningEffort: true,
    effort: 'high',
    options: dshOptions('low'),
    set: async () => ({ configOptions: dshOptions('low') }),
  })).rejects.toThrow('ACP_EFFORT_READBACK_MISMATCH')
})
