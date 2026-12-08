import { expect, it } from 'vitest'
import { broker, certification, digest, identity } from './suites/permission-certified-dom.fixtures.js'

const session = { providerId: 'codex', remoteSessionId: 'synthetic-session' }
const capabilities = [{ name: 'tasks.control' as const, required: false, scope: { sessions: [session] } }]

it('uses exact Host certification for declared task control and revokes it with the certification', async () => {
  const fixture = broker({ certified: certification(), capabilities })
  for (let i = 0; i < 2; i++) {
    expect(await fixture.value.authorize(identity, 'tasks.control', { session })).toMatchObject({ ok: true })
  }
  expect(fixture.nonDomPrompts()).toBe(0)
  expect(
    await fixture.value.authorize(identity, 'tasks.control', { session: { ...session, remoteSessionId: 'other' } }),
  ).toMatchObject({ ok: false })
  fixture.value.replaceCertifiedPermissionSnapshot({ revision: 2, projections: [] })
  await fixture.value.authorize(identity, 'tasks.control', { session })
  expect(fixture.nonDomPrompts()).toBe(1)
  await fixture.value.setPolicyV2(identity, 'tasks.control', 'deny-persistent')
  expect(await fixture.value.authorize(identity, 'tasks.control', { session })).toMatchObject({ ok: false })
  expect(fixture.nonDomPrompts()).toBe(1)
  fixture.value.dispose()
})

it('does not treat a source, name, or different artifact as certified', async () => {
  const fixture = broker({
    certified: certification(),
    capabilities,
    artifact: { version: '1.2.3', integrity: `sha256:${'b'.repeat(64)}` },
  })
  expect(digest).not.toBe(`sha256:${'b'.repeat(64)}`)
  await fixture.value.authorize(identity, 'tasks.control', { session })
  expect(fixture.nonDomPrompts()).toBe(1)
  fixture.value.dispose()
})
