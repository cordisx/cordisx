import { expect, it, vi } from 'vitest'
import { readNativeArchiveState } from '../packages/cli/src/providers/local-session-summary.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'
import type { CordisXSessionSummary } from '../packages/cli/src/platform-contracts.js'

const summary: CordisXSessionSummary = {
  contract: 'cordisx.platform-session/v1',
  schemaVersion: 1,
  hostId: 'test-host',
  ref: { providerId: 'test', remoteSessionId: 'one' },
  model: { providerId: 'test', modelId: 'model' },
  cwd: '/fixture',
  state: 'active',
}

it('uses the exact archive query only on an attested generation', async () => {
  const request = vi.fn().mockResolvedValue({ data: [{ id: 'one', cwd: '/fixture' }], nextCursor: null })
  const rpc: CodexAppServerRpc = { generation: 'g', request, close: async () => {} }
  expect(await readNativeArchiveState(rpc, summary)).toBe('active')
  expect(request).not.toHaveBeenCalled()
  expect(await readNativeArchiveState({ ...rpc, exactArchiveLookup: true }, summary)).toBe('archived')
  expect(request).toHaveBeenCalledWith('thread/list', { includedThreadIds: ['one'], archived: true, limit: 1 })
})

it.each(
  [
    [{ data: [], nextCursor: null }, 'active'],
    [{ data: [], nextCursor: 'next-page' }, 'unknown'],
    [{ data: [{ id: 'other', cwd: '/fixture' }], nextCursor: null }, 'unknown'],
    [{ data: [{ id: 'one', cwd: '/other' }], nextCursor: null }, 'unknown'],
    [{ data: [{ id: 'one', cwd: '/fixture' }, { id: 'other' }], nextCursor: null }, 'unknown'],
    [{}, 'unknown'],
  ] as const,
)('checks scoped membership and completeness', async (page, expected) => {
  const rpc: CodexAppServerRpc = {
    generation: 'g',
    exactArchiveLookup: true,
    request: vi.fn().mockResolvedValue(page),
    close: async () => {},
  }
  expect(await readNativeArchiveState(rpc, summary)).toBe(expected)
})
