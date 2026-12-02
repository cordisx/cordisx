import { request } from 'node:http'
import { expect, it } from 'vitest'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

const owner = {
  appId: 'codex',
  profileId: 'fixture',
  generation: 'owner-1',
  isCurrent: async () => true,
  request: async () => ({ status: 'ok' }),
}

it('opens independent local sessions from the normal address', async () => {
  const web = await startManagerWeb(owner as never)
  try {
    const create = () =>
      fetch(`${web.origin}/api/session`, {
        method: 'POST',
        headers: { origin: web.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
    const responses = await Promise.all([create(), create()])
    expect(responses.map(response => response.status)).toEqual([200, 200])
    const sessions = await Promise.all(responses.map(response => response.json())) as Array<{
      token: string
      resumeId: string
    }>
    expect(sessions[0]!.token).not.toBe(sessions[1]!.token)
    for (const session of sessions) {
      const state = await fetch(`${web.origin}/api/state`, { headers: { authorization: `Bearer ${session.token}` } })
      expect(state.status).toBe(200)
    }
    const expired = await fetch(`${web.origin}/api/session/resume/${'e'.repeat(64)}`, {
      method: 'POST',
      headers: { origin: web.origin, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(expired.status).toBe(401)
    expect(await expired.json()).toEqual({ error: 'RESUME_EXPIRED' })
    const missingCookie = await fetch(`${web.origin}/api/session/resume/${sessions[0]!.resumeId}`, {
      method: 'POST',
      headers: { origin: web.origin, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(missingCookie.status).toBe(401)
    expect(await missingCookie.json()).toEqual({ error: 'RESUME_EXPIRED' })
  } finally {
    await web.close()
  }
})

it('retires an unused local session before retrying the same interrupted page load', async () => {
  const web = await startManagerWeb(owner as never)
  try {
    const start = () =>
      fetch(`${web.origin}/api/session`, {
        method: 'POST',
        headers: { origin: web.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true, attempt: 'd'.repeat(64) }),
      })
    const first = await start()
    expect(first.status).toBe(200)
    const old = await first.json() as { token: string; resumeId: string }
    const second = await start()
    expect(second.status).toBe(200)
    const current = await second.json() as { token: string; resumeId: string }
    expect(current.token).not.toBe(old.token)
    expect(current.resumeId).not.toBe(old.resumeId)
    expect(second.headers.get('set-cookie')).toContain(`Path=/api/session/resume/${old.resumeId}`)
    const state = (token: string) => fetch(`${web.origin}/api/state`, { headers: { authorization: `Bearer ${token}` } })
    expect((await state(old.token)).status).toBe(401)
    expect((await state(current.token)).status).toBe(200)
  } finally {
    await web.close()
  }
})

it('does not enable direct access on an explicitly configured public ingress', async () => {
  const publicOrigin = 'https://manager.example.test'
  const web = await startManagerWeb(owner as never, { publicOrigin })
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const outgoing = request(`${web.localOrigin}/api/session`, {
        method: 'POST',
        headers: { host: new URL(publicOrigin).host, origin: publicOrigin, 'content-type': 'application/json' },
      }, response => {
        response.resume()
        response.once('end', () => resolve(response.statusCode))
      })
      outgoing.once('error', reject)
      outgoing.end(JSON.stringify({ direct: true, resume: true }))
    })
    expect(status).toBe(401)
  } finally {
    await web.close()
  }
})
