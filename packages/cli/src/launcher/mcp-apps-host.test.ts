import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MCP_APP_MAX_HTML_BYTES, MCP_APP_MIME_TYPE } from '../platform-mcp-apps.js'
import { discoverConfiguredMcpServers } from './mcp-apps-discovery.js'
import { createMcpAppsHost, type McpAppsHost } from './mcp-apps-host.js'

const MOCK_STDIO_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pid = process.pid;
const tools = [
  {
    name: 'show_card',
    title: 'Demo Card',
    description: 'Interactive SEP-1865 demo card',
    _meta: {
      ui: {
        resourceUri: 'ui://demo/card.html',
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'legacy_card',
    title: 'Legacy Card',
    _meta: {
      'ui/resourceUri': 'ui://demo/legacy.html',
    },
  },
  {
    name: 'app_save',
    title: 'App Only Save',
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'model_secret',
    title: 'Model Only Secret',
    _meta: {
      ui: {
        visibility: ['model'],
      },
    },
  },
  {
    name: 'default_both',
    title: 'Default Visibility Tool',
  },
  {
    name: 'bad_scheme',
    _meta: {
      ui: {
        resourceUri: 'https://evil.example/app.html',
      },
    },
  },
  {
    name: 'wrong_mime',
    _meta: {
      ui: {
        resourceUri: 'ui://demo/wrong-mime.html',
      },
    },
  },
  {
    name: 'oversized_app',
    _meta: {
      ui: {
        resourceUri: 'ui://demo/oversized.html',
      },
    },
  },
];

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') {
    send({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ tools });
    return;
  }
  if (msg.method === 'resources/read') {
    const uri = msg.params && msg.params.uri;
    if (uri === 'ui://demo/card.html') {
      send({
        contents: [{
          uri,
          mimeType: 'text/html;profile=mcp-app',
          text: '<!doctype html><html><body><h1>Demo Card</h1></body></html>',
          _meta: {
            ui: {
              prefersBorder: false,
              csp: {
                connectDomains: [
                  'https://api.example.com',
                  'javascript:alert(1)',
                  'https://evil.example/path',
                  'https://*.wild.example',
                  'https://bad.example\\r\\nX-Inject: 1',
                ],
                resourceDomains: ['https://cdn.example.com', 'data:text/javascript,1'],
              },
            },
          },
        }],
      });
      return;
    }
    if (uri === 'ui://demo/legacy.html') {
      send({
        contents: [{
          uri,
          mimeType: 'text/html; profile=mcp-app',
          text: '<!doctype html><html><body>Legacy</body></html>',
        }],
      });
      return;
    }
    if (uri === 'ui://demo/wrong-mime.html') {
      send({
        contents: [{
          uri,
          mimeType: 'text/html',
          text: '<!doctype html><html><body>Plain HTML</body></html>',
        }],
      });
      return;
    }
    if (uri === 'ui://demo/oversized.html') {
      const huge = 'x'.repeat(${MCP_APP_MAX_HTML_BYTES} + 16);
      send({
        contents: [{
          uri,
          mimeType: 'text/html;profile=mcp-app',
          text: huge,
        }],
      });
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32602, message: 'Unknown resource' },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params || {};
    send({
      content: [{ type: 'text', text: 'called:' + name }],
      structuredContent: { name, args: args || {}, pid },
    });
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Method not found' },
  }) + '\\n');
});
`

describe('mcp-apps-host', () => {
  const hosts: McpAppsHost[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    await Promise.allSettled(hosts.splice(0).map(host => host.dispose()))
    await Promise.allSettled(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  it('discovers configured MCP servers read-only across CordisX, Codex, Claude, and Antigravity', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mcp-discovery-'))
    tempDirs.push(root)
    const cordisxHome = path.join(root, 'cordisx')
    const codexHome = path.join(root, 'codex')
    const claudeHome = path.join(root, 'claude')
    const claudeJson = path.join(root, '.claude.json')
    const geminiRoot = path.join(root, 'gemini')

    await mkdir(path.join(cordisxHome, 'profiles', 'default'), { recursive: true })
    await mkdir(codexHome, { recursive: true })
    await mkdir(claudeHome, { recursive: true })
    await mkdir(path.join(geminiRoot, 'config', 'plugins', 'tasks'), { recursive: true })

    const codexToml = `
[mcp_servers.demo_codex]
command = "node"
args = ["-e", "console.log(1)"]

[mcp_servers.disabled_srv]
enabled = false
command = "node"
args = []

[mcp_servers.http_codex]
url = "http://127.0.0.1:9999/mcp"
`
    await writeFile(path.join(codexHome, 'config.toml'), codexToml, 'utf8')
    await writeFile(
      path.join(claudeHome, 'settings.json'),
      JSON.stringify({
        mcpServers: {
          claude_srv: { command: 'node', args: ['claude.js'] },
        },
      }),
      'utf8',
    )
    await writeFile(
      claudeJson,
      JSON.stringify({
        projects: {
          '/tmp/proj': {
            mcpServers: {
              project_srv: { type: 'http', url: 'https://mcp.example.com/rpc' },
            },
          },
        },
      }),
      'utf8',
    )
    await writeFile(
      path.join(cordisxHome, 'profiles', 'default', 'config.json'),
      JSON.stringify({
        mcp: {
          servers: {
            cordisx_srv: { type: 'stdio', command: 'node', args: ['cx.js'] },
          },
        },
      }),
      'utf8',
    )
    await writeFile(
      path.join(geminiRoot, 'config', 'plugins', 'tasks', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          board: { command: '${PLUGIN_ROOT}/bin/server', args: ['--data', '${PLUGIN_DATA}'] },
        },
      }),
      'utf8',
    )

    const servers = await discoverConfiguredMcpServers({
      homeDir: cordisxHome,
      profileId: 'default',
      codexHome,
      claudeHome,
      claudeConfigPath: claudeJson,
      geminiRoot,
      env: {},
    })

    const byName = new Map(servers.map(s => [s.name, s]))
    expect(byName.get('cordisx_srv')?.source).toBe('cordisx')
    expect(byName.get('demo_codex')?.source).toBe('codex')
    expect(byName.get('http_codex')).toMatchObject({
      source: 'codex',
      transport: 'http',
      url: 'http://127.0.0.1:9999/mcp',
    })
    expect(byName.has('disabled_srv')).toBe(false)
    expect(byName.get('claude_srv')?.source).toBe('claude')
    expect(byName.get('project_srv')?.source).toBe('claude')
    const agySrv = byName.get('tasks_board')
    expect(agySrv?.transport).toBe('stdio')
    if (agySrv?.transport === 'stdio') {
      expect(agySrv.command).toBe(path.join(geminiRoot, 'config', 'plugins', 'tasks', 'bin', 'server'))
      expect(agySrv.args).toEqual(['--data', path.join(geminiRoot, 'plugin_data', 'tasks')])
    }

    // Confirm read-only: Codex config.toml is untouched and no lock/temp files were created.
    expect(await readFile(path.join(codexHome, 'config.toml'), 'utf8')).toBe(codexToml)
    expect(await readdir(codexHome)).toEqual(['config.toml'])
  })

  it('resolves SEP-1865 UI resources, enforces visibility, rejects bad URIs/MIME/oversized HTML, and pools stdio connections', async () => {
    const host = createMcpAppsHost({
      servers: [{
        name: 'demo',
        source: 'codex',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', MOCK_STDIO_SERVER_SCRIPT],
      }],
    })
    hosts.push(host)

    // 1. Standard _meta.ui.resourceUri + strict CSP sanitization + prefersBorder: false
    const resolved = await host.resolveToolUi({ serverName: 'demo', toolName: 'show_card' })
    expect(resolved.supported).toBe(true)
    if (resolved.supported) {
      expect(resolved.serverName).toBe('demo')
      expect(resolved.toolName).toBe('show_card')
      expect(resolved.resourceUri).toBe('ui://demo/card.html')
      expect(resolved.mimeType).toBe(MCP_APP_MIME_TYPE)
      expect(resolved.html).toContain('<h1>Demo Card</h1>')
      expect(resolved.prefersBorder).toBe(false)
      expect(resolved.visibility).toEqual(['model', 'app'])
      expect(resolved.csp).toEqual({
        connectDomains: ['https://api.example.com'],
        resourceDomains: ['https://cdn.example.com'],
        frameDomains: [],
        baseUriDomains: [],
      })
      expect(resolved.cspHeader).toContain("default-src 'none'")
      expect(resolved.cspHeader).toContain('connect-src https://api.example.com')
      expect(resolved.cspHeader).not.toContain('javascript:')
      expect(resolved.cspHeader).not.toContain('X-Inject')
    }

    // 2. Legacy flat _meta["ui/resourceUri"] + discovery without serverName
    const legacy = await host.resolveToolUi({ toolName: 'legacy_card' })
    expect(legacy.supported).toBe(true)
    if (legacy.supported) {
      expect(legacy.serverName).toBe('demo')
      expect(legacy.resourceUri).toBe('ui://demo/legacy.html')
      expect(legacy.prefersBorder).toBe(true)
    }

    // 3. Reject non-ui:// URIs (tool-declared and caller-supplied)
    expect(await host.resolveToolUi({ serverName: 'demo', toolName: 'bad_scheme' })).toEqual({
      supported: false,
      reason: 'invalid-resource-uri',
    })
    expect(
      await host.resolveToolUi({
        serverName: 'demo',
        toolName: 'show_card',
        resourceUri: 'https://evil.example/x.html',
      }),
    ).toEqual({
      supported: false,
      reason: 'invalid-resource-uri',
    })

    // 4. Reject non-mcp-app MIME type
    expect(await host.resolveToolUi({ serverName: 'demo', toolName: 'wrong_mime' })).toEqual({
      supported: false,
      reason: 'invalid-mime-type',
    })

    // 5. Reject > 10 MiB HTML
    expect(await host.resolveToolUi({ serverName: 'demo', toolName: 'oversized_app' })).toEqual({
      supported: false,
      reason: 'html-too-large',
    })

    // 6. tools/call visibility enforcement & connection pooling
    const appAllowed = await host.callTool({ serverName: 'demo', toolName: 'app_save', arguments: { count: 2 } })
    expect(appAllowed.ok).toBe(true)
    const bothAllowed = await host.callTool({ serverName: 'demo', toolName: 'default_both', arguments: { x: 1 } })
    expect(bothAllowed.ok).toBe(true)
    if (appAllowed.ok && bothAllowed.ok) {
      expect(appAllowed.result.structuredContent?.name).toBe('app_save')
      // Pooled connection reuses the exact same stdio child PID.
      expect(appAllowed.result.structuredContent?.pid).toBe(bothAllowed.result.structuredContent?.pid)
    }

    const modelDenied = await host.callTool({ serverName: 'demo', toolName: 'model_secret', arguments: {} })
    expect(modelDenied).toMatchObject({ ok: false, code: 'visibility-denied' })

    // 7. Same-server scoping rejects unknown server
    const crossServer = await host.callTool({ serverName: 'other_server', toolName: 'app_save', arguments: {} })
    expect(crossServer).toMatchObject({ ok: false, code: 'server-not-found' })

    // 8. listAppTools returns only tools with valid ui:// resources
    const summaries = await host.listAppTools()
    expect(summaries.map(item => item.toolName)).toEqual(['show_card', 'legacy_card', 'wrong_mime', 'oversized_app'])
  })

  it('supports Streamable HTTP SEP-1865 MCP servers including SSE responses and session IDs', async () => {
    let seenSessionIds: (string | undefined)[] = []
    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'DELETE') {
        res.writeHead(204)
        res.end()
        return
      }
      seenSessionIds.push(req.headers['mcp-session-id'] as string | undefined)
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number
        method: string
        params?: Record<string, unknown>
      }
      if (msg.id === undefined) {
        res.writeHead(202)
        res.end()
        return
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-http-1' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} } },
        }))
        return
      }
      if (msg.method === 'tools/list') {
        // Test SSE response framing per Streamable HTTP spec.
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          `event: message\ndata: ${
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [
                  {
                    name: 'http_widget',
                    _meta: { ui: { resourceUri: 'ui://http/widget.html', visibility: ['model', 'app'] } },
                  },
                  { name: 'http_model_only', _meta: { ui: { visibility: ['model'] } } },
                ],
              },
            })
          }\n\n`,
        )
        return
      }
      if (msg.method === 'resources/read') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            contents: [{
              uri: 'ui://http/widget.html',
              mimeType: MCP_APP_MIME_TYPE,
              text: '<!doctype html><html><body>HTTP Widget</body></html>',
              _meta: { ui: { csp: { connectDomains: ['https://http-api.example.com'] } } },
            }],
          },
        }))
        return
      }
      if (msg.method === 'tools/call') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: 'http-ok' }],
            structuredContent: { ok: true, input: msg.params?.arguments ?? {} },
          },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    const { port } = httpServer.address() as AddressInfo

    try {
      const host = createMcpAppsHost({
        servers: [{
          name: 'http_demo',
          source: 'claude',
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
        }],
      })
      hosts.push(host)

      const ui = await host.resolveToolUi({ serverName: 'http_demo', toolName: 'http_widget' })
      expect(ui.supported).toBe(true)
      if (ui.supported) {
        expect(ui.html).toContain('HTTP Widget')
        expect(ui.csp.connectDomains).toEqual(['https://http-api.example.com'])
      }

      const callOk = await host.callTool({
        serverName: 'http_demo',
        toolName: 'http_widget',
        arguments: { refresh: true },
      })
      expect(callOk).toEqual({
        ok: true,
        result: {
          content: [{ type: 'text', text: 'http-ok' }],
          structuredContent: { ok: true, input: { refresh: true } },
        },
      })

      const callDenied = await host.callTool({
        serverName: 'http_demo',
        toolName: 'http_model_only',
        arguments: {},
      })
      expect(callDenied).toMatchObject({ ok: false, code: 'visibility-denied' })

      // Verify Mcp-Session-Id from initialize was forwarded on subsequent requests.
      expect(seenSessionIds.slice(1).every(id => id === 'sess-http-1')).toBe(true)
    } finally {
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
    }
  })
})
