import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existingSessions, SessionMcpPolicies } from '../packages/cli/src/providers/local-session-mcp-policy.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'
import { LocalUserQuestions } from '../packages/cli/src/providers/local-user-questions.js'
import { validQuestionAnswer } from '../packages/cli/src/platform-question.js'
import { projectTurns } from '../packages/cli/src/providers/local-turn-projection.js'
const dirs: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
const createHome = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cordisx-policy-'))
  dirs.push(dir)
  return dir
}
const ref = { providerId: 'provider', remoteSessionId: 'new' }
const settings = {
  contract: 'cordisx.platform-creation-settings/v1' as const,
  schemaVersion: 1 as const,
  disableMcp: ['toolbox'],
}
const metadata = { id: 'new', cwd: '/chosen', modelProvider: 'native' }
const rpc = (
  source: boolean,
  thread: object,
  servers: object[] = [],
) => ({
  creationSourceEcho: source,
  request: async (method: string) =>
    method === 'thread/read' ? { thread } : method === 'thread/list' ? { data: [{ id: 'old' }] } : { data: servers },
} as CodexAppServerRpc)
describe('durable creation policy', () => {
  it('includes loaded-only old sessions and rejects incomplete or cyclic catalog snapshots', async () => {
    const list = {
      request: async (method: string, p: { cursor?: string; threadId?: string }) =>
        method === 'thread/read'
          ? { thread: { id: p.threadId, modelProvider: 'native' } }
          : method === 'thread/loaded/list'
          ? p.cursor ? { data: ['empty'] } : { data: [], nextCursor: 'next' }
          : { data: [] },
    } as CodexAppServerRpc
    const prior = await existingSessions(list, 'native')
    const home = await createHome(), policies = new SessionMcpPolicies(home, 'provider')
    await policies.prepare('/chosen', settings, ['toolbox'], [], prior)
    expect(await policies.read('empty', rpc(false, metadata), 'native')).toBeUndefined()
    await expect(policies.read('created-after-snapshot', rpc(false, metadata), 'native')).rejects.toThrow()
    await policies.recordOrdinary('concurrent-confirmed-ordinary')
    expect(await policies.read('concurrent-confirmed-ordinary', rpc(false, metadata), 'native')).toBeUndefined()
    for (const bad of [{ data: [], nextCursor: 'cycle' }, { data: [{}] }, { data: null }]) {
      const invalid = { request: async () => bad } as CodexAppServerRpc
      await expect(existingSessions(invalid, 'native')).rejects.toThrow()
    }
  })
  it('releases intent snapshots only after positively cancelled dispatch or durable binding', async () => {
    const home = await createHome(), journal = new SessionMcpPolicies(home, 'provider')
    const prepare = () => journal.prepare('/chosen', settings, ['toolbox'], [], ['older-hash'])
    const cancelled = await prepare()
    await expect(journal.read('later', rpc(false, metadata), 'native')).rejects.toThrow()
    await journal.cancelBeforeDispatch(cancelled!)
    expect(await journal.read('later', rpc(false, metadata), 'native')).toBeUndefined()
    const marker = await prepare()
    await journal.bind({ ...metadata, threadSource: marker }, marker!, '/chosen')
    const dir = path.join(home, 'cordisx-session-mcp.v1')
    expect(await readFile(path.join(dir, 'policy-' + marker + '.json'), 'utf8')).not.toContain('older-hash')
    await expect(readFile(path.join(dir, 'pending', marker + '.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('blocks an orphan across downgrade, permits prior sessions, and explicitly recovers only the original marker', async () => {
    const home = await createHome(), before = new SessionMcpPolicies(home, 'provider')
    const marker = await before.prepare(
      metadata.cwd,
      settings,
      ['toolbox'],
      [],
      await existingSessions(rpc(true, metadata), 'native'),
    )
    const restart = new SessionMcpPolicies(home, 'provider'), thread = { ...metadata, threadSource: marker }
    await expect(restart.read('new', rpc(false, metadata), 'native')).rejects.toThrow()
    await expect(restart.read('new', rpc(true, metadata), 'native')).rejects.toThrow()
    await expect(restart.read('old', rpc(false, metadata), 'native')).resolves.toBeUndefined()
    await expect(restart.read('new', rpc(true, thread), 'native')).rejects.toThrow()
    await expect(restart.read('new', rpc(true, { ...thread, cwd: '/changed' }), 'native', true)).rejects.toThrow()
    await expect(restart.read('new', rpc(true, thread), 'wrong-account', true)).rejects.toThrow()
    const policy = await restart.read('new', rpc(true, thread), 'native', true)
    expect(policy?.settings).toMatchObject(settings)
    const reconnected = new SessionMcpPolicies(home, 'provider')
    expect(await reconnected.read('new', rpc(true, thread), 'native')).toEqual(policy)
    await expect(reconnected.read('new', rpc(false, metadata), 'native')).resolves.toEqual(policy)
    await expect(reconnected.read('ordinary', rpc(false, metadata), 'native')).resolves.toBeUndefined()
    await expect(reconnected.read('other', rpc(true, { ...thread, id: 'other' }), 'native', true)).rejects.toThrow()
    expect(
      await reconnected.enforced(
        rpc(true, thread, [{ name: 'toolbox', runtimeStatus: 'disabled', httpOrigin: null, tools: {} }]),
        'new',
        policy!,
      ),
    ).toBe(true)
    expect(
      await reconnected.enforced(
        rpc(true, thread, [{ name: 'toolbox', runtimeStatus: 'needsAuth', httpOrigin: null, tools: {} }]),
        'new',
        policy!,
      ),
    ).toBe(false)
    const file = createHash('sha256').update(JSON.stringify(['provider', 'new'])).digest('hex') + '.json'
    await rm(path.join(home, 'cordisx-session-mcp.v1', file))
    await expect(reconnected.read('new', rpc(false, metadata), 'native')).rejects.toThrow()
  })
  it('handles prepare and bind failures without granting work and leaves unrelated legacy sessions accessible', async () => {
    const home = await createHome(), dir = path.join(home, 'cordisx-session-mcp.v1')
    const policy = new SessionMcpPolicies(home, 'provider')
    expect(await policy.read('old', rpc(false, {}), 'native')).toBeUndefined()
    await writeFile(dir, 'occupied')
    await expect(policy.prepare('/chosen', settings, ['toolbox'], [], [])).rejects.toThrow()
    await rm(dir)
    const marker = await policy.prepare('/chosen', settings, ['toolbox'], [], [])
    const disk = await readFile(path.join(dir, 'policy-' + marker + '.json'), 'utf8')
    expect(disk).not.toContain('endpoint')
    const file = createHash('sha256').update(JSON.stringify(['provider', 'new'])).digest('hex') + '.json'
    await mkdir(path.join(dir, file))
    await expect(policy.bind({ ...metadata, threadSource: marker }, marker!, '/chosen')).rejects.toThrow()
    await expect(policy.read('new', rpc(false, metadata), 'native')).rejects.toThrow()
  })
})
describe('native questions', () => {
  const params = {
    threadId: 'new',
    turnId: 'turn',
    itemId: 'item',
    isBlocking: false,
    questions: [
      { id: 'choice', question: 'One?', options: [{ label: 'yes' }], isOther: true },
      { id: 'text', question: 'Two?', options: null },
      { id: 'password', question: 'secret label', isSecret: true },
    ],
  }
  it('maps custom and free text, explicit skips, secret redaction and concurrent request ownership', async () => {
    const owner = new LocalUserQuestions(),
      a = owner.accept(params, 3),
      b = owner.accept({ ...params, isBlocking: true }, 4)
    const [first, second] = owner.forThread('new')
    expect(first.blocking).toBe(false)
    expect(second.blocking).toBe(true)
    expect(JSON.stringify(first)).not.toContain('secret label')
    const payload = {
      session: ref,
      action: 'answer-question-v1' as const,
      turnId: 'turn',
      requestKey: first.requestKey,
      answers: [{ questionId: 'choice', text: 'other' }, { questionId: 'text', text: 'my answer' }, {
        questionId: 'password',
        skip: true as const,
      }],
    }
    expect(validQuestionAnswer(payload)).toBe(true)
    expect(validQuestionAnswer({ ...payload, session: {} })).toBe(false)
    expect(owner.answer({ ...payload, session: { ...ref, remoteSessionId: 'someone-else' } })).toBe(false)
    expect(owner.answer(payload, () => false)).toBe(false)
    expect(owner.answer(payload)).toBe(true)
    expect(owner.answer(payload)).toBe(false)
    expect(await a).toEqual({
      answers: { choice: { answers: ['other'] }, text: { answers: ['my answer'] }, password: { answers: [] } },
    })
    owner.resolved('other', 4)
    expect(owner.forThread('new')).toHaveLength(1)
    owner.resolved('new', 4)
    await expect(b).rejects.toThrow()
    expect(owner.answer({ ...payload, requestKey: second.requestKey })).toBe(false)
  })
  it('retires unanswered questions on expiry, end of turn, and generation disposal', async () => {
    vi.useFakeTimers()
    for (const reason of ['expiry', 'turn', 'dispose']) {
      const owner = new LocalUserQuestions(), answer = owner.accept(params, 5)
      if (reason === 'expiry') vi.advanceTimersByTime(600_001)
      else if (reason === 'turn') owner.retire('new', 'turn')
      else owner.retire()
      await expect(answer).rejects.toThrow()
      expect(owner.forThread('new')).toEqual([])
    }
  })
})
it('merges partial native deltas only into their running turn and avoids duplicate messages', () => {
  const turn = { id: 'a', status: 'inProgress', items: [{ id: 'm', type: 'agentMessage', text: 'start' }] }
  const streams = () => new Map([['m', 'starting'], ['n', 'more']])
  expect(projectTurns([turn], streams)[0].items.map(i => i.text)).toEqual(['starting', 'more'])
  expect(projectTurns([{ ...turn, status: 'completed' }], streams)[0].items.map(i => i.text)).toEqual(['start'])
})
