import { describe, expect, it } from 'vitest'
import { buildMcpAppCsp, validateMcpAppCspOrigin } from './mcp-apps-csp.js'

describe('mcp-apps-csp', () => {
  it('accepts strict bare http(s) origins and optional ws(s) origins for connectDomains', () => {
    expect(validateMcpAppCspOrigin('https://cdn.example.com')).toBe('https://cdn.example.com')
    expect(validateMcpAppCspOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    expect(validateMcpAppCspOrigin('https://API.Example.COM:8443')).toBe('https://api.example.com:8443')
    expect(validateMcpAppCspOrigin('wss://stream.example.com:9443', { allowWebSocket: true })).toBe(
      'wss://stream.example.com:9443',
    )
    expect(validateMcpAppCspOrigin('ws://localhost:3000', { allowWebSocket: true })).toBe('ws://localhost:3000')
    expect(validateMcpAppCspOrigin('wss://stream.example.com', { allowWebSocket: false })).toBeUndefined()
  })

  it('rejects javascript:, data:, wildcards, paths, credentials, and CR/LF or directive injections', () => {
    const malicious = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://example.com/123',
      'file:///etc/passwd',
      '*',
      'https://*.example.com',
      '*.example.com',
      'https://cdn.example.com/script.js',
      'https://cdn.example.com/',
      'https://cdn.example.com?foo=bar',
      'https://cdn.example.com#hash',
      'https://user:pass@cdn.example.com',
      "https://cdn.example.com; script-src 'unsafe-eval'",
      'https://cdn.example.com\r\nX-Injected: true',
      'https://cdn.example.com\nscript-src *',
      "'unsafe-eval'",
      ' https://cdn.example.com ',
      '',
      123,
      null,
    ]
    for (const candidate of malicious) {
      expect(validateMcpAppCspOrigin(candidate, { allowWebSocket: true })).toBeUndefined()
    }
  })

  it('builds a tight default-deny CSP when no domains are declared', () => {
    const built = buildMcpAppCsp(undefined)
    expect(built.csp).toEqual({
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    })
    expect(built.rejected).toEqual([])
    expect(built.cspHeader).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
        + 'img-src data: blob:; font-src data: blob:; media-src data: blob:; '
        + "connect-src 'none'; frame-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
    )
  })

  it('strips and reports injected entries while preserving valid deduplicated origins', () => {
    const built = buildMcpAppCsp({
      connectDomains: [
        'https://api.example.com',
        'wss://ws.example.com:8443',
        'https://api.example.com',
        'javascript:alert(1)',
        'https://evil.example/path',
        'https://bad.example\r\nX-Evil: 1',
      ],
      resourceDomains: [
        'https://cdn.example.com',
        'wss://not-allowed-here.example.com',
        'https://*.wildcard.example.com',
        'data:text/javascript,alert(1)',
      ],
      frameDomains: ['https://embed.example.com', 'https://a.com; frame-src *'],
      baseUriDomains: ['https://base.example.com', 'https://base.example.com/sub'],
    })

    expect(built.csp).toEqual({
      connectDomains: ['https://api.example.com', 'wss://ws.example.com:8443'],
      resourceDomains: ['https://cdn.example.com'],
      frameDomains: ['https://embed.example.com'],
      baseUriDomains: ['https://base.example.com'],
    })
    expect(built.rejected.length).toBe(8)
    expect(built.cspHeader).toContain("default-src 'none'")
    expect(built.cspHeader).toContain("script-src 'unsafe-inline' https://cdn.example.com")
    expect(built.cspHeader).toContain("style-src 'unsafe-inline' https://cdn.example.com")
    expect(built.cspHeader).toContain('img-src data: blob: https://cdn.example.com')
    expect(built.cspHeader).toContain('connect-src https://api.example.com wss://ws.example.com:8443')
    expect(built.cspHeader).toContain('frame-src https://embed.example.com')
    expect(built.cspHeader).toContain('base-uri https://base.example.com')
    expect(built.cspHeader).toContain("form-action 'none'")
    expect(built.cspHeader).not.toContain('javascript:')
    expect(built.cspHeader).not.toContain('wildcard')
    expect(built.cspHeader).not.toContain('X-Evil')
    expect(built.cspHeader).not.toContain('\r')
    expect(built.cspHeader).not.toContain('\n')
  })
})
