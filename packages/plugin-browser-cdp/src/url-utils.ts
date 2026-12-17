export type NavigableUrlErrorReason = 'empty' | 'unsupported-scheme' | 'invalid'

export type NavigableUrlParseResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: NavigableUrlErrorReason }

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u
const SINGLE_LABEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/iu

function parseIpv4Octets(hostname: string): readonly [number, number, number, number] | undefined {
  const match = IPV4_RE.exec(hostname)
  if (!match) return undefined
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
  return octets
}

/**
 * Returns true for localhost, loopback, `.local`, and RFC1918 / link-local / CGNAT private IP hosts
 * where bare inputs like `localhost:57870` or `127.0.0.1:57870` should default to `http://`.
 */
export function isLocalOrPrivateHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  if (!normalized) return false
  if (normalized === 'localhost' || normalized.endsWith('.localhost') || normalized.endsWith('.local')) {
    return true
  }
  const bareIpv6 = normalized.startsWith('[') && normalized.endsWith(']')
    ? normalized.slice(1, -1)
    : normalized
  if (bareIpv6 === '::1' || bareIpv6 === '::' || /^(?:fe80|fc|fd)[0-9a-f:]*$/iu.test(bareIpv6)) {
    return true
  }
  const octets = parseIpv4Octets(normalized)
  if (!octets) return false
  const [a, b, c, d] = octets
  if (a === 127) return true
  if (a === 0 && b === 0 && c === 0 && d === 0) return true
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

function isValidPublicDomainHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  if (!normalized || normalized.startsWith('.') || normalized.endsWith('.') || normalized.includes('..')) {
    return false
  }
  if (!normalized.includes('.')) return false
  const labels = normalized.split('.')
  if (labels.length < 2) return false
  const tld = labels[labels.length - 1]!
  if (!TLD_RE.test(tld)) return false
  return labels.every(label => DOMAIN_LABEL_RE.test(label))
}

function validateParsedHttpUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!parsed.hostname) return false
  return true
}

/**
 * Parse and normalize user-entered address-bar input into a canonical navigable URL.
 * - Bare local/private hosts (`localhost:57870`, `127.0.0.1:57870`, `192.168.1.2:8080`, `devbox:3000`) -> `http://`
 * - Bare public domains (`github.com`, `baidu.com/s?wd=1`) -> `https://`
 * - Explicit `http://`, `https://`, and `about:` URLs -> preserved & validated
 * - Empty, malformed, or unsupported schemes (`javascript:`, `file:`, `ftp:`) -> structured error reason
 */
export function parseNavigableUrl(raw: string): NavigableUrlParseResult {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, reason: 'empty' }
  }
  if (/\s/u.test(trimmed)) {
    return { ok: false, reason: 'invalid' }
  }

  if (/^about:/iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      return { ok: true, url: parsed.toString() }
    } catch {
      return { ok: false, reason: 'invalid' }
    }
  }

  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (!validateParsedHttpUrl(parsed)) return { ok: false, reason: 'invalid' }
      return { ok: true, url: parsed.toString() }
    } catch {
      return { ok: false, reason: 'invalid' }
    }
  }

  if (trimmed.startsWith('//')) {
    const withoutSlashes = trimmed.slice(2)
    if (!withoutSlashes) return { ok: false, reason: 'invalid' }
    return parseNavigableUrl(withoutSlashes)
  }

  // Distinguish explicit URL schemes (e.g. `ftp://`, `file:///`, `javascript:`) from `host:port` (e.g. `localhost:57870`).
  const colonMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/u.exec(trimmed)
  if (colonMatch) {
    const scheme = colonMatch[1]!.toLowerCase()
    const rest = colonMatch[2]!
    const looksLikeHostPort = /^\d{1,5}(?:[/?#].*)?$/u.test(rest)
    if (!looksLikeHostPort) {
      if (scheme === 'http' || scheme === 'https') {
        return { ok: false, reason: 'invalid' }
      }
      return { ok: false, reason: 'unsupported-scheme' }
    }
  }

  let probe: URL
  try {
    probe = new URL(`http://${trimmed}`)
  } catch {
    return { ok: false, reason: 'invalid' }
  }

  const hostname = probe.hostname.toLowerCase()
  if (!hostname) return { ok: false, reason: 'invalid' }

  const isLocalOrPrivate = isLocalOrPrivateHostname(hostname)
  const isIpv4 = parseIpv4Octets(hostname) !== undefined
  const isIpv6 = hostname.startsWith('[') && hostname.endsWith(']')
  const isSingleLabelWithPort = !hostname.includes('.')
    && Boolean(probe.port)
    && SINGLE_LABEL_HOST_RE.test(hostname)

  if (!isLocalOrPrivate && !isIpv4 && !isIpv6 && !isSingleLabelWithPort && !isValidPublicDomainHostname(hostname)) {
    return { ok: false, reason: 'invalid' }
  }

  const scheme = isLocalOrPrivate || isSingleLabelWithPort ? 'http:' : 'https:'
  try {
    const finalUrl = new URL(`${scheme}//${trimmed}`)
    if (!validateParsedHttpUrl(finalUrl)) return { ok: false, reason: 'invalid' }
    return { ok: true, url: finalUrl.toString() }
  } catch {
    return { ok: false, reason: 'invalid' }
  }
}

export function normalizeNavigableUrl(raw: string): string | undefined {
  const result = parseNavigableUrl(raw)
  return result.ok ? result.url : undefined
}

export function urlsEffectivelyMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  const na = normalizeNavigableUrl(a) ?? a.trim()
  const nb = normalizeNavigableUrl(b) ?? b.trim()
  return na === nb
}
