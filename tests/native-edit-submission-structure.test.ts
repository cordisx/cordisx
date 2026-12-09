import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { editLastUserTurnSubmission } from '../packages/codex-adapter/src/native-edit-submission-structure.js'
import {
  applySourceEdits,
  parseNativeSource,
  type SourceEdit,
  type SyntaxNode,
  visitSyntax,
} from '../packages/codex-adapter/src/native-source-structure.js'

const native =
  'globalThis.edit=async function(scope,host,thread,options){const manager=scope.manager;const follow=await manager.getFollowUpContext(thread,true);try{return await manager.editLastUserTurn(thread,{...options,clientUserMessageId:"client-id",writingBlockContextPrepared:follow!=null,additionalContext:{...options.additionalContext,writingBlocks:follow?.writingBlocks}})}finally{scope.dispose()}};'

function transform(source: string) {
  const ast = parseNativeSource(source)
  const edits: SourceEdit[] = [], functions: SyntaxNode[] = [], capabilities: string[] = []
  visitSyntax(ast, node => {
    if (/^(FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(node.type)) functions.push(node)
  })
  editLastUserTurnSubmission({
    functions,
    capabilities,
    text: node => source.slice(node.start, node.end),
    replace: (node, text) => edits.push({ start: node.start, end: node.end, text }),
    claimCapability: vi.fn(),
    nodes(root, predicate) {
      const result: SyntaxNode[] = []
      visitSyntax(root, (node, parents) => {
        if (predicate(node, parents)) result.push(node)
      })
      return result
    },
  })
  return { source: applySourceEdits(source, edits), capabilities }
}

function setup(hook?: (...args: any[]) => unknown) {
  const calls: string[] = []
  const edit = vi.fn(async () => {
    calls.push('destructive-edit')
    return 'edited'
  })
  const scope = {
    manager: {
      getFollowUpContext: vi.fn(async () => {
        calls.push('follow-up')
        return { writingBlocks: ['native-context'] }
      }),
      editLastUserTurn: edit,
    },
    dispose: vi.fn(() => calls.push('dispose')),
  }
  const world: any = { __cordisxNativeEditLastUserTurn: hook }
  runInNewContext(transform(native).source, world)
  return { world, scope, edit, calls }
}

it('lets the Host reject before the native rollback while retaining cleanup', async () => {
  const hook = vi.fn(async () => {
    throw new Error('Edit admission rejected')
  })
  const h = setup(hook)
  await expect(h.world.edit(h.scope, 'local', 'thread', { message: 'edited draft', turnId: 'turn' }))
    .rejects.toThrow('Edit admission rejected')
  expect(h.edit).not.toHaveBeenCalled()
  expect(h.calls).toEqual(['follow-up', 'dispose'])
  expect(hook.mock.calls[0]![0]).toMatchObject({
    hostId: 'local',
    threadId: 'thread',
    options: { message: 'edited draft', turnId: 'turn', writingBlockContextPrepared: true },
  })
})

it('supplies a single native callback without dropping native edit options', async () => {
  const hook = vi.fn(async (_request, execute) => execute())
  const h = setup(hook)
  expect(
    await h.world.edit(h.scope, 'local', 'thread', {
      message: 'edited',
      turnId: 'turn',
      agentMode: 'ask',
      shouldSendPermissionOverrides: true,
    }),
  ).toBe('edited')
  expect(h.edit).toHaveBeenCalledOnce()
  expect(h.edit).toHaveBeenCalledWith(
    'thread',
    expect.objectContaining({
      message: 'edited',
      turnId: 'turn',
      agentMode: 'ask',
      shouldSendPermissionOverrides: true,
      clientUserMessageId: 'client-id',
      writingBlockContextPrepared: true,
      additionalContext: { writingBlocks: ['native-context'] },
    }),
  )
  expect(h.calls).toEqual(['follow-up', 'destructive-edit', 'dispose'])
})

it('fails closed without the helper and preserves nonlocal native editing', async () => {
  const absent = setup()
  await expect(absent.world.edit(absent.scope, 'local', 'thread', { message: 'edited' })).rejects.toThrow(
    'Edit owner unavailable',
  )
  expect(absent.edit).not.toHaveBeenCalled()
  const hook = vi.fn()
  const remote = setup(hook)
  await remote.world.edit(remote.scope, 'remote-host', 'thread', { message: 'edited' })
  expect(hook).not.toHaveBeenCalled()
  expect(remote.edit).toHaveBeenCalledOnce()
})

it('matches renamed native owners but rejects unaudited edit shapes', () => {
  const renamed = native.replaceAll('scope', 's').replaceAll('host', 'h').replaceAll('thread', 't')
    .replaceAll('options', 'o').replaceAll('manager', 'm')
  expect(transform(renamed).capabilities).toEqual(['edit-last-user-turn-submission'])
  for (
    const source of [
      native.replace('editLastUserTurn', 'otherMutation'),
      native.replace('clientUserMessageId', 'unknownClient'),
      native.replace('await manager.getFollowUpContext(thread,true)', 'null'),
      native.replace('...options,', '...otherOptions,'),
    ]
  ) {
    expect(transform(source).source).toBe(source)
    expect(transform(source).capabilities).toEqual([])
  }
})
