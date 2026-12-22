import type { ChannelExternalRuntime } from './channel-external-records.js'

/** Candidate values; a particular ACP session must advertise and confirm the value. */
export const CHANNEL_CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ChannelClaudeEffort = typeof CHANNEL_CLAUDE_EFFORTS[number] | 'inherit'

export const CHANNEL_ACP_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const CHANNEL_DSH_EFFORTS = ['none', 'low', 'high', 'max'] as const
export type ChannelAcpEffort = typeof CHANNEL_ACP_EFFORTS[number] | 'inherit'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function channelClaudeEffort(value: unknown): value is ChannelClaudeEffort {
  return value === 'inherit'
    || typeof value === 'string' && (CHANNEL_CLAUDE_EFFORTS as readonly string[]).includes(value)
}

export function channelAcpEffort(value: unknown): value is ChannelAcpEffort {
  return value === 'inherit'
    || typeof value === 'string' && (CHANNEL_ACP_EFFORTS as readonly string[]).includes(value)
}

/** Set only an option advertised by this exact session and verify its returned configuration. */
export async function applyChannelAcpEffort(input: {
  runtime: ChannelExternalRuntime
  effort: ChannelAcpEffort | undefined
  options: unknown
  platformThoughtLevel?: boolean
  dshReasoningEffort?: boolean
  set(value: string): Promise<unknown>
}): Promise<unknown> {
  if (input.effort === undefined || input.runtime !== 'claude-code' && input.effort === 'inherit') return input.options
  const isClaude = input.runtime === 'claude-code'
  const isAgy = input.runtime === 'agy' && input.platformThoughtLevel
  const isDsh = input.runtime === 'dsh' && input.dshReasoningEffort
  if (
    (!isClaude && !isAgy && !isDsh)
    || (isClaude ? !channelClaudeEffort(input.effort) : !channelAcpEffort(input.effort))
  ) throw new Error('ACP_EFFORT_UNAVAILABLE')
  const configId = isAgy ? 'thought_level' : isDsh ? 'reasoning_effort' : 'effort'
  const desiredBase = input.effort === 'inherit' ? 'default' : input.effort
  const read = (options: unknown) => {
    if (!Array.isArray(options)) return undefined
    const matches = options.map(object).filter(option => option.id === configId && option.type === 'select')
    const selected = matches.length === 1 ? matches[0] : undefined
    if (!selected || typeof selected.currentValue !== 'string' || !Array.isArray(selected.options)) return undefined
    const optValues = selected.options.map(object)
    let target = desiredBase
    if (!optValues.some(option => option.value === target) && isDsh && desiredBase === 'none') {
      target = 'off'
    }
    const offered = optValues.filter(option => option.value === target)
    return offered.length === 1 ? { currentValue: selected.currentValue, target } : undefined
  }
  const current = read(input.options)
  if (current === undefined) throw new Error('ACP_EFFORT_NOT_ADVERTISED')
  const options = current.currentValue === current.target
    ? input.options
    : object(await input.set(current.target)).configOptions
  if (read(options)?.currentValue !== current.target) throw new Error('ACP_EFFORT_READBACK_MISMATCH')
  return options
}
