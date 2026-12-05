import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { codexCommandError, codexRpcError } from '../packages/cli/src/cli/codex-command.js'
import { parseCodexCommand } from '../packages/cli/src/cli/codex-command-parse.js'

test('exact turn commands require an explicit target and preserve steer identity', async () => {
  expect(await parseCodexCommand(['chats', 'turn-status', '--session', 'target', '--turn', 'turn']))
    .toEqual({
      operation: 'session-cli:read',
      input: {
        runtime: 'codex',
        sessionId: 'target',
        view: 'turn-status',
        params: { turnId: 'turn' },
      },
    })
  const args = ['chats', 'steer', '--session', 'target', '--turn', 'turn', '--message', 'adjust', '--operation', 'op']
  expect(await parseCodexCommand([...args, '--source-session', 'source'])).toEqual({
    operation: 'session-cli:send',
    sourceSession: 'source',
    input: {
      runtime: 'codex',
      sessionId: 'target',
      turnId: 'turn',
      mode: 'steer',
      operationId: 'op',
      params: { input: [{ type: 'text', text: 'adjust' }] },
    },
  })
  for (
    const invalid of [
      ['chats', 'turn-status'],
      ['chats', 'steer', '--session', 'target', '--message', 'adjust', '--operation', 'op'],
      [...args, '--turn', 'other'],
      ['chats', 'steer', '--session', 'target', '--turn', 'turn', '--message', ' ', '--operation', 'op'],
      ['chats', 'steer', '--session', 'target', '--turn', 'turn', '--message', 'x', '--operation', 'bad id'],
    ]
  ) await expect(parseCodexCommand(invalid)).rejects.toThrow()
})

test('CLI distinguishes chat/current targets from explicit defaults and rejects unsupported scopes', async () => {
  expect(
    await parseCodexCommand([
      'chats',
      'settings',
      'set',
      '--session',
      'chat',
      '--revision',
      '1',
      '--network',
      'false',
      '--effort',
      'high',
    ]),
  )
    .toMatchObject({
      operation: 'execution:execution-settings-set',
      input: { sessionId: 'chat', expectedRevision: 1, settings: { effort: 'high', networkAccess: false } },
    })
  expect(await parseCodexCommand(['chats', 'settings', 'get'])).toMatchObject({ input: {} })
  expect(await parseCodexCommand(['defaults', 'set', '--revision', '0', '--approval', 'never']))
    .toMatchObject({
      operation: 'execution:execution-defaults-set',
      input: { expectedRevision: 0, settings: { approval: 'never' } },
    })
  expect(await parseCodexCommand(['chats', 'provider', 'set', '--provider', 'p', '--model', 'm']))
    .toMatchObject({ operation: 'select', input: { providerId: 'p', model: 'm' } })
  for (
    const args of [
      ['defaults', 'set', '--session', 'chat', '--revision', '0'],
      ['chats', 'settings', 'set', '--revision', '1', '--network', 'no'],
      ['chats', 'settings', 'set', '--revision', '9007199254740992'],
      ['providers', 'list', '--host', 'remote'],
      ['chats', 'settings', 'get', '--session', 'a', '--session', 'b'],
      ['chats', 'settings', 'set', '--revision', '0', '--fast', 'true'],
    ]
  ) await expect(parseCodexCommand(args)).rejects.toThrow()
})
test('provider-aware CLI creation preserves a stable operation and native project target', async () => {
  expect(
    await parseCodexCommand([
      'chats',
      'create',
      '--provider',
      'p',
      '--model',
      'm',
      '--message',
      'work',
      '--operation',
      'op',
      '--project',
      'project',
    ]),
  )
    .toMatchObject({
      operation: 'create',
      input: { operationId: 'op', target: { type: 'project', projectId: 'project', environment: { type: 'local' } } },
    })
})

test('provider-aware creation carries a checked effort and explicit native target options', async () => {
  expect(
    await parseCodexCommand([
      'chats',
      'create',
      '--provider',
      'p',
      '--model',
      'm',
      '--effort',
      'high',
      '--fast',
      'false',
      '--message',
      'work',
      '--operation',
      'op',
      '--title',
      'Task',
      '--project',
      'project',
      '--environment',
      'worktree',
      '--starting-state',
      'branch',
      '--branch',
      'feature',
      '--on-missing',
      'create-branch',
    ]),
  ).toMatchObject({
    operation: 'create',
    input: {
      providerId: 'p',
      model: 'm',
      thinking: 'high',
      fast: false,
      title: 'Task',
      target: {
        type: 'project',
        projectId: 'project',
        environment: {
          type: 'worktree',
          startingState: { type: 'branch', branchName: 'feature', onMissing: 'create-branch' },
        },
      },
    },
  })
  expect(
    await parseCodexCommand([
      'chats',
      'create',
      '--message',
      'work',
      '--operation',
      'op',
      '--directory-name',
      'task',
    ]),
  ).toMatchObject({ input: { target: { type: 'projectless', directoryName: 'task' } } })
  for (
    const flags of [
      ['--effort', 'invented'],
      ['--environment', 'worktree'],
      ['--project', 'p', '--environment', 'local', '--starting-state', 'working-tree'],
      ['--project', 'p', '--environment', 'worktree', '--branch', 'b'],
      ['--project', 'p', '--environment', 'worktree', '--starting-state', 'branch'],
      ['--project', 'p', '--directory-name', 'task'],
      ['--directory-name', '../outside'],
      ['--directory-name', '/outside'],
      ['--directory-name', '..'],
    ]
  ) {
    await expect(parseCodexCommand(['chats', 'create', '--message', 'work', '--operation', 'op', ...flags]))
      .rejects.toThrow()
  }
})

test('model defaults, Fast and project settings retain explicit scope and false values', async () => {
  expect(
    await parseCodexCommand([
      'chats',
      'reviewer',
      'set',
      '--session',
      'chat',
      '--revision',
      '3',
      '--reviewer',
      'auto_review',
    ]),
  ).toMatchObject({
    operation: 'configuration:reviewer-set',
    input: { sessionId: 'chat', expectedRevision: 3, reviewer: 'auto_review' },
  })
  await expect(parseCodexCommand([
    'chats',
    'reviewer',
    'set',
    '--session',
    'chat',
    '--revision',
    '3',
    '--reviewer',
    'never',
  ])).rejects.toThrow()
  expect(
    await parseCodexCommand([
      'defaults',
      'model',
      'set',
      '--revision',
      '0',
      '--provider',
      'p',
      '--model',
      'm',
      '--fast',
      'false',
    ]),
  ).toMatchObject({
    operation: 'configuration:model-defaults-set',
    input: { settings: { providerId: 'p', model: 'm', fast: false }, expectedRevision: 0 },
  })
  expect(await parseCodexCommand(['chats', 'fast', 'set', '--revision', '1', '--fast', 'true'])).toMatchObject({
    operation: 'configuration:fast-set',
    input: { fast: true, expectedRevision: 1 },
  })
  expect(
    await parseCodexCommand([
      'chats',
      'project',
      'set',
      '--session',
      'chat',
      '--revision',
      '0',
      '--project',
      'p',
      '--cwd',
      '/repo',
    ]),
  ).toMatchObject({
    operation: 'configuration:project-set',
    input: { sessionId: 'chat', projectId: 'p', cwd: '/repo' },
  })
  expect(await parseCodexCommand(['chats', 'create', '--message', 'work', '--operation', 'op'])).toMatchObject({
    operation: 'create',
    input: { operationId: 'op' },
  })
  for (
    const args of [['defaults', 'model', 'get', '--session', 'chat'], [
      'chats',
      'fast',
      'set',
      '--revision',
      '0',
      '--fast',
      'yes',
    ], ['chats', 'project', 'set', '--revision', '0']]
  ) await expect(parseCodexCommand(args)).rejects.toThrow()
})

test('distinguishes an unsupported old Host for the read-only capability query', () => {
  const rejection = new Error('plugin management operation is unsupported')
  expect(codexRpcError('capabilities', rejection).message).toBe('CODEX_RUNTIME_INCOMPATIBLE')
  expect(codexCommandError(codexRpcError('capabilities', rejection))).toMatchObject({
    code: 'CODEX_RUNTIME_INCOMPATIBLE',
    automaticRetry: false,
  })
  expect(codexRpcError('create', rejection).message).toBe('CODEX_RPC_RESULT_UNKNOWN')
  expect(codexRpcError('capabilities', new Error('timeout')).message).toBe('CODEX_RPC_RESULT_UNKNOWN')
})

test('review defaults are explicit profile operations, never implicit session mutations', async () => {
  expect(await parseCodexCommand(['defaults', 'review', 'get'])).toEqual({ operation: 'review:read', input: {} })
  expect(await parseCodexCommand(['defaults', 'review', 'reset', '--revision', '3']))
    .toEqual({ operation: 'review:save', input: { expectedRevision: 3, settings: null } })
  await expect(parseCodexCommand(['defaults', 'review', 'get', '--session', 'chat'])).rejects.toThrow()
  await expect(parseCodexCommand(['defaults', 'review', 'set', '--revision', '3'])).rejects.toThrow()
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-review-command-'))
  try {
    const file = path.join(root, 'review.json'),
      settings = { providerId: 'gateway', catalogPath: 'models.json', defaultModel: 'review' }
    await writeFile(file, JSON.stringify(settings))
    expect(await parseCodexCommand(['defaults', 'review', 'set', '--revision', '3', '--input-file', file]))
      .toEqual({ operation: 'review:save', input: { expectedRevision: 3, settings } })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
