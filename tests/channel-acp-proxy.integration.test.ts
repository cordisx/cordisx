import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { createConnection, type Socket } from 'node:net'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { channelAcpEnvironment } from '../packages/cli/src/launcher/channel-acp-environment.js'

it.skipIf(!process.allowedNodeEnvironmentFlags.has('--use-env-proxy'))(
  'preserves Node proxy activation and NO_PROXY for an external runtime',
  async () => {
    let proxied = 0, direct = 0
    const sockets = new Set<Socket>()
    const proxy = createServer((_request, response) => {
      proxied++
      response.end('proxy')
    })
    const origin = createServer((_request, response) => {
      direct++
      response.end('origin')
    })
    await Promise.all([
      new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve)),
      new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve)),
    ])
    try {
      const proxyAddress = proxy.address(), originAddress = origin.address()
      if (!proxyAddress || typeof proxyAddress === 'string' || !originAddress || typeof originAddress === 'string') {
        throw new Error('fixture address unavailable')
      }
      proxy.on('connect', (_request, client, head) => {
        proxied++
        sockets.add(client)
        client.on('close', () => sockets.delete(client))
        const target = createConnection({ host: '127.0.0.1', port: originAddress.port }, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length) target.write(head)
          target.pipe(client).pipe(target)
        })
        target.on('error', () => client.destroy())
        client.on('error', () => target.destroy())
      })
      const env = channelAcpEnvironment(
        {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: `http://127.0.0.1:${proxyAddress.port}`,
          NO_PROXY: '',
          CHANNEL_SECRET: 'synthetic-private-value',
        },
        'dsh',
        'CHOSEN_KEY',
      )
      const run = promisify(execFile), url = `http://127.0.0.1:${originAddress.port}/test`
      const script = `fetch(${JSON.stringify(url)}).then(r=>r.text()).then(t=>process.stdout.write(t))`
      const throughProxy = await run(process.execPath, ['-e', script], { env, timeout: 5_000 })
      expect(['proxy', 'origin']).toContain(throughProxy.stdout)
      expect(proxied).toBe(1)
      expect(
        (await run(process.execPath, ['-e', script], { env: { ...env, NO_PROXY: '127.0.0.1' }, timeout: 5_000 }))
          .stdout,
      )
        .toBe('origin')
      expect(proxied).toBe(1)
      expect(direct).toBeGreaterThanOrEqual(1)
      expect(env.CHANNEL_SECRET).toBeUndefined()
    } finally {
      for (const socket of sockets) socket.destroy()
      proxy.closeAllConnections()
      origin.closeAllConnections()
      await Promise.all([
        new Promise<void>(resolve => proxy.close(() => resolve())),
        new Promise<void>(resolve => origin.close(() => resolve())),
      ])
    }
  },
)
