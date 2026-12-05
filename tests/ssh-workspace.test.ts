import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parseSshWorkspaces } from '../packages/cli/src/providers/ssh-workspace-config.js'
import { scopeSshWorkspace } from '../packages/cli/src/providers/ssh-workspace-rpc.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'

function sshKey() {
  const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  return 'ssh-ed25519 '
    + Buffer.concat([Buffer.from('0000000b', 'hex'), Buffer.from('ssh-ed25519'), Buffer.from('00000020', 'hex'), key])
      .toString('base64')
}
const pair = {
  label: 'Target',
  host: 'host.example',
  port: 22,
  user: 'work',
  modelProvider: 'openai',
  hostKey: sshKey(),
  clientPublicKey: sshKey(),
  cwd: '/work/my project',
}
const temp: string[] = []
afterEach(async () => {
  for (const d of temp.splice(0)) await rm(d, { recursive: true, force: true })
})

it('binds grants to the exact pairing and rejects ambiguous or injectable connection settings', () => {
  const parse = (e: unknown) => parseSshWorkspaces({ version: 1, workspaces: [e] }, '/state')[0]!.id
  expect(parse(pair)).toBe(parse({ ...pair, label: 'Renamed' }))
  for (
    const entry of [
      { ...pair, host: 'another.example' },
      { ...pair, port: 222 },
      { ...pair, user: 'other' },
      { ...pair, cwd: '/other' },
      { ...pair, hostKey: sshKey() },
      { ...pair, clientPublicKey: sshKey() },
      { ...pair, modelProvider: 'other' },
    ]
  ) {
    expect(parse(entry)).not.toBe(parse(pair))
  }
  for (
    const entry of [
      { ...pair, cwd: 'relative' },
      { ...pair, cwd: '/target/../other' },
      { ...pair, host: '-oProxyCommand=other' },
      { ...pair, clientPublicKey: 'secret' },
      { ...pair, agentForwarding: true },
    ]
  ) expect(() => parse(entry)).toThrow()
})
it('admits only issued sessions in their remote cwd across reconnections and rechecks immediately before dispatch', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-pair-'))
  temp.push(dir)
  const conf = parseSshWorkspaces({ version: 1, workspaces: [pair] }, dir)[0]!
  let cwd = pair.cwd
  const thread = () => ({ id: 'one', cwd, modelProvider: 'openai' })
  const calls = vi.fn(async (method: string, params: unknown, _signal?: AbortSignal, guard?: () => boolean) => {
    if (guard && !guard()) throw Error('revoked')
    if (method === 'thread/list') return { data: [thread(), { ...thread(), id: 'other' }], nextCursor: null }
    if (method === 'turn/start') return { turn: { id: 'turn' } }
    if (method === 'thread/read' || method === 'thread/start') return { thread: thread() }
    throw Error('unexpected method')
  })
  const native = { generation: '1', request: calls, close: async () => {} } as unknown as CodexAppServerRpc
  const owner = scopeSshWorkspace(conf, native)
  await expect(owner.request('thread/start', { cwd: '/else', modelProvider: 'openai' })).rejects.toThrow()
  expect(calls).not.toHaveBeenCalled()
  await owner.request('thread/start', { cwd, modelProvider: 'openai' })
  const resumed = scopeSshWorkspace(conf, native)
  await expect(resumed.request('thread/list', {})).resolves.toEqual({ data: [thread()], nextCursor: null })
  await expect(resumed.request('thread/read', { threadId: 'other' })).rejects.toThrow()
  await expect(resumed.request('turn/start', { threadId: 'one' }, undefined, () => false)).rejects.toThrow('revoked')
  await resumed.request('turn/start', { threadId: 'one' })
  expect(calls.mock.calls.at(-1)?.[1]).toMatchObject({
    cwd,
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'readOnly' },
  })
  cwd = '/changed'
  await expect(resumed.request('turn/start', { threadId: 'one' })).rejects.toThrow()
  expect(calls.mock.calls.at(-1)?.[0]).toBe('thread/read')
  await expect(resumed.request('command/exec', {})).rejects.toThrow()
})
