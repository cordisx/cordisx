import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { startChannelClaudeRoute } from '../packages/cli/src/launcher/channel-claude-route.js'

it('forwards a selected Claude service with its bearer credential and rejects other loopback paths', async () => {
  const seen: { url?: string; authorization?: string; extraKey?: string; body: string }[] = []
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.url?.includes('redirect=true')) {
      response.writeHead(302, { location: 'https://other.example/credentials' }).end()
      return
    }
    seen.push({
      url: request.url,
      authorization: request.headers.authorization,
      extraKey: request.headers['x-api-key'] as string | undefined,
      body: Buffer.concat(chunks).toString(),
    })
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('event: one\n')
    response.end('event: two\n')
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  const relay = await startChannelClaudeRoute(`http://127.0.0.1:${address.port}/provider?base=1`, 'PRIVATE_TEST_KEY')
  try {
    expect(relay.baseUrl).not.toContain('PRIVATE_TEST_KEY')
    const unauthorized = await fetch(new URL('/wrong/v1/messages', relay.baseUrl), { method: 'POST' })
    expect(unauthorized.status).toBe(404)
    expect(seen).toHaveLength(0)
    const result = await fetch(`${relay.baseUrl}/v1/messages?beta=true`, {
      method: 'POST',
      body: 'fixture',
      headers: { authorization: 'Bearer acp-proxy', 'x-api-key': 'wrong-key' },
    })
    expect(await result.text()).toBe('event: one\nevent: two\n')
    expect(seen).toEqual([{
      url: '/provider/v1/messages?base=1&beta=true',
      authorization: 'Bearer PRIVATE_TEST_KEY',
      extraKey: undefined,
      body: 'fixture',
    }])
    const redirect = await fetch(`${relay.baseUrl}/v1/messages?redirect=true`, { method: 'POST' })
    expect(redirect.status).toBe(502)
    expect(redirect.headers.get('location')).toBeNull()
    expect(seen).toHaveLength(1)
  } finally {
    await relay.close()
    upstream.closeAllConnections()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

it('rejects credentials and endpoints that cannot be safely forwarded', async () => {
  await expect(startChannelClaudeRoute('https://user:pass@example.test', 'key')).rejects.toThrow(
    'CLAUDE_ROUTE_URL_INVALID',
  )
  await expect(startChannelClaudeRoute('https://example.test', 'key\ninjected')).rejects.toThrow(
    'CLAUDE_ROUTE_CREDENTIAL_INVALID',
  )
})
