import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

const owner = {
  appId: 'codex',
  profileId: 'fixture',
  generation: 'owner-1',
  isCurrent: async () => true,
  request: async () => ({ status: 'ok' }),
}

it('requires a local authenticated session to report development safety', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-dev-web-'))
  const revision = path.join(directory, 'revision')
  await writeFile(revision, 'a'.repeat(64))
  const previous = process.env.CORDISX_WEB_DEV_REVISION
  process.env.CORDISX_WEB_DEV_REVISION = revision
  const web = await startManagerWeb(owner as never)
  try {
    const endpoint = `${web.origin}/api/dev/safety`
    expect(await (await fetch(endpoint)).json()).toEqual({ safe: true })
    const create = await fetch(`${web.origin}/api/session`, {
      method: 'POST',
      headers: { origin: web.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ direct: true, resume: true }),
    })
    const session = await create.json() as { token: string }
    expect(await (await fetch(endpoint)).json()).toEqual({ safe: false })
    const report = (safe: boolean, token = session.token, origin = web.origin) =>
      fetch(endpoint, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ safe }),
      })
    expect((await report(true, 'invalid')).status).toBe(401)
    expect((await report(true, session.token, 'https://other.example')).status).toBe(403)
    expect((await report(true)).status).toBe(200)
    expect(await (await fetch(endpoint)).json()).toEqual({ safe: true })
    expect((await report(false)).status).toBe(200)
    expect(await (await fetch(endpoint)).json()).toEqual({ safe: false })
    expect(await (await fetch(`${web.origin}/api/dev/revision`)).json()).toEqual({ revision: 'a'.repeat(64) })
  } finally {
    await web.close()
    if (previous === undefined) delete process.env.CORDISX_WEB_DEV_REVISION
    else process.env.CORDISX_WEB_DEV_REVISION = previous
    await rm(directory, { recursive: true, force: true })
  }
})

it('does not expose development routes on a normal service or a public ingress', async () => {
  const previous = process.env.CORDISX_WEB_DEV_REVISION
  delete process.env.CORDISX_WEB_DEV_REVISION
  const local = await startManagerWeb(owner as never)
  try {
    expect((await fetch(`${local.origin}/api/dev/revision`)).status).toBe(404)
  } finally {
    await local.close()
  }
  process.env.CORDISX_WEB_DEV_REVISION = path.join(os.tmpdir(), 'dev-revision-not-public')
  const publicOrigin = 'https://manager.example.test'
  const web = await startManagerWeb(owner as never, { publicOrigin })
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const outgoing = request(`${web.localOrigin}/api/dev/revision`, {
        headers: { host: new URL(publicOrigin).host, origin: publicOrigin },
      }, response => {
        response.resume()
        response.once('end', () => resolve(response.statusCode))
      })
      outgoing.once('error', reject).end()
    })
    expect(status).toBe(404)
  } finally {
    await web.close()
    if (previous === undefined) delete process.env.CORDISX_WEB_DEV_REVISION
    else process.env.CORDISX_WEB_DEV_REVISION = previous
  }
})
