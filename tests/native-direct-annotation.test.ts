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

function setup(
  options: { hook?: (value: unknown) => Promise<unknown>; thread?: string; idle?: boolean; metadata?: boolean } = {},
) {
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
  directAnnotationSubmission(
    plan,
    options.metadata === false ? undefined : () => `({source:'codex',client_type:'desktop_app'})`,
  )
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
  const hook = vi.fn(
    options.hook ?? (async () =>
      options.idle === false
        ? { allow: true, queueAdmission: 'owned-queue-admission', queueKind: 'steer' }
        : { allow: true, operationToken: 'owned-operation-token' }),
  )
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

  it('binds a direct annotation to the active turn when the thread is busy', async () => {
    const busy = setup({ idle: false })
    await busy.submit()
    expect(busy.hook).toHaveBeenCalledWith(expect.objectContaining({
      response: true,
      explicitAction: 'steer',
      queueText: 'my note',
      queueMetadata: { source: 'codex', client_type: 'desktop_app' },
    }))
    expect(busy.send).toHaveBeenCalledWith(
      expect.objectContaining({
        __cordisxQueueAdmission: 'owned-queue-admission',
        __cordisxQueueKind: 'steer',
      }),
      'my note',
    )
  })

  it('preserves an authorized native pass-through without requiring a remote queue grant', async () => {
    const busy = setup({ idle: false, metadata: false, hook: async () => ({ allow: true }) })
    await busy.submit()
    expect(busy.send).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: '', responseTextAnnotations: [busy.annotation] }),
      'my note',
    )
    expect(busy.send.mock.calls[0]?.[0]).not.toHaveProperty('__cordisxQueueAdmission')
    expect(busy.error).not.toHaveBeenCalled()
  })

  it('does not dispatch incomplete or unprovable busy-turn grants', async () => {
    for (
      const decision of [
        { allow: true, queueKind: 'steer' },
        { allow: true, queueAdmission: 'owned-queue-admission' },
        { allow: true, operationToken: 'owned-operation-token' },
      ]
    ) {
      const busy = setup({ idle: false, hook: async () => decision })
      expect(await busy.submit()).toBe('rejected')
      expect(busy.send).not.toHaveBeenCalled()
    }
    const withoutMetadata = setup({ idle: false, metadata: false })
    expect(await withoutMetadata.submit()).toBe('rejected')
    expect(withoutMetadata.send).not.toHaveBeenCalled()
  })

  it('does not dispatch from a newly changed scope', async () => {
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
    const turnFinished = setup({
      idle: false,
      hook: async () => {
        turnFinished.snapshot.idle = true
        return { allow: true, queueAdmission: 'owned-queue-admission', queueKind: 'steer' }
      },
    })
    expect(await turnFinished.submit()).toBe('rejected')
    expect(turnFinished.send).not.toHaveBeenCalled()
  })
})
