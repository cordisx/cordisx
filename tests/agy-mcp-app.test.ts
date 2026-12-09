import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { startAgyGatewayServer } from '../packages/cli/src/launcher/agy-gateway-server.js'
import {
  CORDISX_MCP_APP_MIME_TYPE,
  CORDISX_MCP_APP_URI,
  createAgyMcpHttpHandler,
  removeCordisXAgyMcpPlugin,
  runAgyMcpStdioServer,
  stageCordisXAgyMcpPlugin,
} from '../packages/cli/src/launcher/agy-mcp-app.js'

const tempRoots: string[] = []
const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()?.().catch(() => undefined)
  }
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

describe('CordisX Native Antigravity MCP App (cordisx-agy-mcp)', () => {
  it('serves ui://cordisx/manager.html with global + aux_pane entrypoints, bare-origin CSP, and live hot-switch tools over Stdio and Streamable HTTP', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-mcp-'))
    tempRoots.push(root)
    const configPath = path.join(root, 'config.json')
    await writeFile(
      configPath,
      JSON.stringify({
        ...createDefaultHomeConfig(),
        providers: [
          {
            id: 'aiden',
            kind: 'model-service',
            displayName: 'Aiden',
            baseUrl: 'https://aiden.example/v1',
            apiKeyEnv: 'K',
            protocols: ['openai-responses'],
            models: { codex: ['gpt-5.4', 'claude-sonnet-4-6'] },
          },
          {
            id: 'fm-doubao',
            kind: 'model-service',
            displayName: '豆包工作（fakemodel）',
            baseUrl: 'https://doubao.example/v1',
            apiKeyEnv: 'K',
            protocols: ['openai-responses'],
            models: { codex: ['doubao-seed-2.0'] },
          },
        ],
        environmentVariables: [{ name: 'K', value: 'TOKEN', enabled: true }],
      }),
      { mode: 0o600 },
    )

    const gw = await startAgyGatewayServer({
      profileRoot: path.join(root, 'profile'),
      profileId: 'default',
      configPath,
      environment: { HOME: root, CORDISX_HOME: root },
      initialServiceId: 'aiden',
      initialModelId: 'gpt-5.4',
      getWebOrigin: () => 'http://127.0.0.1:57870',
    })
    closers.push(() => gw.close())
    gw.setMcpHttpHandler(createAgyMcpHttpHandler(gw))

    // 1. Exercise full Stdio JSON-RPC 2.0 flow
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const lines: Record<string, unknown>[] = []
    let partial = ''
    stdout.on('data', (chunk: Buffer) => {
      partial += chunk.toString('utf8')
      let idx = partial.indexOf('\n')
      while (idx >= 0) {
        const line = partial.slice(0, idx).trim()
        partial = partial.slice(idx + 1)
        if (line) lines.push(JSON.parse(line) as Record<string, unknown>)
        idx = partial.indexOf('\n')
      }
    })

    const serverPromise = runAgyMcpStdioServer(gw, { input: stdin, output: stdout })

    const sendStdio = (msg: Record<string, unknown>) => {
      stdin.write(`${JSON.stringify(msg)}\n`)
    }
    sendStdio({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    sendStdio({ jsonrpc: '2.0', method: 'notifications/initialized' })
    sendStdio({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    sendStdio({ jsonrpc: '2.0', id: 3, method: 'resources/list' })
    sendStdio({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: CORDISX_MCP_APP_URI } })
    sendStdio({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'open_cordisx', arguments: {} } })
    sendStdio({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'agy_set_provider', arguments: { serviceId: 'fm-doubao', modelId: 'doubao-seed-2.0' } },
    })
    stdin.end()
    await serverPromise

    expect(lines.map(item => item.id)).toEqual([1, 2, 3, 4, 5, 6])

    const toolsResult = (lines.find(l => l.id === 2)?.result ?? {}) as { tools: Record<string, unknown>[] }
    const openTool = toolsResult.tools.find(t => t.name === 'open_cordisx')!
    expect(openTool._meta).toEqual({
      ui: {
        resourceUri: 'ui://cordisx/manager.html',
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'CordisX' },
          { type: 'aux_pane', title: 'CordisX' },
        ],
      },
    })

    const readResult = (lines.find(l => l.id === 4)?.result ?? {}) as {
      contents: { uri: string; mimeType: string; text: string; _meta: Record<string, unknown> }[]
    }
    const content = readResult.contents[0]!
    expect(content.uri).toBe(CORDISX_MCP_APP_URI)
    expect(content.mimeType).toBe(CORDISX_MCP_APP_MIME_TYPE)
    expect(content.text).toContain('data-cordisx-mcp-app="true"')
    expect(content.text).toContain('ui/initialize')
    expect(content.text).toContain('豆包工作（fakemodel）')
    const metaUi = content._meta.ui as { csp: { frameDomains: string[]; connectDomains: string[] } }
    for (const domain of [...metaUi.csp.frameDomains, ...metaUi.csp.connectDomains]) {
      // Antigravity requires bare origins (no paths or trailing slashes).
      expect(domain).toMatch(/^https?:\/\/127\.0\.0\.1:\d+$/u)
    }
    expect(content._meta['com.google.antigravity/ui']).toEqual({ appOrigin: 'agy-mcp-app' })

    // Verify tool #6 hot-switched the gateway active route to fm-doubao!
    expect((await gw.getState()).active).toMatchObject({
      serviceId: 'fm-doubao',
      modelId: 'doubao-seed-2.0',
      serviceLabel: '豆包工作（fakemodel）',
    })

    // Tool results can reach model context and must never carry the embed capability;
    // the app resource (rendered only into the MCP App view) does carry it.
    const liveToken = (await gw.getState()).embedToken
    expect(liveToken.length).toBeGreaterThanOrEqual(24)
    for (const id of [5, 6]) {
      expect(JSON.stringify(lines.find(l => l.id === id)?.result)).not.toContain(liveToken)
      expect(JSON.stringify(lines.find(l => l.id === id)?.result)).not.toContain('embedToken')
    }
    expect(content.text).toContain(liveToken)

    // 2. Streamable HTTP `POST /mcp` on the HTTPS gateway requires the control token.
    const callMcp = async (authorization?: string) =>
      await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const payload = Buffer.from(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'tools/call',
            params: { name: 'agy_set_provider', arguments: { serviceId: 'aiden', modelId: 'gpt-5.4' } },
          }),
        )
        const url = new URL('/mcp', gw.binding.gatewayUrl)
        const req = httpsRequest(
          url,
          {
            method: 'POST',
            ca: gw.tls.caCertPem,
            headers: {
              'content-type': 'application/json',
              'content-length': String(payload.length),
              ...(authorization ? { authorization } : {}),
            },
          },
          res => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
              }))
          },
        )
        req.on('error', reject)
        req.end(payload)
      })

    for (const authorization of [undefined, `Bearer ${gw.gatewayToken}`, 'Bearer cx_agy_ctl_wrong']) {
      const denied = await callMcp(authorization)
      expect(denied.status).toBe(401)
    }
    // A rejected call must not have re-routed Antigravity's upstream.
    expect((await gw.getState()).active?.serviceId).toBe('fm-doubao')

    const httpReply = await callMcp(`Bearer ${gw.controlToken}`)
    expect(httpReply.status).toBe(200)
    expect(httpReply.body.id).toBe(99)
    expect(JSON.stringify(httpReply.body.result)).toContain('Aiden')
    expect(JSON.stringify(httpReply.body.result)).not.toContain(liveToken)
    expect((await gw.getState()).active).toMatchObject({ serviceId: 'aiden', modelId: 'gpt-5.4' })
  })

  it('stages CordisX MCP plugin with .cordisx-managed.json and never clobbers unowned plugin directories', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-plugin-stage-'))
    tempRoots.push(root)
    const geminiRoot = path.join(root, 'gemini')

    const first = await stageCordisXAgyMcpPlugin({
      geminiRoot,
      cordisxHomeDir: path.join(root, 'cordisx-home'),
      profileId: 'default',
      cliInvocation: ['/usr/local/bin/node', '/opt/cordisx/bin.js'],
    })
    expect(first.status).toBe('staged')
    const mcpCfg = JSON.parse(await readFile(path.join(first.pluginDir, 'mcp_config.json'), 'utf8'))
    expect(mcpCfg.mcpServers.cordisx).toMatchObject({
      command: '/usr/local/bin/node',
      args: ['/opt/cordisx/bin.js', 'agy', 'mcp-serve', '--profile', 'default'],
    })

    expect(await removeCordisXAgyMcpPlugin(geminiRoot)).toBe(true)

    // Create an unowned directory without `.cordisx-managed.json` and prove CordisX never overwrites or removes it!
    const unownedDir = path.join(geminiRoot, 'config', 'plugins', 'cordisx')
    await mkdir(unownedDir, { recursive: true })
    await writeFile(path.join(unownedDir, 'custom.txt'), 'user-owned')

    const second = await stageCordisXAgyMcpPlugin({
      geminiRoot,
      cordisxHomeDir: path.join(root, 'cordisx-home'),
      profileId: 'default',
      cliInvocation: ['/usr/local/bin/node', '/opt/cordisx/bin.js'],
    })
    expect(second.status).toBe('skipped-unowned')
    expect(await removeCordisXAgyMcpPlugin(geminiRoot)).toBe(false)
    expect(await readFile(path.join(unownedDir, 'custom.txt'), 'utf8')).toBe('user-owned')
  })
})
