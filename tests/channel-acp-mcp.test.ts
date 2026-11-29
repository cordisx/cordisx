import { expect, it } from 'vitest'
import { parseHomeMcpConfig } from '../packages/cli/src/config/home-config-mcp.js'
import { channelAcpMcp } from '../packages/cli/src/launcher/channel-acp-mcp.js'

it('projects configured MCP servers and per-runtime overrides into ACP', async () => {
  const config = parseHomeMcpConfig({
    servers: {
      local: {
        type: 'stdio',
        command: process.execPath,
        args: ['server.js'],
        cwd: 'tools',
        env: { TOKEN: { env: 'MCP_KEY' } },
      },
      remote: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { env: 'MCP_KEY' } } },
    },
    apps: { agy: { remote: null }, dsh: {} },
  })
  const env = { MCP_KEY: 'test-secret' }
  const dsh = await channelAcpMcp(config, 'dsh', env, '/tmp', { http: true })
  expect(dsh).toEqual([
    expect.objectContaining({
      name: 'local',
      command: process.execPath,
      env: [{ name: 'TOKEN', value: 'test-secret' }],
    }),
    {
      type: 'http',
      name: 'remote',
      url: 'https://example.test/mcp',
      headers: [{ name: 'Authorization', value: 'test-secret' }],
    },
  ])
  const local = dsh[0] as { args: string[] }
  expect(local.args).toContain('/tmp/tools')
  expect(local.args.join(' ')).not.toContain('test-secret')
  expect(await channelAcpMcp(config, 'agy', env, '/tmp', {})).toHaveLength(1)
  await expect(channelAcpMcp(config, 'dsh', env, '/tmp', {})).rejects.toThrow('ACP_MCP_HTTP_UNSUPPORTED')
  await expect(channelAcpMcp(config, 'dsh', {}, '/tmp', { http: true })).rejects.toThrow(
    'ACP_MCP_ENVIRONMENT_UNAVAILABLE',
  )
})

it('rejects missing MCP executables and invalid URLs before session creation', async () => {
  const missing = parseHomeMcpConfig({ servers: { bad: { type: 'stdio', command: '/does-not-exist/cordisx-mcp' } } })
  await expect(channelAcpMcp(missing, 'dsh', {}, '/tmp', {})).rejects.toThrow('ACP_MCP_EXECUTABLE_UNAVAILABLE')
  const badUrl = parseHomeMcpConfig({ servers: { bad: { type: 'http', url: 'file:///tmp/test' } } })
  await expect(channelAcpMcp(badUrl, 'dsh', {}, '/tmp', { http: true })).rejects.toThrow('ACP_MCP_URL_INVALID')
})
