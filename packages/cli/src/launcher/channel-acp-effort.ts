import type { ChannelExternalRuntime } from './channel-external-records.js'

/** Candidate values; a particular ACP session must advertise and confirm the value. */
export const CHANNEL_CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ChannelClaudeEffort = typeof CHANNEL_CLAUDE_EFFORTS[number] | 'inherit'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function channelClaudeEffort(value: unknown): value is ChannelClaudeEffort {
  return value === 'inherit'
    || typeof value === 'string' && (CHANNEL_CLAUDE_EFFORTS as readonly string[]).includes(value)
}

/** Set only an option advertised by this exact session and verify its returned configuration. */
export async function applyChannelAcpEffort(input: {
  runtime: ChannelExternalRuntime
  effort: ChannelClaudeEffort | undefined
  options: unknown
  platformThoughtLevel?: boolean
  set(value: string): Promise<unknown>
}): Promise<unknown> {
  if (input.effort === undefined || input.runtime !== 'claude-code' && input.effort === 'inherit') return input.options
  if (
    (input.runtime !== 'claude-code' && !(input.runtime === 'agy' && input.platformThoughtLevel))
    || !channelClaudeEffort(input.effort)
  ) throw new Error('ACP_EFFORT_UNAVAILABLE')
  const desired = input.effort === 'inherit' ? 'default' : input.effort
  const read = (options: unknown) => {
    if (!Array.isArray(options)) return undefined
    const matches = options.map(object).filter(option =>
      option.id === (input.platformThoughtLevel ? 'thought_level' : 'effort') && option.type === 'select'
    )
    const selected = matches.length === 1 ? matches[0] : undefined
    if (!selected || typeof selected.currentValue !== 'string' || !Array.isArray(selected.options)) return undefined
    const offered = selected.options.map(object).filter(option => option.value === desired)
    return offered.length === 1 ? selected.currentValue : undefined
  }
  const current = read(input.options)
  if (current === undefined) throw new Error('ACP_EFFORT_NOT_ADVERTISED')
  const options = current === desired ? input.options : object(await input.set(desired)).configOptions
  if (read(options) !== desired) throw new Error('ACP_EFFORT_READBACK_MISMATCH')
  return options
}
