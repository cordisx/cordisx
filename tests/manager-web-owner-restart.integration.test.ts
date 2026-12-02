import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ManagerRecoveryStore } from '../packages/cli/src/cli/manager-recovery-store.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

it('keeps the local Web address and reconnects a browser after the service owner changes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-owner-restart-'))
  const owner = {
    appId: 'codex',
    profileId: 'work',
    generation: 'owner-1',
    isCurrent: async () => true,
    request: async () => ({ status: 'ok' }),
  }
  let web: Awaited<ReturnType<typeof startManagerWeb>> | undefined
  try {
    web = await startManagerWeb(owner as never, { recovery: new ManagerRecoveryStore(directory, 'codex') })
    const origin = web.origin
    const token = new URL(web.url).hash.slice(1)
    const entry = await fetch(`${origin}/api/session`, {
      method: 'POST',
      headers: { origin, connection: 'close', 'content-type': 'application/json' },
      body: JSON.stringify({ token, resume: true, attempt: 'b'.repeat(64) }),
    })
    expect(entry.status).toBe(200)
    const session = await entry.json() as { token: string; resumeId: string }
    const cookie = entry.headers.get('set-cookie')!.split(';')[0]!
    // Consume the one-time link while keeping its browser session active.
    await fetch(`${origin}/api/state`, { headers: { authorization: `Bearer ${session.token}`, connection: 'close' } })
    await web.close({ preserveResume: true })
    web = undefined

    web = await startManagerWeb({ ...owner, generation: 'owner-2' } as never, {
      recovery: new ManagerRecoveryStore(directory, 'codex'),
    })
    expect(web.origin).toBe(origin)
    for (const endpoint of ['/api/renderer/session', '/api/renderer/poll']) {
      const check = (resumeId: string) =>
        fetch(`${origin}${endpoint}`, {
          method: 'POST',
          headers: {
            origin,
            connection: 'close',
            'content-type': 'application/json',
            authorization: `Bearer ${session.token}`,
            'x-cordisx-resume-id': resumeId,
          },
          body: '{}',
        })
      const oldSession = await check(session.resumeId)
      expect(oldSession.status).toBe(409)
      expect(await oldSession.json()).toEqual({ error: 'RECONNECT_REQUIRED' })
      expect((await check('d'.repeat(64))).status).toBe(401)
    }
    const resumed = await fetch(`${origin}/api/session/resume/${session.resumeId}`, {
      method: 'POST',
      headers: { origin, cookie, connection: 'close', 'content-type': 'application/json' },
      body: JSON.stringify({ attempt: 'c'.repeat(64) }),
    })
    expect(resumed.status).toBe(200)
    const next = await resumed.json() as { token: string; resumeId: string }
    expect(next.token).not.toBe(session.token)
    expect(next.resumeId).not.toBe(session.resumeId)
    expect(
      (await fetch(`${origin}/api/state`, { headers: { authorization: `Bearer ${next.token}`, connection: 'close' } }))
        .status,
    ).toBe(
      200,
    )
    const stale = await fetch(`${origin}/api/renderer/session`, {
      method: 'POST',
      headers: {
        origin,
        connection: 'close',
        'content-type': 'application/json',
        authorization: `Bearer ${session.token}`,
        'x-cordisx-resume-id': session.resumeId,
      },
      body: '{}',
    })
    expect(stale.status).toBe(401)
  } finally {
    await web?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('accepts a direct local page at the same address after the service owner restarts', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-direct-restart-'))
  const owner = {
    appId: 'codex',
    profileId: 'work',
    generation: 'owner-1',
    isCurrent: async () => true,
    request: async () => ({ status: 'ok' }),
  }
  let web: Awaited<ReturnType<typeof startManagerWeb>> | undefined
  try {
    web = await startManagerWeb(owner as never, { recovery: new ManagerRecoveryStore(directory, 'codex') })
    const origin = web.origin
    await web.close({ preserveResume: true })
    web = undefined

    web = await startManagerWeb({ ...owner, generation: 'owner-2' } as never, {
      recovery: new ManagerRecoveryStore(directory, 'codex'),
    })
    expect(web.origin).toBe(origin)
    const opened = await fetch(`${origin}/api/session`, {
      method: 'POST',
      headers: { origin, connection: 'close', 'content-type': 'application/json' },
      body: JSON.stringify({ direct: true, resume: true, attempt: 'e'.repeat(64) }),
    })
    expect(opened.status).toBe(200)
    const session = await opened.json() as { token: string }
    expect(
      (await fetch(`${origin}/api/state`, {
        headers: { authorization: `Bearer ${session.token}`, connection: 'close' },
      })).status,
    ).toBe(200)
  } finally {
    await web?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
