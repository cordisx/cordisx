import type { CordisXMcpAppCsp } from '../platform-mcp-apps.js'

const MAX_DOMAINS_PER_DIRECTIVE = 64
const MAX_ORIGIN_LENGTH = 256
const FORBIDDEN_ORIGIN_CHARS = /[\u0000-\u0020\u007f;'"`,<>\\*]/u
const BARE_ORIGIN_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/@?#]+)$/u

export type McpAppCspDirectiveKey = keyof CordisXMcpAppCsp

export interface BuiltMcpAppCsp {
  readonly csp: CordisXMcpAppCsp
  readonly cspHeader: string
  readonly rejected: readonly { readonly directive: McpAppCspDirectiveKey; readonly value: unknown }[]
}

/**
 * Validate a single SEP-1865 `_meta.ui.csp` origin entry strictly.
 *
 * Only bare origins (`scheme://host[:port]`) are accepted:
 * - `http:` and `https:` for all directives
 * - `ws:` and `wss:` additionally permitted for `connectDomains`
 * - Rejects wildcards (`*`), paths, queries, fragments, credentials, quotes,
 *   semicolons, CR/LF/control chars, `javascript:`, `data:`, `blob:`, `file:`, etc.
 */
export function validateMcpAppCspOrigin(
  value: unknown,
  options: { readonly allowWebSocket?: boolean } = {},
): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.length === 0 || value.length > MAX_ORIGIN_LENGTH) return undefined
  if (FORBIDDEN_ORIGIN_CHARS.test(value)) return undefined
  const match = BARE_ORIGIN_PATTERN.exec(value)
  if (!match) return undefined
  const scheme = match[1]!.toLowerCase()
  const allowedSchemes = options.allowWebSocket
    ? ['http', 'https', 'ws', 'wss']
    : ['http', 'https']
  if (!allowedSchemes.includes(scheme)) return undefined

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return undefined
  }
  if (parsed.protocol !== `${scheme}:`) return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined
  if (!parsed.hostname || parsed.hostname.includes('*')) return undefined

  const normalized = `${parsed.protocol}//${parsed.host}`
  if (FORBIDDEN_ORIGIN_CHARS.test(normalized)) return undefined
  return normalized
}

function sanitizeDirectiveList(
  raw: unknown,
  directive: McpAppCspDirectiveKey,
  allowWebSocket: boolean,
  rejected: { readonly directive: McpAppCspDirectiveKey; readonly value: unknown }[],
): readonly string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const accepted: string[] = []
  for (const item of raw) {
    if (accepted.length >= MAX_DOMAINS_PER_DIRECTIVE) {
      rejected.push({ directive, value: item })
      continue
    }
    const valid = validateMcpAppCspOrigin(item, { allowWebSocket })
    if (!valid) {
      rejected.push({ directive, value: item })
      continue
    }
    if (!seen.has(valid)) {
      seen.add(valid)
      accepted.push(valid)
    }
  }
  return accepted
}

function formatDirective(name: string, baseTokens: readonly string[], domains: readonly string[]): string {
  const tokens = [...baseTokens, ...domains]
  return tokens.length === 0 ? `${name} 'none'` : `${name} ${tokens.join(' ')}`
}

/**
 * Normalize raw `_meta.ui.csp` metadata and construct a strict default-deny
 * Content-Security-Policy header string for the sandboxed MCP App iframe.
 */
export function buildMcpAppCsp(raw: unknown): BuiltMcpAppCsp {
  const record = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const rejected: { readonly directive: McpAppCspDirectiveKey; readonly value: unknown }[] = []

  const connectDomains = sanitizeDirectiveList(record.connectDomains, 'connectDomains', true, rejected)
  const resourceDomains = sanitizeDirectiveList(record.resourceDomains, 'resourceDomains', false, rejected)
  const frameDomains = sanitizeDirectiveList(record.frameDomains, 'frameDomains', false, rejected)
  const baseUriDomains = sanitizeDirectiveList(record.baseUriDomains, 'baseUriDomains', false, rejected)

  const csp: CordisXMcpAppCsp = {
    connectDomains,
    resourceDomains,
    frameDomains,
    baseUriDomains,
  }

  const cspHeader = [
    "default-src 'none'",
    formatDirective('script-src', ["'unsafe-inline'"], resourceDomains),
    formatDirective('style-src', ["'unsafe-inline'"], resourceDomains),
    formatDirective('img-src', ['data:', 'blob:'], resourceDomains),
    formatDirective('font-src', ['data:', 'blob:'], resourceDomains),
    formatDirective('media-src', ['data:', 'blob:'], resourceDomains),
    formatDirective('connect-src', [], connectDomains),
    formatDirective('frame-src', [], frameDomains),
    formatDirective('base-uri', [], baseUriDomains),
    "object-src 'none'",
    "form-action 'none'",
  ].join('; ')

  return { csp, cspHeader, rejected }
}
