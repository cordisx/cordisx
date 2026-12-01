import { parseChannelTaskPatch } from './channel-task-config.js'

/** Parse simple quoted arguments without shell expansion or command substitution. */
export function parseChannelRuntimeSwitchCommand(input: string) {
  const tokens: string[] = []
  let word = '', quote = '', escaped = false, started = false
  for (const char of input.trim()) {
    if (escaped) {
      word += char
      escaped = false
      started = true
      continue
    }
    if (char === '\\' && quote) {
      escaped = true
      continue
    }
    if (quote) {
      if (char === quote) quote = ''
      else word += char
      started = true
    } else if (char === '"' || char === "'") {
      quote = char
      started = true
    } else if (/\s/u.test(char)) {
      if (started) tokens.push(word)
      word = ''
      started = false
    } else {
      word += char
      started = true
    }
  }
  if (quote || escaped) throw new Error('INVALID_COMMAND_ARGUMENTS')
  if (started) tokens.push(word)
  const runtime = tokens.shift()
  const raw: Record<string, unknown> = { runtime }
  let sessionId: string | undefined
  for (let index = 0; index < tokens.length; index += 2) {
    const flag = tokens[index], value = tokens[index + 1]
    if (!value || value.startsWith('--')) throw new Error('INVALID_COMMAND_ARGUMENTS')
    if (flag === '--target' && !sessionId) sessionId = value
    else {
      const field = flag === '--model' ? 'model' : flag === '--provider'
        ? 'providerId'
        : flag === '--project'
        ? 'projectId'
        : flag === '--effort'
        ? 'effort'
        : flag === '--fast'
        ? 'fast'
        : undefined
      if (!field || raw[field] !== undefined) throw new Error('INVALID_COMMAND_ARGUMENTS')
      if (field === 'fast' && !['true', 'false'].includes(value)) throw new Error('INVALID_COMMAND_ARGUMENTS')
      raw[field] = field === 'fast' ? value === 'true' : value
    }
  }
  const selection = parseChannelTaskPatch(raw)
  if (!selection.runtime) throw new Error('RUNTIME_SWITCH_SELECTION_REQUIRED')
  return { selection, ...(sessionId ? { sessionId } : {}) }
}
