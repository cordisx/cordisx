const DEFAULT_MAX_TOOL_ARGS_CHARS = 16 * 1024
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 16 * 1024

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function clampPayloadText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n… [truncated, ${text.length} chars total]`
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return undefined
  }
}

function joinTextBlocks(blocks: readonly string[]): string | undefined {
  let out = ''
  for (const part of blocks) {
    if (!part) continue
    if (out.length === 0) {
      out = part
    } else if (out.endsWith('\n') || part.startsWith('\n')) {
      out += part
    } else {
      out += `\n${part}`
    }
  }
  const trimmed = out.trimEnd()
  return trimmed.trim().length > 0 ? trimmed : undefined
}

function extractTextFromContentArray(items: readonly unknown[]): string | undefined {
  const parts: string[] = []
  let foundTextBlock = false
  for (const raw of items) {
    if (typeof raw === 'string') {
      parts.push(raw)
      foundTextBlock = true
      continue
    }
    const obj = asRecord(raw)
    if (!obj) continue
    const blockType = typeof obj.type === 'string' ? obj.type.toLowerCase() : undefined
    if (
      typeof obj.text === 'string'
      && (blockType === undefined || blockType === 'text' || blockType === 'input_text' || blockType === 'output_text')
    ) {
      parts.push(obj.text)
      foundTextBlock = true
    } else if (typeof obj.content === 'string' && blockType === 'text') {
      parts.push(obj.content)
      foundTextBlock = true
    }
  }
  if (!foundTextBlock) return undefined
  return joinTextBlocks(parts)
}

/**
 * Format raw tool-call arguments/input without redacting commands, paths, or parameters.
 * Bounded only by a generous payload-size safety cap so huge binary/multi-MB dumps do not exhaust RPC limits.
 */
export function formatToolArguments(
  rawArgs: unknown,
  maxChars = DEFAULT_MAX_TOOL_ARGS_CHARS,
): string | undefined {
  if (rawArgs === undefined || rawArgs === null) return undefined
  let formatted: string | undefined
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) return undefined
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}'))
      || (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed !== null && typeof parsed === 'object') {
          if (!Array.isArray(parsed) && Object.keys(parsed).length === 0) return undefined
          if (Array.isArray(parsed) && parsed.length === 0) return undefined
          formatted = safeJsonStringify(parsed) ?? rawArgs.trimEnd()
        } else {
          formatted = rawArgs.trimEnd()
        }
      } catch {
        formatted = rawArgs.trimEnd()
      }
    } else {
      formatted = rawArgs.trimEnd()
    }
  } else if (Array.isArray(rawArgs)) {
    if (rawArgs.length === 0) return undefined
    formatted = safeJsonStringify(rawArgs)
  } else if (typeof rawArgs === 'object') {
    if (Object.keys(rawArgs).length === 0) return undefined
    formatted = safeJsonStringify(rawArgs)
  } else {
    const str = String(rawArgs).trim()
    formatted = str.length > 0 ? str : undefined
  }
  if (!formatted) return undefined
  return clampPayloadText(formatted, maxChars)
}

/**
 * Extract unredacted tool execution output from plain strings, Codex/Claude content block arrays,
 * or structured MCP tool results.
 */
export function extractToolOutputText(
  rawOutput: unknown,
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS,
): string | undefined {
  if (rawOutput === undefined || rawOutput === null) return undefined
  let formatted: string | undefined
  if (typeof rawOutput === 'string') {
    const trimmed = rawOutput.trimEnd()
    if (!trimmed.trim()) return undefined
    formatted = trimmed
  } else if (Array.isArray(rawOutput)) {
    if (rawOutput.length === 0) return undefined
    formatted = extractTextFromContentArray(rawOutput) ?? safeJsonStringify(rawOutput)
  } else if (typeof rawOutput === 'object') {
    const obj = rawOutput as Record<string, unknown>
    if (Object.keys(obj).length === 0) return undefined
    const parts: string[] = []
    if (Array.isArray(obj.content)) {
      const contentText = extractTextFromContentArray(obj.content)
      if (contentText) parts.push(contentText)
    } else if (typeof obj.content === 'string' && obj.content.trim()) {
      parts.push(obj.content.trimEnd())
    } else if (Array.isArray(obj.contentItems)) {
      const contentText = extractTextFromContentArray(obj.contentItems)
      if (contentText) parts.push(contentText)
    }
    if (obj.structuredContent !== undefined) {
      const structured = safeJsonStringify(obj.structuredContent)
      if (structured && !parts.includes(structured)) parts.push(structured)
    }
    if (parts.length > 0) {
      formatted = parts.join('\n')
    } else if (typeof obj.text === 'string' && obj.text.trim() && Object.keys(obj).length <= 2) {
      formatted = obj.text.trimEnd()
    } else {
      formatted = safeJsonStringify(obj)
    }
  } else {
    const str = String(rawOutput).trim()
    formatted = str.length > 0 ? str : undefined
  }
  if (!formatted) return undefined
  return clampPayloadText(formatted, maxChars)
}

/**
 * Combine unredacted tool arguments and tool output into a clean structured text payload
 * compatible with both chat tool step cards and Trace Waterfall payload/response splitting.
 */
export function formatToolCallText(input: {
  readonly arguments?: unknown
  readonly output?: unknown
  readonly maxArgsChars?: number
  readonly maxOutputChars?: number
}): string | undefined {
  const argsText = formatToolArguments(input.arguments, input.maxArgsChars)
  const outputText = extractToolOutputText(input.output, input.maxOutputChars)
  if (argsText && outputText) return `${argsText}\n\noutput:\n${outputText}`
  if (argsText) return argsText
  if (outputText) return `output:\n${outputText}`
  return undefined
}

/**
 * Attach an unredacted tool output (from a subsequent `function_call_output`, `custom_tool_call_output`,
 * or Claude `tool_result` record) to an existing projected tool item's text.
 */
export function appendToolCallOutput(
  existingText: string | undefined,
  toolName: string,
  rawOutput: unknown,
  maxOutputChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS,
): string | undefined {
  const outputText = extractToolOutputText(rawOutput, maxOutputChars)
  if (!outputText) return existingText
  if (!existingText || existingText === toolName) return `output:\n${outputText}`
  if (existingText.startsWith('output:\n') || existingText.includes('\n\noutput:\n')) {
    return `${existingText}\n${outputText}`
  }
  return `${existingText}\n\noutput:\n${outputText}`
}
