import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { directAnnotationSubmission } from '../packages/codex-adapter/src/native-direct-annotation-structure.js'
import {
  applySourceEdits,
  parseNativeSource,
  type SourceEdit,
  type SyntaxNode,
  visitSyntax,
} from '../packages/codex-adapter/src/native-source-structure.js'

const source = `
globalThis.direct = async function({message,isCurrent,submitTarget,onSubmitError,onBeforeSubmit,onAfterSubmit}) {
  if(message.type!=='response-text-annotation-direct-submit') return;
  let context={prompt:'',turnTrigger:'response_text_annotation',responseTextAnnotations:[message.annotation]};
  onBeforeSubmit();
  try {
    return await (async function({localContext,target,text}) { return target.submit(localContext,text); })({
      localContext:context,target:submitTarget,text:message.annotation.annotation
    });
  } catch(error) { onSubmitError(error); return 'rejected'; }
  finally { onAfterSubmit(); }
};`

function setup(options: { hook?: (value: unknown) => Promise<unknown>; thread?: string; idle?: boolean } = {}) {
  const ast = parseNativeSource(source)
  const functions: SyntaxNode[] = []
  const edits: SourceEdit[] = []
  visitSyntax(ast, node => {
    if (/^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(node.type)) functions.push(node)
  })
  const nodes = (root: SyntaxNode, predicate: (node: SyntaxNode, parents: readonly SyntaxNode[]) => boolean) => {
    const result: SyntaxNode[] = []
    visitSyntax(root, (node, parents) => {
      if (predicate(node, parents)) result.push(node)
    })
    return result
  }
  const plan = {
    functions,
    edits,
    capabilities: [] as string[],
    text: (node: SyntaxNode) => source.slice(node.start, node.end),
    nodes,
    replace: (node: SyntaxNode, text: string) => edits.push({ start: node.start, end: node.end, text }),
    claimCapability: vi.fn(),
  }
  directAnnotationSubmission(plan)
  expect(plan.capabilities).toEqual(['direct-annotation-submission'])
  const snapshot = {
    scope: {
      targetId: 'own',
      rendererGeneration: 'doc',
      navigationGeneration: 1,
      composerId: 'composer',
      threadId: options.thread ?? 'thread',
    },
    idle: options.idle ?? true,
  }
  const target = {
    getAttribute: (key: string) => key === 'data-response-annotation-conversation' ? 'thread' : 'message',
  }
  const send = vi.fn(async (context: unknown, text: unknown) => ({ context, text }))
  const error = vi.fn()
  const hook = vi.fn(options.hook ?? (async () => ({ allow: true, operationToken: 'owned-operation-token' })))
  const world = {
    document: { querySelectorAll: () => [target] },
    __cordisxNativeSubmissionAuthority: { snapshot: () => snapshot },
    __cordisxNativeSubmitHook: hook,
  } as Record<string, any>
  runInNewContext(applySourceEdits(source, edits), world)
  const annotation = { text: 'quoted text', annotation: 'my note', anchor: { messageId: 'message' } }
  const submit = () =>
    world.direct({
      message: { type: 'response-text-annotation-direct-submit', annotation, isCurrent: () => true },
      isCurrent: () => true,
      submitTarget: { type: 'local', submit: send },
      onSubmitError: error,
      onBeforeSubmit: () => {},
      onAfterSubmit: () => {},
    })
  return { submit, send, error, hook, snapshot, annotation }
}

describe('direct response annotation admission', () => {
  it('carries the exact owned admission without changing the annotation or composer draft', async () => {
    const h = setup()
    await h.submit()
    expect(h.hook).toHaveBeenCalledWith(expect.objectContaining({
      target: 'local',
      thread: 'thread',
      followUpThread: 'thread',
      continuationAvailable: false,
    }))
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: '',
        responseTextAnnotations: [h.annotation],
        __cordisxOperationToken: 'owned-operation-token',
      }),
      'my note',
    )
    expect(h.error).not.toHaveBeenCalled()
  })

  it('does not dispatch if the selected annotation belongs to another conversation', async () => {
    const h = setup({ thread: 'different' })
    expect(await h.submit()).toBe('rejected')
    expect(h.hook).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
  })

  it('does not dispatch from a busy or newly changed scope', async () => {
    const busy = setup({ idle: false })
    expect(await busy.submit()).toBe('rejected')
    expect(busy.send).not.toHaveBeenCalled()
    const h = setup({
      hook: async () => {
        h.snapshot.scope.threadId = 'changed'
        return { allow: true, operationToken: 'owned-operation-token' }
      },
    })
    expect(await h.submit()).toBe('rejected')
    expect(h.send).not.toHaveBeenCalled()
    const changedComposer = setup({
      hook: async () => {
        changedComposer.snapshot.scope.composerId = 'replacement'
        return { allow: true, operationToken: 'owned-operation-token' }
      },
    })
    expect(await changedComposer.submit()).toBe('rejected')
    expect(changedComposer.send).not.toHaveBeenCalled()
  })
})
