import type { PaneActivityEventInput } from './types.js'

export const REDACTED_PLACEHOLDER = '[REDACTED]'

const SENSITIVE_KEY_PATTERN =
  /(?:pass(?:word|wd|phrase)?|secret|token|auth(?:orization)?|cookie|api[_-]?key|credential|private[_-]?key|client[_-]?secret|session[_-]?id|ssn|cvv|credit[_-]?card|card[_-]?number|pin)$/iu

const SENSITIVE_SELECTOR_OR_LABEL_PATTERN =
  /(?:type\s*=\s*['"]?password|autocomplete\s*=\s*['"]?(?:current|new)-password|\bpass(?:word|wd|phrase)\b|\bsecret\b|\bapi[_ -]?key\b|\baccess[_ -]?token\b|\bauth(?:orization)?\b|密码|口令|密钥)/iu

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bcxk_[A-Za-z0-9._-]{8,}\b/gu,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/giu,
  /\bAuthorization\s*:\s*[^\s,;]{6,}/giu,
  /\b(?:sk|pk)_(?:live|test|proj)?[A-Za-z0-9_-]{12,}\b/gu,
  /\bsk-[A-Za-z0-9_-]{16,}\b/gu,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
]

const SENSITIVE_QUERY_PARAM_PATTERN =
  /^(?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|passwd|auth|authorization|code|session|cookie|sig|signature)$/iu

const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu

/** Always redact known secret tokens (`cxk_*`, `Bearer`, `Authorization`, API keys, JWTs). */
export function redactSecretsInText(raw: string): string {
  let result = raw.replace(CONTROL_CHAR_PATTERN, ' ')
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, REDACTED_PLACEHOLDER)
  }
  return result
}

/** Redact sensitive query parameter values and userinfo credentials from a URL string. */
export function redactUrl(rawUrl: string): string {
  const cleaned = redactSecretsInText(rawUrl.trim())
  try {
    const parsed = new URL(cleaned)
    if (parsed.username || parsed.password) {
      parsed.username = REDACTED_PLACEHOLDER
      parsed.password = REDACTED_PLACEHOLDER
    }
    let mutated = false
    for (const [key] of [...parsed.searchParams.entries()]) {
      if (SENSITIVE_QUERY_PARAM_PATTERN.test(key)) {
        parsed.searchParams.set(key, REDACTED_PLACEHOLDER)
        mutated = true
      }
    }
    return mutated || parsed.username ? parsed.toString() : cleaned
  } catch {
    return cleaned.replace(
      /([?&](?:token|access_token|api_key|apikey|secret|password|passwd|auth|code)=)[^&#\s]+/giu,
      `$1${REDACTED_PLACEHOLDER}`,
    )
  }
}

export function isSensitiveFieldHint(input: {
  readonly selector?: string | undefined
  readonly targetLabel?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}): boolean {
  const inputType = typeof input.metadata?.inputType === 'string' ? input.metadata.inputType.toLowerCase() : ''
  if (inputType === 'password' || input.metadata?.sensitive === true || input.metadata?.isPassword === true) {
    return true
  }
  if (input.selector && SENSITIVE_SELECTOR_OR_LABEL_PATTERN.test(input.selector)) return true
  if (input.targetLabel && SENSITIVE_SELECTOR_OR_LABEL_PATTERN.test(input.targetLabel)) return true
  return false
}

export function redactMetadataValue(
  value: unknown,
  options: { readonly redactSensitiveInputs: boolean; readonly keyHint?: string; readonly depth?: number },
): unknown {
  const depth = options.depth ?? 0
  if (depth > 5) return '[TRUNCATED]'
  if (options.keyHint && SENSITIVE_KEY_PATTERN.test(options.keyHint)) {
    return REDACTED_PLACEHOLDER
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value
  }
  if (typeof value === 'string') {
    const redacted = redactSecretsInText(value)
    return redacted.length > 1000 ? `${redacted.slice(0, 1000)}…` : redacted
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map(item =>
      redactMetadataValue(item, { redactSensitiveInputs: options.redactSensitiveInputs, depth: depth + 1 })
    )
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      if (count >= 40) break
      count += 1
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = REDACTED_PLACEHOLDER
      } else {
        out[k] = redactMetadataValue(v, {
          redactSensitiveInputs: options.redactSensitiveInputs,
          keyHint: k,
          depth: depth + 1,
        })
      }
    }
    return out
  }
  return undefined
}

/**
 * Sanitize and redact an incoming `PaneActivityEventInput` before persistence.
 * Secrets (`cxk_*`, `Bearer`, `Authorization`, API keys, password fields) are NEVER logged.
 */
export function sanitizeAndRedactActivityInput(
  input: PaneActivityEventInput,
  options: { readonly redactSensitiveInputs: boolean },
): PaneActivityEventInput {
  const sensitiveField = isSensitiveFieldHint({
    selector: input.selector,
    targetLabel: input.targetLabel,
    metadata: input.metadata,
  })
  const isTextInputAction = /^(?:type|type_text|insert_text|insertText|input|fill|paste|keydown)$/iu.test(input.action)

  let summary = redactSecretsInText(input.summary.trim()).slice(0, 512)
  if (options.redactSensitiveInputs && sensitiveField && isTextInputAction) {
    summary = `Entered text into sensitive field (${REDACTED_PLACEHOLDER})`
  }

  let metadata: Readonly<Record<string, unknown>> | undefined
  if (input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)) {
    const redactedObj = redactMetadataValue(input.metadata, {
      redactSensitiveInputs: options.redactSensitiveInputs,
    }) as Record<string, unknown>
    if (options.redactSensitiveInputs && sensitiveField && isTextInputAction) {
      if ('text' in redactedObj) redactedObj.text = REDACTED_PLACEHOLDER
      if ('value' in redactedObj) redactedObj.value = REDACTED_PLACEHOLDER
    }
    metadata = Object.freeze(redactedObj)
  }

  const targetLabel = typeof input.targetLabel === 'string' && input.targetLabel.trim()
    ? redactSecretsInText(input.targetLabel.trim()).slice(0, 240)
    : undefined
  const selector = typeof input.selector === 'string' && input.selector.trim()
    ? redactSecretsInText(input.selector.trim()).slice(0, 320)
    : undefined
  const url = typeof input.url === 'string' && input.url.trim()
    ? redactUrl(input.url).slice(0, 2048)
    : undefined

  return {
    ...input,
    summary: summary || input.action,
    ...(url ? { url } : { url: undefined }),
    ...(targetLabel ? { targetLabel } : { targetLabel: undefined }),
    ...(selector ? { selector } : { selector: undefined }),
    ...(metadata ? { metadata } : { metadata: undefined }),
  }
}
