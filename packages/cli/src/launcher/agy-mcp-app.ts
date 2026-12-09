import { chmod, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import readline from 'node:readline'
import type { AgyGatewayPublicState } from './agy-gateway-server.js'
import { buildAgyMcpCspDomains, renderCordisXMcpAppHtml } from './agy-mcp-app-html.js'

export { buildAgyMcpCspDomains, renderCordisXMcpAppHtml }

export const CORDISX_MCP_APP_URI = 'ui://cordisx/manager.html'
export const CORDISX_MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'
export const CORDISX_MCP_PLUGIN_MARKER = '.cordisx-managed.json'

export interface AgyMcpStateProvider {
  getState(forceRefresh?: boolean): Promise<AgyGatewayPublicState>
  setActiveProvider(input: { readonly serviceId: string; readonly modelId?: string }): Promise<AgyGatewayPublicState>
}

interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: unknown
}

interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Tool results may reach model context: never include the embed capability there. */
function toolVisibleState(state: AgyGatewayPublicState): Omit<AgyGatewayPublicState, 'embedToken'> {
  const { embedToken: _embedToken, ...rest } = state
  return rest
}

export function createAgyMcpRpcDispatcher(provider: AgyMcpStateProvider) {
  const toolsList = [
    {
      name: 'open_cordisx',
      title: 'CordisX',
      description:
        'Open the CordisX Web Manager and live Multi-Provider Model Switcher in Antigravity sidebar or auxiliary pane.',
      inputSchema: {
        type: 'object',
        properties: {
          route: {
            type: 'string',
            description: 'Optional Manager path to open (defaults to /manager/plugins).',
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: {
          resourceUri: CORDISX_MCP_APP_URI,
          visibility: ['model', 'app'],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'CordisX' },
            { type: 'aux_pane', title: 'CordisX' },
          ],
        },
      },
    },
    {
      name: 'agy_get_provider',
      title: 'Get CordisX Active Model Provider',
      description:
        'Read the active CordisX model service, model, and available cross-app/managed services for Antigravity.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: {
          visibility: ['model', 'app'],
        },
      },
    },
    {
      name: 'agy_set_provider',
      title: 'Switch CordisX Active Model Provider',
      description: 'Hot-switch the active CordisX model service and model for Antigravity without restarting the App.',
      inputSchema: {
        type: 'object',
        properties: {
          serviceId: {
            type: 'string',
            description: 'Target model service ID (e.g. aiden, fm-ark, fm-doubao, deepseek, openrouter, opencode-go).',
          },
          modelId: {
            type: 'string',
            description: 'Optional target model ID within the selected service.',
          },
        },
        required: ['serviceId'],
        additionalProperties: false,
      },
      _meta: {
        ui: {
          visibility: ['model', 'app'],
        },
      },
    },
  ]

  const buildResourceDescriptor = (state: AgyGatewayPublicState) => {
    const csp = buildAgyMcpCspDomains(state)
    return {
      uri: CORDISX_MCP_APP_URI,
      name: 'CordisX Manager',
      description: 'CordisX Web Manager and Live Provider/Model Switcher for Antigravity',
      mimeType: CORDISX_MCP_APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
          csp,
        },
        'com.google.antigravity/ui': {
          appOrigin: 'agy-mcp-app',
        },
      },
    }
  }

  return async function dispatchMcpMessage(raw: unknown): Promise<JsonRpcResponse | undefined> {
    const msg = asRecord(raw) as JsonRpcRequest | undefined
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      }
    }

    // Notifications carry no `id` and expect no response.
    if (msg.id === undefined) return undefined
    const id = msg.id

    try {
      if (msg.method === 'initialize') {
        const params = asRecord(msg.params)
        const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26'
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
            },
            serverInfo: {
              name: 'cordisx-agy-mcp',
              version: '1.0.0',
            },
          },
        }
      }

      if (msg.method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} }
      }

      if (msg.method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: toolsList } }
      }

      if (msg.method === 'resources/list') {
        const state = await provider.getState()
        return {
          jsonrpc: '2.0',
          id,
          result: { resources: [buildResourceDescriptor(state)] },
        }
      }

      if (msg.method === 'resources/templates/list') {
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
      }

      if (msg.method === 'resources/read') {
        const params = asRecord(msg.params)
        if (params?.uri !== CORDISX_MCP_APP_URI) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown resource URI: ${String(params?.uri ?? '')}` },
          }
        }
        const state = await provider.getState()
        const descriptor = buildResourceDescriptor(state)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{
              uri: CORDISX_MCP_APP_URI,
              mimeType: CORDISX_MCP_APP_MIME_TYPE,
              text: renderCordisXMcpAppHtml(state),
              _meta: descriptor._meta,
            }],
          },
        }
      }

      if (msg.method === 'tools/call') {
        const params = asRecord(msg.params)
        const name = typeof params?.name === 'string' ? params.name : ''
        const args = asRecord(params?.arguments) ?? {}

        if (name === 'open_cordisx') {
          const route = typeof args.route === 'string' && args.route.startsWith('/')
            ? args.route
            : '/manager/plugins'
          const state = await provider.getState()
          const activeText = state.active
            ? `Active route: ${state.active.serviceLabel} / ${state.active.modelLabel} (${state.active.serviceId}/${state.active.modelId})`
            : 'No active model service selected'
          const webText = state.webOrigin ? `Web Manager: ${state.webOrigin}${route}` : 'Web Manager: unavailable'
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `CordisX opened (${route}). ${activeText}. ${webText}` }],
              structuredContent: {
                route,
                state: toolVisibleState(state),
              },
            },
          }
        }

        if (name === 'agy_get_provider') {
          const state = await provider.getState(true)
          const summary = state.active
            ? `Active: ${state.active.serviceLabel} (${state.active.serviceId}) -> ${state.active.modelLabel} (${state.active.modelId}). Services: ${
              state.services.map(s => `${s.displayName} [${s.id}]`).join(', ')
            }`
            : 'No active model service available.'
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: summary }],
              structuredContent: { state: toolVisibleState(state) },
            },
          }
        }

        if (name === 'agy_set_provider') {
          if (typeof args.serviceId !== 'string' || !args.serviceId.trim()) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: 'serviceId is required' }],
              },
            }
          }
          const state = await provider.setActiveProvider({
            serviceId: args.serviceId.trim(),
            ...(typeof args.modelId === 'string' && args.modelId.trim() ? { modelId: args.modelId.trim() } : {}),
          })
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: state.active
                  ? `Switched CordisX active route to ${state.active.serviceLabel} / ${state.active.modelLabel} (${state.active.serviceId}/${state.active.modelId}).`
                  : 'Provider updated.',
              }],
              structuredContent: { state: toolVisibleState(state) },
            },
          }
        }

        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${name}` },
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
}

/** Streamable HTTP MCP handler (`POST /mcp`, `GET /mcp`, `DELETE /mcp`) for Antigravity remote/loopback MCP config. */
export function createAgyMcpHttpHandler(provider: AgyMcpStateProvider) {
  const dispatch = createAgyMcpRpcDispatcher(provider)
  return async function handleMcpHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'DELETE') {
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === 'GET') {
      res.writeHead(405, { allow: 'POST, DELETE' })
      res.end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' })
      res.end()
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const part of req) {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
      bytes += chunk.length
      if (bytes > 2 * 1024 * 1024) {
        res.writeHead(413, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large' } }))
        return
      }
      chunks.push(chunk)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
      return
    }

    if (Array.isArray(parsed)) {
      const replies = (await Promise.all(parsed.map(item => dispatch(item)))).filter(Boolean)
      if (replies.length === 0) {
        res.writeHead(202)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(replies))
      return
    }

    const reply = await dispatch(parsed)
    if (!reply) {
      res.writeHead(202)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(reply))
  }
}

/** Run `cordisx-agy-mcp` over Stdio (newline-delimited JSON-RPC 2.0 per MCP Stdio transport). */
export async function runAgyMcpStdioServer(
  provider: AgyMcpStateProvider,
  io: {
    readonly input?: NodeJS.ReadableStream
    readonly output?: NodeJS.WritableStream
  } = {},
): Promise<void> {
  const input = io.input ?? process.stdin
  const output = io.output ?? process.stdout
  const dispatch = createAgyMcpRpcDispatcher(provider)

  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  const pending = new Set<Promise<void>>()

  await new Promise<void>(resolve => {
    rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed) return
      const task = (async () => {
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          output.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
          )
          return
        }
        const reply = await dispatch(parsed)
        if (reply !== undefined) {
          output.write(`${JSON.stringify(reply)}\n`)
        }
      })()
      pending.add(task)
      void task.finally(() => pending.delete(task))
    })
    rl.once('close', () => resolve())
  })
  await Promise.allSettled([...pending])
}

/** Create a remote gateway-backed `AgyMcpStateProvider` used by spawned `cordisx agy mcp-serve` stdio children. */
export function createGatewayHttpMcpStateProvider(input: {
  readonly gatewayUrl: string
  readonly controlToken: string
  readonly caCertPem?: string
}): AgyMcpStateProvider {
  const requestControl = async (pathname: string, method: 'GET' | 'POST', body?: Record<string, unknown>) => {
    const { request: httpsReq } = await import('node:https')
    const url = new URL(pathname, input.gatewayUrl)
    return await new Promise<AgyGatewayPublicState>((resolve, reject) => {
      const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : undefined
      const req = httpsReq(
        url,
        {
          method,
          ...(input.caCertPem ? { ca: input.caCertPem } : {}),
          headers: {
            authorization: `Bearer ${input.controlToken}`,
            ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
          },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
              if ((res.statusCode ?? 500) >= 400) {
                const errObj = asRecord(parsed.error)
                reject(new Error(typeof errObj?.message === 'string' ? errObj.message : `HTTP ${res.statusCode}`))
                return
              }
              resolve(parsed as unknown as AgyGatewayPublicState)
            } catch (error) {
              reject(error)
            }
          })
        },
      )
      req.on('error', reject)
      req.end(payload)
    })
  }

  return {
    async getState(forceRefresh = false) {
      return await requestControl(`/cordisx/agy/v1/state${forceRefresh ? '?refresh=1' : ''}`, 'GET')
    },
    async setActiveProvider(selection) {
      return await requestControl('/cordisx/agy/v1/provider', 'POST', selection)
    },
  }
}

/**
 * Stages a self-contained Antigravity plugin (`<geminiRoot>/config/plugins/cordisx/`)
 * marked with `.cordisx-managed.json` so non-CordisX directories are never clobbered.
 */
export async function stageCordisXAgyMcpPlugin(options: {
  readonly geminiRoot: string
  readonly cordisxHomeDir: string
  readonly profileId: string
  readonly cliInvocation: readonly [string, ...string[]]
}): Promise<{ readonly status: 'staged' | 'skipped-unowned'; readonly pluginDir: string }> {
  const pluginDir = path.join(options.geminiRoot, 'config', 'plugins', 'cordisx')
  const markerPath = path.join(pluginDir, CORDISX_MCP_PLUGIN_MARKER)

  const existingDir = await lstat(pluginDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (existingDir) {
    if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
      return { status: 'skipped-unowned', pluginDir }
    }
    const marker = await readFile(markerPath, 'utf8').catch(() => undefined)
    if (!marker) {
      return { status: 'skipped-unowned', pluginDir }
    }
  }

  await mkdir(path.join(pluginDir, 'assets'), { recursive: true, mode: 0o700 })
  const [command, ...baseArgs] = options.cliInvocation
  const mcpConfig = {
    mcpServers: {
      cordisx: {
        command,
        args: [...baseArgs, 'agy', 'mcp-serve', '--profile', options.profileId],
        env: {
          CORDISX_HOME: options.cordisxHomeDir,
        },
      },
    },
  }
  const pluginManifest = {
    name: 'cordisx',
    description: 'CordisX Web Manager and Live Multi-Provider Switcher for Antigravity',
    homepage: 'https://cordisx.github.io',
  }
  const logoSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="#4F46E5" stroke-width="2"/><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(-28 12 12)" stroke="#06B6D4" stroke-width="1.6"/><circle cx="12" cy="12" r="2.4" fill="#10B981"/></svg>\n'

  await writeFile(
    markerPath,
    `${JSON.stringify({ schemaVersion: 1, owner: 'cordisx', profileId: options.profileId }, null, 2)}\n`,
    { mode: 0o600 },
  )
  await writeFile(path.join(pluginDir, 'plugin.json'), `${JSON.stringify(pluginManifest, null, 2)}\n`, { mode: 0o600 })
  await writeFile(path.join(pluginDir, 'mcp_config.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`, { mode: 0o600 })
  await writeFile(path.join(pluginDir, 'assets', 'logo.svg'), logoSvg, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(pluginDir, 0o700)
  return { status: 'staged', pluginDir }
}

export async function removeCordisXAgyMcpPlugin(geminiRoot: string): Promise<boolean> {
  const pluginDir = path.join(geminiRoot, 'config', 'plugins', 'cordisx')
  const markerPath = path.join(pluginDir, CORDISX_MCP_PLUGIN_MARKER)
  try {
    const raw = JSON.parse(await readFile(markerPath, 'utf8')) as { readonly owner?: unknown }
    if (raw.owner !== 'cordisx') return false
    await rm(pluginDir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}
