import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { asyncQuestionSubmission } from '../packages/codex-adapter/src/native-async-question-submission.js'
import {
  applySourceEdits,
  parseNativeSource,
  type SourceEdit,
} from '../packages/codex-adapter/src/native-source-structure.js'

const source = `
globalThis.answer = async function(prompt, current, host='local') {
  const context={prompt,turnTrigger:'send_user_message_async_question',addedFiles:[],fileAttachments:[],ideContext:null,imageAttachments:[]};
  const restoreMessage={id:'row',context};
  return await nativeSend({scope:{},turnTrigger:'send_user_message_async_question',managerHostId:host,hostId:host,
    targetConversationId:'thread',context,cwd:'/test',restoreMessage,isSubmissionCurrent:current},
    {queueModeOverride:'send-now'});
};`

function setup(options: { idle?: boolean; hook?: (value: any) => Promise<unknown>; metadata?: boolean } = {}) {
  const ast = parseNativeSource(source)
  const edits: SourceEdit[] = []
  const plan = {
    ast,
    capabilities: [] as string[],
    text: (node: any) => source.slice(node.start, node.end),
    replace: (node: any, text: string) => edits.push({ start: node.start, end: node.end, text }),
    claimCapability: vi.fn(),
  }
  asyncQuestionSubmission(plan, () => options.metadata === false ? undefined : 'metadata')
  expect(plan.capabilities).toEqual(['async-question-submission'])
  const snapshot = {
    scope: {
      threadId: 'thread',
      targetId: 'target',
      composerId: 'composer',
      rendererGeneration: 'renderer',
      navigationGeneration: 1,
    },
    idle: options.idle ?? false,
  }
  const send = vi.fn(async (request: any) => request)
  const current = vi.fn(() => true)
  const hook = vi.fn(
    options.hook ?? (async () =>
      snapshot.idle
        ? { allow: true, operationToken: 'owned-operation-token' }
        : { allow: true, queueAdmission: 'owned-queue-admission', queueKind: 'steer' }),
  )
  const world = {
    nativeSend: send,
    metadata: () => ({ source: 'codex', client_type: 'desktop_app' }),
    __cordisxNativeSubmissionAuthority: { snapshot: () => snapshot, snapshotQuestion: async () => snapshot },
    __cordisxNativeSubmitHook: hook,
  }
  runInNewContext(applySourceEdits(source, edits), world)
  const prompt =
    '<send_user_message_question_reply>\n[{"questionItemId":"q","question":"Question?","answer":"Yes"}]\n</send_user_message_question_reply>'
  return {
    snapshot,
    send,
    current,
    hook,
    answer: (host?: string) => (world as any).answer(prompt, current, host),
    prompt,
  }
}

describe('native asynchronous question reply', () => {
  it('authorizes the exact busy-thread answer before submitting it to the native queue owner', async () => {
    const h = setup()
    const request = await h.answer()
    expect(h.hook).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: 'thread',
        response: true,
        explicitAction: 'steer',
        queueText: h.prompt,
        queueMetadata: { source: 'codex', client_type: 'desktop_app' },
      }),
    )
    expect(request.context).toMatchObject({
      prompt: h.prompt,
      __cordisxQueueAdmission: 'owned-queue-admission',
      __cordisxQueueKind: 'steer',
    })
    expect(request.restoreMessage.context).toMatchObject({
      __cordisxQueueAdmission: 'owned-queue-admission',
      __cordisxQueueKind: 'steer',
    })
    expect(h.send).toHaveBeenCalledOnce()
  })

  it('uses the existing-thread operation token if the question remains after the turn finishes', async () => {
    const h = setup({ idle: true })
    const request = await h.answer()
    expect(h.hook).toHaveBeenCalledWith(expect.objectContaining({ thread: 'thread', response: false }))
    expect(request.context.__cordisxOperationToken).toBe('owned-operation-token')
    expect(request.restoreMessage.context.__cordisxOperationToken).toBe('owned-operation-token')
  })

  it('rejects a stale question, a changed scope, and incomplete authorization without sending', async () => {
    const stale = setup({
      hook: async () => {
        stale.current.mockReturnValue(false)
        return { allow: true }
      },
    })
    await expect(stale.answer()).rejects.toThrow('admission rejected')
    expect(stale.send).not.toHaveBeenCalled()
    const changed = setup({
      hook: async () => {
        changed.snapshot.scope.threadId = 'other'
        return { allow: true }
      },
    })
    await expect(changed.answer()).rejects.toThrow('admission rejected')
    expect(changed.send).not.toHaveBeenCalled()
    const invalid = setup({ hook: async () => ({ allow: true, queueKind: 'steer' }) })
    await expect(invalid.answer()).rejects.toThrow('admission invalid')
    expect(invalid.send).not.toHaveBeenCalled()
    const noMetadata = setup({ metadata: false })
    await expect(noMetadata.answer()).rejects.toThrow('admission invalid')
    expect(noMetadata.send).not.toHaveBeenCalled()
  })

  it('preserves the native path for non-local hosts', async () => {
    const h = setup()
    await h.answer('remote')
    expect(h.hook).not.toHaveBeenCalled()
    expect(h.send).toHaveBeenCalledOnce()
  })
})
