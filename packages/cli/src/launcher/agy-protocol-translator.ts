import { randomUUID } from 'node:crypto'

export {
  chatCompletionsToGeminiRequest,
  chatCompletionToGeminiResponse,
  createChatToGeminiSseTranslator,
  createGeminiToChatSseTranslator,
  geminiRequestToChatCompletions,
  geminiResponseToChatCompletion,
} from './agy-protocol-genai.js'

export interface OpenAiToolCall {
  readonly id: string
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly arguments: string
  }
}

export interface OpenAiChatMessage {
  readonly role: string
  readonly content?: unknown
  readonly name?: string
  readonly tool_calls?: readonly OpenAiToolCall[]
  readonly tool_call_id?: string
}

export interface OpenAiChatCompletionRequest {
  readonly model: string
  readonly messages: readonly OpenAiChatMessage[]
  readonly stream?: boolean
  readonly tools?: readonly Record<string, unknown>[]
  readonly tool_choice?: unknown
  readonly temperature?: number
  readonly top_p?: number
  readonly max_tokens?: number
  readonly max_completion_tokens?: number
  readonly reasoning_effort?: string
  readonly [key: string]: unknown
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content)
  return content
    .map(part => {
      if (typeof part === 'string') return part
      const obj = asRecord(part)
      if (obj?.type === 'text' && typeof obj.text === 'string') return obj.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/** Convert OpenAI Chat Completions request body into OpenAI Responses API (`/v1/responses`) body. */
export function chatCompletionsToResponsesRequest(
  request: OpenAiChatCompletionRequest,
  targetModel: string,
): Record<string, unknown> {
  const instructions: string[] = []
  const input: Record<string, unknown>[] = []

  for (const message of request.messages ?? []) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = extractTextContent(message.content)
      if (text) instructions.push(text)
      continue
    }
    if (message.role === 'user') {
      if (Array.isArray(message.content)) {
        const parts: Record<string, unknown>[] = []
        for (const item of message.content) {
          const obj = asRecord(item)
          if (obj?.type === 'text' && typeof obj.text === 'string') {
            parts.push({ type: 'input_text', text: obj.text })
          } else if (obj?.type === 'image_url') {
            const imageUrlObj = asRecord(obj.image_url)
            const url = typeof obj.image_url === 'string'
              ? obj.image_url
              : typeof imageUrlObj?.url === 'string'
              ? imageUrlObj.url
              : undefined
            if (url) parts.push({ type: 'input_image', image_url: url })
          }
        }
        input.push({
          type: 'message',
          role: 'user',
          content: parts.length > 0 ? parts : [{ type: 'input_text', text: extractTextContent(message.content) }],
        })
      } else {
        input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: extractTextContent(message.content) }],
        })
      }
      continue
    }
    if (message.role === 'assistant') {
      const text = extractTextContent(message.content)
      if (text) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text }],
        })
      }
      for (const toolCall of message.tool_calls ?? []) {
        if (toolCall?.function?.name) {
          input.push({
            type: 'function_call',
            call_id: toolCall.id || `call_${randomUUID().slice(0, 12)}`,
            name: toolCall.function.name,
            arguments: typeof toolCall.function.arguments === 'string'
              ? toolCall.function.arguments
              : JSON.stringify(toolCall.function.arguments ?? {}),
          })
        }
      }
      continue
    }
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id ?? 'call_unknown',
        output: extractTextContent(message.content),
      })
    }
  }

  const tools = Array.isArray(request.tools)
    ? request.tools.flatMap(tool => {
      const fn = asRecord(tool.function)
      if (tool.type === 'function' && fn && typeof fn.name === 'string') {
        return [{
          type: 'function',
          name: fn.name,
          ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
          parameters: asRecord(fn.parameters) ?? { type: 'object', properties: {} },
          ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
        }]
      }
      return []
    })
    : undefined

  let toolChoice: unknown = request.tool_choice
  const tcObj = asRecord(request.tool_choice)
  if (tcObj?.type === 'function' && asRecord(tcObj.function)?.name) {
    toolChoice = { type: 'function', name: asRecord(tcObj.function)!.name }
  }

  const maxOutputTokens = request.max_completion_tokens ?? request.max_tokens
  return {
    model: targetModel,
    ...(instructions.length > 0 ? { instructions: instructions.join('\n\n') } : {}),
    input: input.length > 0 ? input : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '' }] }],
    stream: Boolean(request.stream),
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(typeof request.temperature === 'number' ? { temperature: request.temperature } : {}),
    ...(typeof request.top_p === 'number' ? { top_p: request.top_p } : {}),
    ...(typeof maxOutputTokens === 'number' ? { max_output_tokens: maxOutputTokens } : {}),
    ...(typeof request.reasoning_effort === 'string'
      ? { reasoning: { effort: request.reasoning_effort } }
      : {}),
  }
}

/** Convert a non-streaming OpenAI Responses API JSON object into an OpenAI Chat Completion JSON object. */
export function responsesObjectToChatCompletion(
  response: Record<string, unknown>,
  requestedModel: string,
): Record<string, unknown> {
  const id = typeof response.id === 'string' ? response.id : `chatcmpl-${randomUUID()}`
  const created = typeof response.created_at === 'number'
    ? Math.floor(response.created_at)
    : Math.floor(Date.now() / 1000)
  const textParts: string[] = []
  const toolCalls: OpenAiToolCall[] = []

  const output = Array.isArray(response.output) ? response.output : []
  for (const item of output) {
    const obj = asRecord(item)
    if (!obj) continue
    if (obj.type === 'message' && Array.isArray(obj.content)) {
      for (const part of obj.content) {
        const partObj = asRecord(part)
        if ((partObj?.type === 'output_text' || partObj?.type === 'text') && typeof partObj.text === 'string') {
          textParts.push(partObj.text)
        }
      }
    } else if (obj.type === 'function_call' && typeof obj.name === 'string') {
      toolCalls.push({
        id: typeof obj.call_id === 'string'
          ? obj.call_id
          : typeof obj.id === 'string'
          ? obj.id
          : `call_${randomUUID().slice(0, 12)}`,
        type: 'function',
        function: {
          name: obj.name,
          arguments: typeof obj.arguments === 'string' ? obj.arguments : JSON.stringify(obj.arguments ?? {}),
        },
      })
    }
  }
  if (textParts.length === 0 && typeof response.output_text === 'string' && response.output_text) {
    textParts.push(response.output_text)
  }

  const usageObj = asRecord(response.usage)
  const promptTokens = typeof usageObj?.input_tokens === 'number' ? usageObj.input_tokens : 0
  const completionTokens = typeof usageObj?.output_tokens === 'number' ? usageObj.output_tokens : 0

  return {
    id,
    object: 'chat.completion',
    created,
    model: requestedModel,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  }
}

/** Stateful streaming translator from OpenAI Responses SSE events to OpenAI Chat Completions SSE chunks. */
export function createResponsesToChatSseTranslator(requestedModel: string): {
  pushChunk(chunk: string): readonly string[]
  flush(): readonly string[]
} {
  const completionId = `chatcmpl-${randomUUID().replaceAll('-', '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  let buffer = ''
  let sentRole = false
  let finished = false
  let nextToolIndex = 0
  const itemToToolIndex = new Map<string, number>()

  const formatChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    usage?: Record<string, unknown>,
  ) =>
    `data: ${
      JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: requestedModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(usage ? { usage } : {}),
      })
    }\n\n`

  const processEventBlock = (block: string): string[] => {
    if (finished) return []
    const out: string[] = []
    let eventName = ''
    const dataLines: string[] = []
    for (const rawLine of block.split(/\r?\n/u)) {
      if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim()
      else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart())
    }
    const rawData = dataLines.join('\n').trim()
    if (!rawData) return out
    if (rawData === '[DONE]') {
      finished = true
      out.push(formatChunk({}, itemToToolIndex.size > 0 ? 'tool_calls' : 'stop'))
      out.push('data: [DONE]\n\n')
      return out
    }
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = asRecord(JSON.parse(rawData))
    } catch {
      return out
    }
    if (!parsed) return out
    const type = typeof parsed.type === 'string' ? parsed.type : eventName

    if (!sentRole) {
      sentRole = true
      out.push(formatChunk({ role: 'assistant' }))
    }

    if (type === 'response.output_text.delta' && typeof parsed.delta === 'string' && parsed.delta.length > 0) {
      out.push(formatChunk({ content: parsed.delta }))
    } else if (type === 'response.output_item.added') {
      const item = asRecord(parsed.item)
      if (item?.type === 'function_call' && typeof item.name === 'string') {
        const key = typeof item.id === 'string'
          ? item.id
          : typeof item.call_id === 'string'
          ? item.call_id
          : String(nextToolIndex)
        const toolIndex = nextToolIndex++
        itemToToolIndex.set(key, toolIndex)
        const callId = typeof item.call_id === 'string' ? item.call_id : key
        out.push(formatChunk({
          tool_calls: [{
            index: toolIndex,
            id: callId,
            type: 'function',
            function: {
              name: item.name,
              arguments: typeof item.arguments === 'string' ? item.arguments : '',
            },
          }],
        }))
      }
    } else if (type === 'response.function_call_arguments.delta' && typeof parsed.delta === 'string') {
      const itemId = typeof parsed.item_id === 'string' ? parsed.item_id : ''
      const index = itemToToolIndex.get(itemId) ?? Math.max(0, nextToolIndex - 1)
      out.push(formatChunk({
        tool_calls: [{
          index,
          function: { arguments: parsed.delta },
        }],
      }))
    } else if (type === 'response.completed' || type === 'response.done') {
      const resp = asRecord(parsed.response)
      if (resp && nextToolIndex === 0 && Array.isArray(resp.output)) {
        for (const rawItem of resp.output) {
          const item = asRecord(rawItem)
          if (item?.type === 'function_call' && typeof item.name === 'string') {
            const toolIndex = nextToolIndex++
            itemToToolIndex.set(String(toolIndex), toolIndex)
            out.push(formatChunk({
              tool_calls: [{
                index: toolIndex,
                id: typeof item.call_id === 'string' ? item.call_id : `call_${toolIndex}`,
                type: 'function',
                function: {
                  name: item.name,
                  arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
                },
              }],
            }))
          }
        }
      }
      const usageObj = asRecord(resp?.usage)
      const usage = usageObj
        ? {
          prompt_tokens: typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : 0,
          completion_tokens: typeof usageObj.output_tokens === 'number' ? usageObj.output_tokens : 0,
          total_tokens: (typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : 0)
            + (typeof usageObj.output_tokens === 'number' ? usageObj.output_tokens : 0),
        }
        : undefined
      finished = true
      out.push(formatChunk({}, itemToToolIndex.size > 0 ? 'tool_calls' : 'stop', usage))
      out.push('data: [DONE]\n\n')
    } else if (type === 'error' || type === 'response.failed') {
      const errObj = asRecord(parsed.error) ?? asRecord(asRecord(parsed.response)?.error)
      const message = typeof errObj?.message === 'string' ? errObj.message : 'Upstream Responses stream failed'
      finished = true
      out.push(`data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`)
      out.push('data: [DONE]\n\n')
    }
    return out
  }

  return {
    pushChunk(chunk: string) {
      buffer += chunk
      const frames: string[] = []
      let boundary = buffer.indexOf('\n\n')
      let crlfBoundary = buffer.indexOf('\r\n\r\n')
      while (boundary >= 0 || crlfBoundary >= 0) {
        const useCrlf = crlfBoundary >= 0 && (boundary < 0 || crlfBoundary < boundary)
        const idx = useCrlf ? crlfBoundary : boundary
        const sepLen = useCrlf ? 4 : 2
        const block = buffer.slice(0, idx)
        buffer = buffer.slice(idx + sepLen)
        frames.push(...processEventBlock(block))
        boundary = buffer.indexOf('\n\n')
        crlfBoundary = buffer.indexOf('\r\n\r\n')
      }
      return frames
    },
    flush() {
      const frames: string[] = []
      if (buffer.trim()) {
        frames.push(...processEventBlock(buffer))
        buffer = ''
      }
      if (!finished) {
        finished = true
        if (!sentRole) frames.push(formatChunk({ role: 'assistant' }))
        frames.push(formatChunk({}, itemToToolIndex.size > 0 ? 'tool_calls' : 'stop'))
        frames.push('data: [DONE]\n\n')
      }
      return frames
    },
  }
}

/** Convert OpenAI Chat Completions request into Anthropic Messages (`/v1/messages`) request. */
export function chatCompletionsToAnthropicRequest(
  request: OpenAiChatCompletionRequest,
  targetModel: string,
): Record<string, unknown> {
  const systemParts: string[] = []
  const messages: { role: 'user' | 'assistant'; content: Record<string, unknown>[] }[] = []

  const pushMessage = (role: 'user' | 'assistant', blocks: Record<string, unknown>[]) => {
    if (blocks.length === 0) return
    const prev = messages.at(-1)
    if (prev && prev.role === role) prev.content.push(...blocks)
    else messages.push({ role, content: blocks })
  }

  for (const message of request.messages ?? []) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = extractTextContent(message.content)
      if (text) systemParts.push(text)
      continue
    }
    if (message.role === 'user') {
      pushMessage('user', [{ type: 'text', text: extractTextContent(message.content) || ' ' }])
      continue
    }
    if (message.role === 'assistant') {
      const blocks: Record<string, unknown>[] = []
      const text = extractTextContent(message.content)
      if (text) blocks.push({ type: 'text', text })
      for (const tc of message.tool_calls ?? []) {
        if (tc?.function?.name) {
          let parsedArgs: Record<string, unknown> = {}
          try {
            parsedArgs = asRecord(JSON.parse(tc.function.arguments || '{}')) ?? {}
          } catch { /* Empty object fallback. */ }
          blocks.push({
            type: 'tool_use',
            id: tc.id || `toolu_${randomUUID().slice(0, 12)}`,
            name: tc.function.name,
            input: parsedArgs,
          })
        }
      }
      pushMessage('assistant', blocks)
      continue
    }
    if (message.role === 'tool') {
      pushMessage('user', [{
        type: 'tool_result',
        tool_use_id: message.tool_call_id ?? 'toolu_unknown',
        content: extractTextContent(message.content),
      }])
    }
  }

  const tools = Array.isArray(request.tools)
    ? request.tools.flatMap(tool => {
      const fn = asRecord(tool.function)
      if (tool.type === 'function' && fn && typeof fn.name === 'string') {
        return [{
          name: fn.name,
          ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
          input_schema: asRecord(fn.parameters) ?? { type: 'object', properties: {} },
        }]
      }
      return []
    })
    : undefined

  const anthropicEffort = typeof request.reasoning_effort === 'string'
    ? ({ low: 'low', medium: 'medium', high: 'high', xhigh: 'max', max: 'max' } as const)[
      request.reasoning_effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    ]
    : undefined

  return {
    model: targetModel,
    max_tokens: request.max_completion_tokens ?? request.max_tokens ?? 8192,
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    messages: messages.length > 0 ? messages : [{ role: 'user', content: [{ type: 'text', text: ' ' }] }],
    stream: Boolean(request.stream),
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(typeof request.temperature === 'number' ? { temperature: request.temperature } : {}),
    ...(anthropicEffort ? { output_config: { effort: anthropicEffort } } : {}),
  }
}

export function anthropicResponseToChatCompletion(
  anthropic: Record<string, unknown>,
  requestedModel: string,
): Record<string, unknown> {
  const blocks = Array.isArray(anthropic.content) ? anthropic.content : []
  const texts: string[] = []
  const toolCalls: OpenAiToolCall[] = []

  for (const rawBlock of blocks) {
    const block = asRecord(rawBlock)
    if (!block) continue
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    else if (block.type === 'tool_use' && typeof block.name === 'string') {
      toolCalls.push({
        id: typeof block.id === 'string' ? block.id : `call_${randomUUID().slice(0, 12)}`,
        type: 'function',
        function: {
          name: block.name,
          arguments: JSON.stringify(asRecord(block.input) ?? {}),
        },
      })
    }
  }

  const usage = asRecord(anthropic.usage)
  const promptTokens = typeof usage?.input_tokens === 'number' ? usage.input_tokens : 0
  const completionTokens = typeof usage?.output_tokens === 'number' ? usage.output_tokens : 0

  return {
    id: typeof anthropic.id === 'string' ? anthropic.id : `chatcmpl-${randomUUID().slice(0, 16)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: texts.length > 0 ? texts.join('') : toolCalls.length > 0 ? null : '',
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  }
}

export function createAnthropicToChatSseTranslator(requestedModel: string): {
  pushChunk(chunk: string): readonly string[]
  flush(): readonly string[]
} {
  const completionId = `chatcmpl-${randomUUID().replaceAll('-', '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  let buffer = ''
  let sentRole = false
  let finished = false
  let toolCount = 0
  const blockToToolIndex = new Map<number, number>()

  const formatChunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    `data: ${
      JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: requestedModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })
    }\n\n`

  const processBlock = (block: string): string[] => {
    if (finished) return []
    const out: string[] = []
    const dataLines = block
      .split(/\r?\n/u)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
    const raw = dataLines.join('\n').trim()
    if (!raw) return out
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = asRecord(JSON.parse(raw))
    } catch {
      return out
    }
    if (!parsed) return out
    if (!sentRole) {
      sentRole = true
      out.push(formatChunk({ role: 'assistant' }))
    }
    if (parsed.type === 'content_block_start') {
      const cb = asRecord(parsed.content_block)
      if (cb?.type === 'tool_use' && typeof cb.name === 'string') {
        const idx = toolCount++
        if (typeof parsed.index === 'number') blockToToolIndex.set(parsed.index, idx)
        out.push(formatChunk({
          tool_calls: [{
            index: idx,
            id: typeof cb.id === 'string' ? cb.id : `call_${idx}`,
            type: 'function',
            function: { name: cb.name, arguments: '' },
          }],
        }))
      }
    } else if (parsed.type === 'content_block_delta') {
      const delta = asRecord(parsed.delta)
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        out.push(formatChunk({ content: delta.text }))
      } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const idx = (typeof parsed.index === 'number' ? blockToToolIndex.get(parsed.index) : undefined)
          ?? Math.max(0, toolCount - 1)
        out.push(formatChunk({
          tool_calls: [{ index: idx, function: { arguments: delta.partial_json } }],
        }))
      }
    } else if (parsed.type === 'message_stop') {
      finished = true
      out.push(formatChunk({}, toolCount > 0 ? 'tool_calls' : 'stop'))
      out.push('data: [DONE]\n\n')
    }
    return out
  }

  return {
    pushChunk(chunk: string) {
      buffer += chunk
      const frames: string[] = []
      let boundary = buffer.indexOf('\n\n')
      let crlfBoundary = buffer.indexOf('\r\n\r\n')
      while (boundary >= 0 || crlfBoundary >= 0) {
        const useCrlf = crlfBoundary >= 0 && (boundary < 0 || crlfBoundary < boundary)
        const idx = useCrlf ? crlfBoundary : boundary
        const sepLen = useCrlf ? 4 : 2
        const block = buffer.slice(0, idx)
        buffer = buffer.slice(idx + sepLen)
        frames.push(...processBlock(block))
        boundary = buffer.indexOf('\n\n')
        crlfBoundary = buffer.indexOf('\r\n\r\n')
      }
      return frames
    },
    flush() {
      const frames: string[] = []
      if (buffer.trim()) {
        frames.push(...processBlock(buffer))
        buffer = ''
      }
      if (!finished) {
        finished = true
        if (!sentRole) frames.push(formatChunk({ role: 'assistant' }))
        frames.push(formatChunk({}, toolCount > 0 ? 'tool_calls' : 'stop'))
        frames.push('data: [DONE]\n\n')
      }
      return frames
    },
  }
}
