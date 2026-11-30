import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { managerChildEnvironment } from '../packages/cli/src/cli/manager-supervisor.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { assertOwnedServicesStopped, captureOwnedService } from './fixtures/owned-service-cleanup.js'

const exec = promisify(execFile)

it('starts and retires the configured Web ingress with the service owner', async () => {
  const home = await mkdtemp('/tmp/cx-service-web-deployment-')
  const env = managerChildEnvironment(process.env, 'unused')
  delete env.CORDISX_MANAGER_CHILD_KEY
  // Source mode permits a lightweight local check without overwriting a shared build.
  const source = process.env.CORDISX_TEST_SERVICE_SOURCE === '1'
  const cli = path.resolve(source ? 'packages/cli/src/cli.ts' : 'packages/cli/dist/src/cli.js')
  const reservation = createServer()
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve))
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('fixture listener unavailable')
  const origin = `https://manager.example.test:${address.port}`
  const host = new URL(origin).host
  await new Promise<void>(resolve => reservation.close(() => resolve()))
  const deployment = path.join(home, 'web-deployment.json')
  Object.assign(env, {
    HOME: home,
    CODEX_HOME: path.join(home, 'codex'),
    CORDISX_HOME: home,
    CORDISX_MODEL_API_PORT: '0',
    CORDISX_WEB_DEPLOYMENT: deployment,
  })
  const run = async (...args: string[]) =>
    await exec(process.execPath, [...(source ? ['--import', 'tsx'] : []), cli, ...args], { env, timeout: 30_000 })
  const send = async (
    target: string,
    options: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) =>
    await new Promise<{ status: number | undefined; headers: import('node:http').IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const outgoing = request({
          hostname: '127.0.0.1',
          port: address.port,
          path: target,
          method: options.method ?? 'GET',
          headers: { host, ...options.headers },
        }, response => {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', chunk => body += chunk)
          response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }))
          response.on('error', reject)
        })
        outgoing.on('error', reject).end(options.body)
      },
    )
  let startupRequested = false
  const owners: Awaited<ReturnType<typeof captureOwnedService>>[] = []
  try {
    await writeFile(path.join(home, 'config.json'), JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
    await expect(run('web', '--print-url')).rejects.toMatchObject({
      stderr: expect.stringContaining('MANAGER_SERVICE_WEB_UNAVAILABLE'),
    })
    await writeFile(
      deployment,
      JSON.stringify({
        publicOrigin: origin,
        listeners: [{ host: '127.0.0.1', port: address.port }],
      }),
      { mode: 0o600 },
    )
    startupRequested = true
    const started = JSON.parse((await run('start', '--mode', 'service', '--json')).stdout)
    owners.push(await captureOwnedService(home))
    expect(started).toMatchObject({ status: 'ready', mode: 'service', webStatus: 'ready', webOrigin: origin })
    // The loopback HTTP request represents the backend of an HTTPS proxy.
    expect((await send('/')).status).toBe(200)
    expect((await send('/api/state')).status).toBe(401)
    expect((await send('/api/state', { headers: { origin: 'http://example.test' } })).status)
      .toBe(403)
    expect(JSON.parse((await run('start', '--mode', 'service', '--json')).stdout)).toMatchObject({
      status: 'ready',
      pid: started.pid,
      webOrigin: origin,
    })

    // An explicit request for the already-selected deployment reuses the
    // service-owned listener; it does not start another gateway process.
    expect(JSON.parse((await run('manager', 'start', '--deployment', deployment)).stdout))
      .toMatchObject({ status: 'running' })
    const link = (await run('web', '--print-url')).stdout.trim().split(' ').at(-1)!
    expect(new URL(link).origin).toBe(origin)
    const token = new URL(link).hash.slice(1)
    const exchange = () =>
      send('/api/session', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ token, resume: true }),
      })
    const admitted = await exchange()
    expect(admitted.status).toBe(200)
    const session = JSON.parse(admitted.body) as { token: string; resumeId: string }
    expect(session.token).toMatch(/^[a-f0-9]{64}$/u)
    expect(admitted.headers['set-cookie']?.[0]).toContain('Secure')
    const resumeCookie = admitted.headers['set-cookie']![0]!.split(';')[0]!
    expect((await exchange()).status).toBe(401)
    expect(
      (await send('/api/state', {
        headers: { authorization: `Bearer ${session.token}` },
      })).status,
    ).toBe(200)
    const openRenderer = async (bearer: string) =>
      await send('/api/renderer/open', {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: '{}',
      })
    expect((await openRenderer(session.token)).status).toBe(200)
    await run('stop', '--mode', 'service', '--json')
    await expect(send('/')).rejects.toThrow()

    const restarted = JSON.parse((await run('start', '--mode', 'service', '--json')).stdout)
    owners.push(await captureOwnedService(home))
    expect(restarted).toMatchObject({ status: 'ready', mode: 'service', webOrigin: origin })
    expect(restarted.pid).not.toBe(started.pid)
    const recovered = await send(`/api/session/resume/${session.resumeId}`, {
      method: 'POST',
      headers: { origin, cookie: resumeCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ attempt: 'c'.repeat(64) }),
    })
    expect(recovered.status).toBe(200)
    const next = JSON.parse(recovered.body) as { token: string; resumeId: string }
    expect(next.token).not.toBe(session.token)
    expect((await send('/api/state', { headers: { authorization: `Bearer ${next.token}` } })).status).toBe(200)
    expect((await openRenderer(next.token)).status).toBe(200)
    await run('stop', '--mode', 'service', '--json')

    env.CORDISX_WEB_ENABLED = '0'
    const headless = JSON.parse((await run('start', '--mode', 'service', '--json')).stdout)
    owners.push(await captureOwnedService(home))
    expect(headless).toMatchObject({ status: 'ready', mode: 'service', webStatus: 'disabled' })
    expect(headless.webOrigin).toBeUndefined()
    expect(JSON.parse((await run('manager', 'status')).stdout)).toMatchObject({ status: 'stopped' })
    await expect(run('manager', 'open', '--print-url')).rejects.toMatchObject({
      stderr: expect.stringContaining('MANAGER_SERVICE_WEB_DISABLED'),
    })
    await expect(run('web', '--print-url')).rejects.toMatchObject({
      stderr: expect.stringContaining('MANAGER_SERVICE_WEB_UNAVAILABLE'),
    })
    await run('stop', '--mode', 'service', '--json')
  } finally {
    await run('stop', '--mode', 'service', '--json').catch(() => undefined)
    await assertOwnedServicesStopped(home, owners, startupRequested)
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 120_000)
