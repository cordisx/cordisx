import { agyGatewayRoot, prepareSharedTerminalService } from '../cli/terminal-shared-service.js'
import type { HomeConfig, HomeConfigProviderProtocol } from '../config/home-config.js'
import { selectRuntimeServiceProtocol } from './model-service-runtime-protocol.js'
import { type ChannelConnectivityEvidence, channelModelConnectivityEvidence } from './channel-model-connectivity.js'
import type { ChannelExternalRuntime } from './channel-external-records.js'
import type { ChannelModelCandidate } from './channel-model-priority.js'
import type { ChannelMemoryModelConnection } from './channel-user-memory-model.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Only a completed, recognizable response proves that a different model is healthy. */
function completed(
  protocol: HomeConfigProviderProtocol,
  body: unknown,
  model: string,
  aliases: readonly string[],
): boolean {
  const value = object(body)
  if (
    protocol === 'google-generative-ai' && typeof value.modelVersion === 'string'
    && value.modelVersion !== model && !aliases.includes(value.modelVersion)
  ) return false
  if (
    protocol !== 'google-generative-ai' && typeof value.model === 'string'
    && value.model !== model && !aliases.includes(value.model)
  ) return false
  if (protocol === 'anthropic-messages') {
    return value.type === 'message' && value.role === 'assistant' && Array.isArray(value.content)
      && value.content.some(part => object(part).type === 'text' && typeof object(part).text === 'string')
  }
  if (protocol === 'openai-completions') {
    return Array.isArray(value.choices) && value.choices.some(choice => {
      const message = object(object(choice).message)
      return message.role === 'assistant' && typeof message.content === 'string'
    })
  }
  if (protocol === 'google-generative-ai') {
    return Array.isArray(value.candidates) && value.candidates.some(candidate => {
      const content = object(object(candidate).content)
      return object(candidate).finishReason === 'STOP' && Array.isArray(content.parts)
        && content.parts.some(part => typeof object(part).text === 'string')
    })
  }
  return false
}

function requestFor(
  runtime: ChannelExternalRuntime,
  protocol: HomeConfigProviderProtocol,
  baseUrl: string,
  key: string,
  model: string,
) {
  const base = new URL(baseUrl)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.hash || base.search) {
    throw new Error('MODEL_PROBE_URL_INVALID')
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  let url: string
  let body: Record<string, unknown>
  if (protocol === 'anthropic-messages') {
    const prefix = base.pathname.replace(/\/+$/u, '')
    // Claude ACP and the DSH Anthropic client append /v1/messages to their configured base URL.
    base.pathname = `${prefix}/v1/messages`
    url = base.toString()
    if (runtime === 'dsh') headers['x-api-key'] = key
    else headers.authorization = `Bearer ${key}`
    headers['anthropic-version'] = '2023-06-01'
    body = { model, max_tokens: 32, messages: [{ role: 'user', content: 'Reply with OK. Do not call tools.' }] }
  } else if (protocol === 'openai-completions') {
    base.pathname = `${base.pathname.replace(/\/+$/u, '')}/chat/completions`
    url = base.toString()
    headers.authorization = `Bearer ${key}`
    body = { model, messages: [{ role: 'user', content: 'Reply with OK. Do not call tools.' }], max_tokens: 32 }
  } else if (protocol === 'google-generative-ai') {
    url = `${agyGatewayRoot(baseUrl, 'google-generative-ai')}/v1beta/models/${encodeURIComponent(model)}:${
      runtime === 'agy' ? 'streamGenerateContent?alt=sse' : 'generateContent'
    }`
    if (runtime === 'agy') headers.authorization = `Bearer ${key}`
    else headers['x-goog-api-key'] = key
    body = {
      contents: [{ role: 'user', parts: [{ text: 'Reply with OK. Do not call tools.' }] }],
      generationConfig: { maxOutputTokens: 32 },
    }
  } else throw new Error('MODEL_PROBE_PROTOCOL_UNAVAILABLE')
  return { url, headers, body }
}

/** AGY uses Gemini streaming; a text chunk and a terminal STOP are both required. */
function completedGeminiStream(content: string, model: string, aliases: readonly string[]): boolean {
  const candidates = new Map<number, { text: boolean; stopped: boolean }>()
  for (const event of content.split(/\r?\n\r?\n/u)) {
    const data = event.split(/\r?\n/u).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n')
    if (!data) continue
    let parsed: Record<string, unknown>
    try {
      parsed = object(JSON.parse(data))
    } catch {
      return false
    }
    if (
      typeof parsed.modelVersion === 'string' && parsed.modelVersion !== model && !aliases.includes(parsed.modelVersion)
    ) {
      return false
    }
    if (!Array.isArray(parsed.candidates)) continue
    for (const row of parsed.candidates.map(object)) {
      const index = Number.isSafeInteger(row.index) && Number(row.index) >= 0 ? Number(row.index) : 0
      const candidate = candidates.get(index) ?? { text: false, stopped: false }
      if (row.finishReason === 'STOP') candidate.stopped = true
      const parts = object(row.content).parts
      if (Array.isArray(parts) && parts.some(part => typeof object(part).text === 'string' && !!object(part).text)) {
        candidate.text = true
      }
      candidates.set(index, candidate)
    }
  }
  return [...candidates.values()].some(candidate => candidate.text && candidate.stopped)
}

/** Probe with a synthetic, tool-free request, never with the incoming Channel message. */
export async function channelExternalConnectivity(input: {
  runtime: ChannelExternalRuntime
  config: HomeConfig
  environment: NodeJS.ProcessEnv
  candidate: ChannelModelCandidate
  signal?: AbortSignal
  beforeRequest?: () => Promise<boolean>
  timeoutMs?: number
  managed?: (id: string) => boolean
  connect?: ChannelMemoryModelConnection
}): Promise<ChannelConnectivityEvidence> {
  const { runtime, config, environment, candidate, beforeRequest } = input
  if (input.signal?.aborted) return 'cancelled'
  let protocol: HomeConfigProviderProtocol
  let baseUrl: string
  let key: string
  let aliases: readonly string[] = []
  try {
    const service = config.providers.find(item => item.kind === 'model-service' && item.id === candidate.providerId)
    if (!service || service.kind !== 'model-service') {
      if ((runtime === 'dsh' || runtime === 'agy') && input.managed?.(candidate.providerId) && input.connect) {
        return await channelModelConnectivityEvidence(
          input.connect,
          candidate,
          input.signal,
          input.timeoutMs ?? 15_000,
          beforeRequest,
        )
      }
      return 'inconclusive'
    }
    const selected = prepareSharedTerminalService(
      config,
      runtime,
      candidate.providerId,
      candidate.model,
      environment,
      'acp',
    )
    if (!selected) return 'inconclusive'
    protocol = runtime === 'claude-code' ? 'anthropic-messages' : runtime === 'agy'
      ? selectRuntimeServiceProtocol(service, 'agy-acp', candidate.model)
      : selectRuntimeServiceProtocol(service, 'dsh', candidate.model)
    baseUrl = service.baseUrl
    aliases = service.responseModelAliases?.[candidate.model] ?? []
    key = runtime === 'claude-code'
      ? selected.environment.ANTHROPIC_AUTH_TOKEN!
      : runtime === 'agy'
      ? (selected.agyAcp?.apiKey ?? selected.environment.AGY_LLM_GATEWAY_API_KEY!)
      : selected.environment.CORDISX_DSH_SERVICE_KEY!
    if (!key) return 'unavailable'
  } catch {
    // An invalid declaration is not evidence that the upstream model is down.
    return 'inconclusive'
  }
  if (protocol === 'openai-responses') {
    return await channelModelConnectivityEvidence(
      async () => ({ baseUrl, headers: { authorization: `Bearer ${key}` }, protocols: [protocol], dispose() {} }),
      candidate,
      input.signal,
      input.timeoutMs ?? 15_000,
      beforeRequest,
    )
  }
  const timeout = AbortSignal.timeout(input.timeoutMs ?? 15_000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  let started = false
  try {
    const request = requestFor(runtime, protocol, baseUrl, key, candidate.model)
    if (beforeRequest) {
      let cancel!: () => void
      const allowed = await Promise.race([
        beforeRequest(),
        new Promise<boolean>(resolve => {
          cancel = () => resolve(false)
          if (signal.aborted) cancel()
          else signal.addEventListener('abort', cancel, { once: true })
        }),
      ]).finally(() => signal.removeEventListener('abort', cancel))
      if (!allowed) return 'cancelled'
    }
    if (signal.aborted) return input.signal?.aborted ? 'cancelled' : 'inconclusive'
    started = true
    const response = await fetch(request.url, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: request.headers,
      body: JSON.stringify(request.body),
    })
    if ([401, 403, 408, 429].includes(response.status) || response.status >= 500) {
      await response.body?.cancel().catch(() => {})
      return 'unavailable'
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > 16_384) {
      await response.body?.cancel().catch(() => {})
      return 'inconclusive'
    }
    const reader = response.body.getReader()
    let bytes = 0, content = ''
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        bytes += chunk.value.length
        if (bytes > 16_384) return 'inconclusive'
        content += decoder.decode(chunk.value, { stream: true })
      }
      content += decoder.decode()
    } finally {
      await reader.cancel().catch(() => {})
    }
    try {
      if (runtime === 'agy' && protocol === 'google-generative-ai') {
        return completedGeminiStream(content, candidate.model, aliases) ? 'healthy' : 'inconclusive'
      }
      return completed(protocol, JSON.parse(content), candidate.model, aliases) ? 'healthy' : 'inconclusive'
    } catch {
      return 'inconclusive'
    }
  } catch (error) {
    if (input.signal?.aborted) return 'cancelled'
    if (!started) return 'inconclusive'
    if (timeout.aborted) return 'unavailable'
    const cause = error instanceof Error && error.cause && typeof error.cause === 'object'
      ? error.cause as { code?: unknown }
      : undefined
    return [
        'ECONNREFUSED',
        'ECONNRESET',
        'ENOTFOUND',
        'EAI_AGAIN',
        'EHOSTUNREACH',
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(String(cause?.code))
      ? 'unavailable'
      : 'inconclusive'
  }
}

export function channelExternalPriorityEvidence(external: ChannelNativeSessionsInput['external']) {
  if (!external) return undefined
  return async (
    runtime: ChannelExternalRuntime,
    candidate: ChannelModelCandidate,
    signal?: AbortSignal,
    beforeRequest?: () => Promise<boolean>,
  ) =>
    channelExternalConnectivity({
      runtime,
      config: await external.config(),
      environment: external.env,
      candidate,
      ...(signal ? { signal } : {}),
      ...(beforeRequest ? { beforeRequest } : {}),
      ...(external.managed ? { managed: external.managed } : {}),
      ...(external.connect ? { connect: external.connect } : {}),
    })
}
