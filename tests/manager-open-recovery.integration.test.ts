import { randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
import { dispatchManagerRendererOperation } from '../packages/cli/src/cli/manager-renderer-rpc.js'
import { ManagerRendererSessions } from '../packages/cli/src/cli/manager-renderer-sessions.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

const secret = () => randomBytes(32).toString('hex')

async function harness(input: { readonly loseFirstOpen?: boolean; readonly retirementSucceeds?: boolean } = {}) {
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  const authority = new ManagerRendererSessions({
    profileId: 'work',
    ownerGeneration: 'owner-1',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([['plugin-management', {
      prepare: () => {
        throw new Error('unused')
      },
    }]]),
    waitForRetirement: async () => input.retirementSucceeds !== false,
  })
  let openRequests = 0
  let loseOpen = input.loseFirstOpen === true
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'work',
    generation: 'owner-1',
    isCurrent: async () => true,
    request: async operation => {
      if (operation.kind === 'manager-renderer' && operation.action === 'open') openRequests++
      const result = await dispatchManagerRendererOperation(authority, operation)
      if (loseOpen && operation.kind === 'manager-renderer' && operation.action === 'open') {
        loseOpen = false
        throw new Error('owner reply lost after opening')
      }
      return result
    },
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, value: unknown, token?: string, cookie?: string) =>
    await fetch(origin + route, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(value),
    })
  return { authority, web, post, openRequests: () => openRequests }
}

it('reopens the same tab after a temporary owner admission fence clears', async () => {
  const { authority, web, post } = await harness()
  const fence = await authority.suspendMutations()
  try {
    const opened = await post('/api/session', { token: new URL(web.url).hash.slice(1), resume: true })
    const first = await opened.json() as { token: string; resumeId: string }
    const cookie = opened.headers.get('set-cookie')!.split(';')[0]!
    const blocked = await post('/api/renderer/open', {}, first.token)
    expect(blocked.status).toBe(503)
    expect(blocked.headers.get('x-cordisx-renderer-open-reason')).toBe('mutation-reserved')
    expect(await blocked.json()).toEqual({ error: 'RENDERER_UNAVAILABLE' })
    expect((await post('/api/renderer/close', { preserveResume: true }, first.token)).status).toBe(200)
    expect(fence.release()).toBe(true)
    const resumed = await post(`/api/session/resume/${first.resumeId}`, { attempt: secret() }, undefined, cookie)
    expect(resumed.status).toBe(200)
    const second = await resumed.json() as { token: string; resumeId: string }
    expect(second.token).not.toBe(first.token)
    expect((await post('/api/renderer/open', {}, first.token)).status).toBe(401)
    expect((await post('/api/renderer/open', {}, second.token)).status).toBe(200)
  } finally {
    fence.release()
    authority.dispose()
    await web.close()
  }
})

it('retries an explicit refusal in the original session and shares one renderer across parallel HTTP opens', async () => {
  const { authority, web, post, openRequests } = await harness()
  const fence = await authority.suspendMutations()
  try {
    const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
    expect(session.status).toBe(200)
    const { token } = await session.json() as { token: string }
    const open = () => post('/api/renderer/open', {}, token)
    expect((await open()).status).toBe(503)
    expect(fence.release()).toBe(true)
    const results = await Promise.all([open(), open(), open()])
    expect(results.map(result => result.status)).toEqual([200, 200, 200])
    const replies = await Promise.all(results.map(result => result.json()))
    expect(replies).toEqual(
      Array(3).fill({
        status: 'ok',
        channels: ['plugin-management'],
        profileId: 'work',
        principal: { mode: 'owner', canManageShares: true },
      }),
    )
    expect(openRequests()).toBe(2)
    expect(await (await open()).json()).toEqual(replies[0])
    expect(openRequests()).toBe(2)
  } finally {
    fence.release()
    authority.dispose()
    await web.close()
  }
})

it('does not recover a failed open until the potentially created renderer is retired', async () => {
  const { authority, web, post } = await harness({ loseFirstOpen: true, retirementSucceeds: false })
  try {
    const opened = await post('/api/session', { token: new URL(web.url).hash.slice(1), resume: true })
    const first = await opened.json() as { token: string; resumeId: string }
    const cookie = opened.headers.get('set-cookie')!.split(';')[0]!
    const lost = await post('/api/renderer/open', {}, first.token)
    expect(lost.status).toBe(503)
    expect(lost.headers.get('x-cordisx-renderer-open-reason')).toBe('owner-result-unknown')
    expect((await post('/api/renderer/close', { preserveResume: true }, first.token)).status).toBe(503)
    expect((await post(`/api/session/resume/${first.resumeId}`, { attempt: secret() }, undefined, cookie)).status)
      .toBe(401)
  } finally {
    authority.dispose()
    await web.close()
  }
})

it('serves the Manager document for ordinary routes without capturing missing resources, APIs or invalid paths', async () => {
  const { web, authority } = await harness()
  const origin = new URL(web.url).origin
  try {
    for (
      const path of [
        '/manager/plugins',
        '/manager/model-services',
        '/manager/app/chat%3Anav/session?source=' + 'a'.repeat(64) + '&p.id=%22123%22',
      ]
    ) {
      for (const method of ['GET', 'HEAD']) {
        const response = await fetch(origin + path, { method })
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toMatch(/^text\/html/)
        expect(response.headers.get('x-cordisx-manager-document')).toBe('1')
        const body = await response.text()
        if (method === 'HEAD') expect(body).toBe('')
        else expect(body).toContain('src="/manager-standalone.js"')
      }
    }
    for (const path of ['/manager/missing', '/manager/missing.css', '/api/state', '/manager-standalone.js']) {
      const response = await fetch(origin + path)
      expect(response.headers.has('x-cordisx-manager-document')).toBe(false)
      expect(response.headers.get('content-type')).not.toMatch(/^text\/html/)
    }
  } finally {
    authority.dispose()
    await web.close()
  }
})
