import { randomUUID } from 'node:crypto'
import type { OpenAiChatCompletionRequest, OpenAiChatMessage, OpenAiToolCall } from './agy-protocol-translator.js'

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

/** Convert OpenAI Chat Completions request into Google Generative AI (`genai`) `GenerateContentRequest`. */
export function chatCompletionsToGeminiRequest(request: OpenAiChatCompletionRequest): Record<string, unknown> {
  const systemParts: { text: string }[] = []
  const contents: { role: 'user' | 'model'; parts: Record<string, unknown>[] }[] = []
  const toolNameByCallId = new Map<string, string>()

  const pushParts = (role: 'user' | 'model', parts: Record<string, unknown>[]) => {
    if (parts.length === 0) return
    const prev = contents.at(-1)
    if (prev && prev.role === role) prev.parts.push(...parts)
    else contents.push({ role, parts })
  }

  for (const message of request.messages ?? []) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = extractTextContent(message.content)
      if (text) systemParts.push({ text })
      continue
    }
    if (message.role === 'user') {
      pushParts('user', [{ text: extractTextContent(message.content) }])
      continue
    }
    if (message.role === 'assistant') {
      const parts: Record<string, unknown>[] = []
      const text = extractTextContent(message.content)
      if (text) parts.push({ text })
      for (const tc of message.tool_calls ?? []) {
        if (tc?.function?.name) {
          toolNameByCallId.set(tc.id, tc.function.name)
          let args: Record<string, unknown> = {}
          try {
            args = asRecord(JSON.parse(tc.function.arguments || '{}')) ?? {}
          } catch { /* Keep empty object if malformed JSON. */ }
          parts.push({ functionCall: { name: tc.function.name, args } })
        }
      }
      pushParts('model', parts)
      continue
    }
    if (message.role === 'tool') {
      const name = (message.tool_call_id ? toolNameByCallId.get(message.tool_call_id) : undefined)
        ?? message.name
        ?? 'tool_result'
      const raw = extractTextContent(message.content)
      let responseObj: Record<string, unknown>
      try {
        responseObj = asRecord(JSON.parse(raw)) ?? { result: raw }
      } catch {
        responseObj = { result: raw }
      }
      pushParts('user', [{ functionResponse: { name, response: responseObj } }])
    }
  }

  const functionDeclarations = Array.isArray(request.tools)
    ? request.tools.flatMap(tool => {
      const fn = asRecord(tool.function)
      if (tool.type === 'function' && fn && typeof fn.name === 'string') {
        return [{
          name: fn.name,
          ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
          ...(asRecord(fn.parameters) ? { parameters: fn.parameters } : {}),
        }]
      }
      return []
    })
    : []

  const maxOutputTokens = request.max_completion_tokens ?? request.max_tokens
  const generationConfig: Record<string, unknown> = {
    ...(typeof request.temperature === 'number' ? { temperature: request.temperature } : {}),
    ...(typeof request.top_p === 'number' ? { topP: request.top_p } : {}),
    ...(typeof maxOutputTokens === 'number' ? { maxOutputTokens } : {}),
  }

  return {
    ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
    contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: '' }] }],
    ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  }
}

export function geminiResponseToChatCompletion(
  gemini: Record<string, unknown>,
  requestedModel: string,
): Record<string, unknown> {
  const candidates = Array.isArray(gemini.candidates) ? gemini.candidates : []
  const first = asRecord(candidates[0])
  const content = asRecord(first?.content)
  const parts = Array.isArray(content?.parts) ? content.parts : []
  const texts: string[] = []
  const toolCalls: OpenAiToolCall[] = []

  for (const rawPart of parts) {
    const part = asRecord(rawPart)
    if (!part) continue
    if (typeof part.text === 'string' && !part.thought) texts.push(part.text)
    const fnCall = asRecord(part.functionCall)
    if (fnCall && typeof fnCall.name === 'string') {
      toolCalls.push({
        id: `call_${randomUUID().slice(0, 12)}`,
        type: 'function',
        function: {
          name: fnCall.name,
          arguments: JSON.stringify(asRecord(fnCall.args) ?? {}),
        },
      })
    }
  }

  const usage = asRecord(gemini.usageMetadata)
  const promptTokens = typeof usage?.promptTokenCount === 'number' ? usage.promptTokenCount : 0
  const completionTokens = typeof usage?.candidatesTokenCount === 'number' ? usage.candidatesTokenCount : 0

  return {
    id: `chatcmpl-${randomUUID().replaceAll('-', '').slice(0, 24)}`,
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

export function createGeminiToChatSseTranslator(requestedModel: string): {
  pushChunk(chunk: string): readonly string[]
  flush(): readonly string[]
} {
  const completionId = `chatcmpl-${randomUUID().replaceAll('-', '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  let buffer = ''
  let sentRole = false
  let finished = false
  let toolIndex = 0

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
    if (!raw || raw === '[DONE]') return out
    let gemini: Record<string, unknown> | undefined
    try {
      gemini = asRecord(JSON.parse(raw))
    } catch {
      return out
    }
    if (!gemini) return out
    if (!sentRole) {
      sentRole = true
      out.push(formatChunk({ role: 'assistant' }))
    }
    const candidates = Array.isArray(gemini.candidates) ? gemini.candidates : []
    const first = asRecord(candidates[0])
    const parts = Array.isArray(asRecord(first?.content)?.parts) ? (asRecord(first?.content)!.parts as unknown[]) : []
    for (const rawPart of parts) {
      const part = asRecord(rawPart)
      if (!part) continue
      if (typeof part.text === 'string' && part.text && !part.thought) {
        out.push(formatChunk({ content: part.text }))
      }
      const fnCall = asRecord(part.functionCall)
      if (fnCall && typeof fnCall.name === 'string') {
        const idx = toolIndex++
        out.push(formatChunk({
          tool_calls: [{
            index: idx,
            id: `call_${randomUUID().slice(0, 12)}`,
            type: 'function',
            function: {
              name: fnCall.name,
              arguments: JSON.stringify(asRecord(fnCall.args) ?? {}),
            },
          }],
        }))
      }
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
        frames.push(formatChunk({}, toolIndex > 0 ? 'tool_calls' : 'stop'))
        frames.push('data: [DONE]\n\n')
      }
      return frames
    },
  }
}

/** Convert inbound Gemini `GenerateContentRequest` into OpenAI Chat Completions request. */
export function geminiRequestToChatCompletions(
  gemini: Record<string, unknown>,
  model: string,
  stream: boolean,
): OpenAiChatCompletionRequest {
  const messages: OpenAiChatMessage[] = []
  const sys = asRecord(gemini.systemInstruction)
  if (Array.isArray(sys?.parts)) {
    const text = (sys.parts as unknown[])
      .map(p => asRecord(p)?.text)
      .filter((t): t is string => typeof t === 'string')
      .join('\n')
    if (text) messages.push({ role: 'system', content: text })
  }

  let callCounter = 0
  const pendingCallIdsByName = new Map<string, string[]>()

  for (const rawContent of Array.isArray(gemini.contents) ? gemini.contents : []) {
    const content = asRecord(rawContent)
    if (!content || !Array.isArray(content.parts)) continue
    const role = content.role === 'model' ? 'assistant' : 'user'
    const textParts: string[] = []
    const toolCalls: OpenAiToolCall[] = []

    for (const rawPart of content.parts) {
      const part = asRecord(rawPart)
      if (!part) continue
      if (typeof part.text === 'string') textParts.push(part.text)
      const fnCall = asRecord(part.functionCall)
      if (fnCall && typeof fnCall.name === 'string') {
        const id = `call_${++callCounter}`
        const queue = pendingCallIdsByName.get(fnCall.name) ?? []
        queue.push(id)
        pendingCallIdsByName.set(fnCall.name, queue)
        toolCalls.push({
          id,
          type: 'function',
          function: {
            name: fnCall.name,
            arguments: JSON.stringify(asRecord(fnCall.args) ?? {}),
          },
        })
      }
      const fnResp = asRecord(part.functionResponse)
      if (fnResp && typeof fnResp.name === 'string') {
        const queue = pendingCallIdsByName.get(fnResp.name)
        const callId = queue?.shift() ?? `call_${fnResp.name}`
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          name: fnResp.name,
          content: JSON.stringify(asRecord(fnResp.response) ?? {}),
        })
      }
    }
    if (role === 'assistant' && (textParts.length > 0 || toolCalls.length > 0)) {
      messages.push({
        role: 'assistant',
        content: textParts.join(''),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
    } else if (role === 'user' && textParts.length > 0) {
      messages.push({ role: 'user', content: textParts.join('') })
    }
  }

  const tools: Record<string, unknown>[] = []
  for (const rawTool of Array.isArray(gemini.tools) ? gemini.tools : []) {
    const toolObj = asRecord(rawTool)
    for (const rawDecl of Array.isArray(toolObj?.functionDeclarations) ? toolObj.functionDeclarations : []) {
      const decl = asRecord(rawDecl)
      if (decl && typeof decl.name === 'string') {
        tools.push({
          type: 'function',
          function: {
            name: decl.name,
            ...(typeof decl.description === 'string' ? { description: decl.description } : {}),
            parameters: asRecord(decl.parameters) ?? { type: 'object', properties: {} },
          },
        })
      }
    }
  }

  const genCfg = asRecord(gemini.generationConfig)
  return {
    model,
    messages: messages.length > 0 ? messages : [{ role: 'user', content: '' }],
    stream,
    ...(tools.length > 0 ? { tools } : {}),
    ...(typeof genCfg?.temperature === 'number' ? { temperature: genCfg.temperature } : {}),
    ...(typeof genCfg?.maxOutputTokens === 'number' ? { max_tokens: genCfg.maxOutputTokens } : {}),
  }
}

export function chatCompletionToGeminiResponse(completion: Record<string, unknown>): Record<string, unknown> {
  const choices = Array.isArray(completion.choices) ? completion.choices : []
  const first = asRecord(choices[0])
  const message = asRecord(first?.message)
  const parts: Record<string, unknown>[] = []
  if (typeof message?.content === 'string' && message.content.length > 0) {
    parts.push({ text: message.content })
  }
  for (const rawTc of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
    const tc = asRecord(rawTc)
    const fn = asRecord(tc?.function)
    if (fn && typeof fn.name === 'string') {
      let args: Record<string, unknown> = {}
      try {
        args = asRecord(JSON.parse(typeof fn.arguments === 'string' ? fn.arguments : '{}')) ?? {}
      } catch { /* Empty args fallback. */ }
      parts.push({ functionCall: { name: fn.name, args } })
    }
  }
  if (parts.length === 0) parts.push({ text: '' })

  const usage = asRecord(completion.usage)
  return {
    candidates: [{
      content: { role: 'model', parts },
      finishReason: 'STOP',
      index: 0,
    }],
    ...(usage
      ? {
        usageMetadata: {
          promptTokenCount: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
          candidatesTokenCount: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
          totalTokenCount: typeof usage.total_tokens === 'number' ? usage.total_tokens : 0,
        },
      }
      : {}),
  }
}
