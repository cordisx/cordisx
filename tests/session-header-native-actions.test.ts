import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { LocalCodexProviderAdapter } from '../packages/cli/src/providers/local-codex-adapter.js'
import { isRenameSession } from '../packages/cli/src/platform-session-actions.js'

const session = { providerId: 'local', remoteSessionId: 'owned' }
it('rejects invalid or ambiguous names and extras at the public boundary', () => {
  const request = { action: 'rename-v1', session, title: 'Reviewed' }
  expect(isRenameSession(request)).toBe(true)
  for (const title of ['', ' ', ' leading', 'a\nb', 'x'.repeat(121)]) {
    expect(isRenameSession({ ...request, title })).toBe(false)
  }
  expect(isRenameSession({ ...request, authority: 'other' })).toBe(false)
})

it('publishes observed actions and confirms the exact native name before reporting success', async () => {
  const codexHome = await mkdtemp(path.join(os.tmpdir(), 'session-title-'))
  let name = 'Original'
  let persist = false
  let alien = false
  let writes = 0
  const config = {
    kind: 'local-codex' as const,
    id: 'local',
    enabled: true,
    displayName: 'Synthetic',
    sourceProviderId: 'source',
    codexExecutable: 'codex',
    codexHome,
    timeoutMs: 1000,
  }
  const adapter = new LocalCodexProviderAdapter(config, {
    generation: 'fixture',
    sessionActions: ['rename-v1', 'archive'],
    async request<T>(method: string, raw: unknown, _signal?: AbortSignal, fence?: () => boolean): Promise<T> {
      const params = raw as { threadId: string; name?: string }
      expect(params.threadId).toBe('owned')
      if (method === 'thread/read') {
        return {
          thread: {
            id: alien ? 'another' : 'owned',
            modelProvider: 'source',
            cwd: '/fixture',
            name,
            model: 'demo',
            turns: [],
          },
        } as T
      }
      expect(method).toBe('thread/name/set')
      if (fence && !fence()) throw Error('revoked')
      writes++
      if (persist) name = params.name!
      return {} as T
    },
    async close() {},
  })
  try {
    const read = await adapter.readSession(session)
    expect(read.ok && read.value.supportedControlActions).toEqual(['rename-v1', 'archive'])
    const change = { action: 'rename-v1' as const, session, title: 'Changed' }
    expect((await adapter.controlSession(change, () => false)).ok).toBe(false)
    expect(writes).toBe(0)
    expect((await adapter.controlSession(change, () => true)).ok).toBe(false)
    persist = true
    expect(await adapter.controlSession(change, () => true)).toMatchObject({
      ok: true,
      value: { action: 'rename-v1', session: { ref: session, title: 'Changed' } },
    })
    alien = true
    expect((await adapter.controlSession(change, () => true)).ok).toBe(false)
    expect(writes).toBe(2)
  } finally {
    await adapter.close()
    await rm(codexHome, { recursive: true, force: true })
  }
})
