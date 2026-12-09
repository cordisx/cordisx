import { describe, expect, it, vi } from 'vitest'
import { CORDISX_PLATFORM_MCP_APPS_CONTRACT, extractMcpAppToolHint, MCP_APP_MIME_TYPE } from '../platform-mcp-apps.js'
import { platformObservation } from '../platform-observation.js'
import { projectTurns } from '../providers/local-turn-projection.js'
import { BrowserPlatformMcpAppsBridge } from '../renderer/platform-mcp-apps-binding.js'
import type { McpAppsHost } from '../launcher/mcp-apps-host.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ServiceRendererDocuments } from './service-renderer-documents.js'
import { createServiceRendererMcpApps } from './service-renderer-mcp-apps.js'

const VALID_TOKEN = 'a'.repeat(64)

function makeContext(admitted = true): ManagerRendererChannelContext {
  return {
    profileId: 'default',
    rendererId: 'b'.repeat(64),
    ownerGeneration: 'gen-1',
    signal: new AbortController().signal,
    admitted,
  }
}

function makeDocuments(kind: 'active' | 'candidate' = 'active', current = true): ServiceRendererDocuments {
  return {
    principal: (_ctx: ManagerRendererChannelContext, token: string) => {
      if (token !== VALID_TOKEN) throw new Error('renderer-principal-unavailable')
      if (kind === 'candidate') {
        return {
          kind: 'candidate' as const,
          identity: { id: 'conversations', source: 'alias-1' },
          ownerIdentity: { id: 'conversations', source: 'marketplace' },
          moduleGeneration: 'mod-1',
          transactionId: 'tx-1',
          digest: `sha256:${'c'.repeat(64)}` as const,
          version: '0.1.7',
          isCurrent: () => current,
        }
      }
      return {
        kind: 'active' as const,
        identity: { id: 'conversations', source: 'alias-1' },
        ownerIdentity: { id: 'conversations', source: 'marketplace' },
        moduleGeneration: 'mod-1',
        isCurrent: () => current,
      }
    },
  } as unknown as ServiceRendererDocuments
}

function makeStubHost(): McpAppsHost {
  return {
    contract: CORDISX_PLATFORM_MCP_APPS_CONTRACT,
    schemaVersion: 1,
    resolveToolUi: vi.fn(async input => ({
      supported: true as const,
      serverName: input.serverName ?? 'demo',
      toolName: input.toolName,
      resourceUri: 'ui://demo/card.html',
      html: '<!doctype html><html><body>OK</body></html>',
      mimeType: MCP_APP_MIME_TYPE,
      csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
      cspHeader: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'",
      prefersBorder: true,
      visibility: ['model', 'app'] as const,
    })),
    callTool: vi.fn(async input => ({
      ok: true as const,
      result: { content: [{ type: 'text', text: `${input.serverName}:${input.toolName}` }] },
    })),
    listAppTools: vi.fn(async () => [{
      serverName: 'demo',
      toolName: 'show_card',
      resourceUri: 'ui://demo/card.html',
      visibility: ['model', 'app'] as const,
      source: 'codex' as const,
    }]),
    dispose: vi.fn(async () => {}),
  }
}

describe('service-renderer-mcp-apps', () => {
  it('routes resolve-tool-ui, call-tool, and list-app-tools for admitted active principals', async () => {
    const host = makeStubHost()
    const channel = createServiceRendererMcpApps({
      homeDir: '/tmp/cordisx-test',
      profileId: 'default',
      documents: makeDocuments('active', true),
      host,
    })

    const resolvePrepared = channel.prepare(
      JSON.stringify({
        version: 1,
        requestId: 'req-1',
        token: VALID_TOKEN,
        operation: 'resolve-tool-ui',
        input: { serverName: 'demo', toolName: 'show_card' },
      }),
      makeContext(true),
    )
    expect(resolvePrepared.mode).toBe('read')
    expect(platformObservation('platform-mcp-apps', 'resolve-tool-ui')).toBe(true)
    const resolveReply = await resolvePrepared.dispatch() as {
      requestId: string
      ok: boolean
      value: { supported: boolean; html?: string }
    }
    expect(resolveReply.ok).toBe(true)
    expect(resolveReply.value.supported).toBe(true)
    expect(resolveReply.value.html).toContain('OK')

    const callPrepared = channel.prepare(
      JSON.stringify({
        version: 1,
        requestId: 'req-2',
        token: VALID_TOKEN,
        operation: 'call-tool',
        input: { serverName: 'demo', toolName: 'save', arguments: { id: 1 } },
      }),
      makeContext(true),
    )
    expect(callPrepared.mode).toBe('write')
    expect(platformObservation('platform-mcp-apps', 'call-tool')).toBe(false)
    const callReply = await callPrepared.dispatch() as { ok: boolean; value: { ok: boolean; result?: unknown } }
    expect(callReply.ok).toBe(true)
    expect(callReply.value.ok).toBe(true)

    const listPrepared = channel.prepare(
      JSON.stringify({
        version: 1,
        requestId: 'req-3',
        token: VALID_TOKEN,
        operation: 'list-app-tools',
        input: {},
      }),
      makeContext(true),
    )
    expect(listPrepared.mode).toBe('read')
    expect(platformObservation('platform-mcp-apps', 'list-app-tools')).toBe(true)
    const listReply = await listPrepared.dispatch() as { ok: boolean; value: unknown[] }
    expect(listReply.value).toHaveLength(1)
  })

  it('rejects unadmitted renderers, candidate principals, and invalid tokens', () => {
    const host = makeStubHost()
    const payload = JSON.stringify({
      version: 1,
      requestId: 'req-unauth',
      token: VALID_TOKEN,
      operation: 'resolve-tool-ui',
      input: { toolName: 'show_card' },
    })

    const activeChannel = createServiceRendererMcpApps({
      homeDir: '/tmp/cordisx-test',
      profileId: 'default',
      documents: makeDocuments('active', true),
      host,
    })
    expect(() => activeChannel.prepare(payload, makeContext(false))).toThrow('renderer-mcp-apps-unavailable')

    const candidateChannel = createServiceRendererMcpApps({
      homeDir: '/tmp/cordisx-test',
      profileId: 'default',
      documents: makeDocuments('candidate', true),
      host,
    })
    expect(() => candidateChannel.prepare(payload, makeContext(true))).toThrow('renderer-mcp-apps-unavailable')
  })

  it('connects BrowserPlatformMcpAppsBridge to host bindings and resolves replies', async () => {
    const host = makeStubHost()
    const channel = createServiceRendererMcpApps({
      homeDir: '/tmp/cordisx-test',
      profileId: 'default',
      documents: makeDocuments('active', true),
      host,
    })

    globalThis.__cordisxPlatformMcpAppsRequestV1 = payload => {
      const prepared = channel.prepare(payload, makeContext(true))
      void prepared.dispatch().then(reply => {
        globalThis.__cordisxPlatformMcpAppsReceiveV1?.(JSON.stringify(reply))
      })
    }
    const bridge = BrowserPlatformMcpAppsBridge.connect()
    expect(bridge).toBeDefined()
    try {
      const result = await bridge!.run('resolve-tool-ui', VALID_TOKEN, {
        serverName: 'demo',
        toolName: 'show_card',
      }) as {
        supported: boolean
        resourceUri: string
      }
      expect(result.supported).toBe(true)
      expect(result.resourceUri).toBe('ui://demo/card.html')
    } finally {
      bridge?.dispose()
      globalThis.__cordisxPlatformMcpAppsRequestV1 = undefined
    }
  })

  it('propagates mcpApp tool-call hints for MCP tools without false positives on shell tools', () => {
    const turns = projectTurns([
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          {
            id: 'item-mcp',
            type: 'mcpToolCall',
            server: 'tasks',
            tool: 'open_tasks',
            status: 'completed',
            arguments: { filter: 'open' },
            result: {
              content: [{ type: 'text', text: '3 tasks' }],
              structuredContent: { count: 3 },
              _meta: { ui: { resourceUri: 'ui://tasks/board' } },
            },
          },
          {
            id: 'item-mcp-plain',
            type: 'mcpToolCall',
            server: 'demo',
            tool: 'echo',
            status: 'completed',
            arguments: { credential: 'hidden' },
            result: 'secret',
          },
          {
            id: 'item-shell',
            type: 'commandExecution',
            status: 'completed',
            command: 'ls -la',
            exitCode: 0,
          },
        ],
      },
    ])

    expect(turns[0]?.items[0]?.mcpApp).toEqual({
      serverName: 'tasks',
      toolName: 'open_tasks',
      resourceUri: 'ui://tasks/board',
      arguments: { filter: 'open' },
      result: {
        content: [{ type: 'text', text: '3 tasks' }],
        structuredContent: { count: 3 },
        _meta: { ui: { resourceUri: 'ui://tasks/board' } },
      },
    })
    expect(turns[0]?.items[1]?.mcpApp).toBeUndefined()
    expect(turns[0]?.items[2]?.mcpApp).toBeUndefined()

    expect(extractMcpAppToolHint({ rawName: 'mcp__figma__render_frame', arguments: { id: '1:2' } })).toEqual({
      serverName: 'figma',
      toolName: 'render_frame',
      arguments: { id: '1:2' },
    })
    expect(extractMcpAppToolHint({ rawName: 'bash', arguments: { cmd: 'ls' } })).toBeUndefined()
  })
})
