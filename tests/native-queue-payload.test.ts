import { describe, expect, it } from 'vitest'
import {
  nativeQueueContextDigest,
  nativeQueuePayloadDigest,
} from '../packages/cli/src/renderer/native-queue-payload.js'
import { queuedAnnotation } from './fixtures/native-queue-annotation.js'

describe('local queue payload association', () => {
  it('binds only a structurally valid asynchronous question reply to its exact text', async () => {
    const reply = '<send_user_message_question_reply>\n'
      + JSON.stringify([{
        questionItemId: '["request_user_input_async","call_1",0]',
        question: 'Pick?',
        answer: 'Yes',
      }])
      + '\n</send_user_message_question_reply>'
    const context = {
      prompt: reply,
      __cordisxQueueKind: 'steer',
      turnTrigger: 'send_user_message_async_question',
      addedFiles: [],
      fileAttachments: [],
      ideContext: null,
      imageAttachments: [],
    }
    expect(await nativeQueuePayloadDigest(reply, context)).toMatch(/^[0-9a-f]{64}$/u)
    expect(await nativeQueuePayloadDigest(reply + 'x', context)).toBeUndefined()
    expect(await nativeQueuePayloadDigest(reply, { ...context, __cordisxQueueKind: 'queue' })).toBeUndefined()
    expect(await nativeQueuePayloadDigest(reply, { ...context, turnTrigger: 'other' })).toBeUndefined()
    const malformed = '<send_user_message_question_reply>\n[]\n</send_user_message_question_reply>'
    expect(await nativeQueuePayloadDigest(malformed, { ...context, prompt: malformed })).toBeUndefined()
  })
  it('admits only the exact native direct-annotation steer and rejects altered context', async () => {
    const context = {
      prompt: '',
      __cordisxQueueKind: 'steer',
      __cordisxQueueAdmission: 'admission',
      turnTrigger: 'response_text_annotation',
      preserveComposerDraft: true,
      responseTextAnnotations: queuedAnnotation,
      workspaceRoots: ['/project'],
      collaborationMode: {
        mode: 'default',
        settings: { developer_instructions: null, model: 'gpt-6.1-terra', reasoning_effort: 'xhigh' },
      },
    }
    expect(await nativeQueuePayloadDigest('my comment', context)).toMatch(/^[0-9a-f]{64}$/u)
    expect(await nativeQueuePayloadDigest('other', context)).toBeUndefined()
    expect(await nativeQueuePayloadDigest('my comment', { ...context, preserveComposerDraft: false })).toBeUndefined()
    expect(
      await nativeQueuePayloadDigest('my comment', {
        ...context,
        responseTextAnnotations: [queuedAnnotation[0], queuedAnnotation[0]],
      }),
    ).toBeUndefined()
    expect(
      await nativeQueuePayloadDigest('my comment', {
        ...context,
        collaborationMode: { ...context.collaborationMode, hidden: 'context' },
      }),
    ).toBeUndefined()
  })
  it('binds a plain text row while accepting only inert known context', async () => {
    const context = {
      prompt: 'hello',
      __cordisxQueueAdmission: 'admission',
      addedFiles: [],
      imageAttachments: [],
      additionalContext: null,
      threadReferences: [],
      usedDictation: false,
    }
    const digest = await nativeQueuePayloadDigest('hello', context)
    expect(digest).toMatch(/^[0-9a-f]{64}$/u)
    expect(await nativeQueuePayloadDigest('other', context)).toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', { ...context, prompt: 'different' })).toBeUndefined()
  })

  it.each(['queue', 'steer'])(
    'admits %s conversation mentions only when the exact links are in the message',
    async kind => {
      const text = 'Read [first](thread://thread-a?hostId=local) and [second](thread://thread-b?hostId=host-2)'
      const first = { hostId: 'local', threadId: 'thread-a' }
      const second = { hostId: 'host-2', threadId: 'thread-b' }
      const context = {
        prompt: text,
        __cordisxQueueKind: kind,
        turnTrigger: 'composer',
        threadReferences: [first, second],
      }
      expect(await nativeQueuePayloadDigest(text, context)).toMatch(/^[0-9a-f]{64}$/u)
      expect(await nativeQueuePayloadDigest(text, { ...context, threadReferences: [{ ...first, hostId: 'other' }] }))
        .toBeUndefined()
      expect(await nativeQueuePayloadDigest(text, { ...context, threadReferences: [{ ...first, threadId: 'other' }] }))
        .toBeUndefined()
      expect(await nativeQueuePayloadDigest(text, { ...context, threadReferences: [{ ...first, hidden: 'extra' }] }))
        .toBeUndefined()
      expect(await nativeQueuePayloadDigest(text, { ...context, threadReferences: [null] })).toBeUndefined()
      expect(await nativeQueuePayloadDigest(text, { ...context, threadReferences: [{ ...first, hostId: '\ud800' }] }))
        .toBeUndefined()
      expect(await nativeQueuePayloadDigest(text, { ...context, threadReferences: Array(129).fill(first) }))
        .toBeUndefined()
      expect(await nativeQueuePayloadDigest(text, { ...context, turnTrigger: 'other' })).toBeUndefined()
      expect(await nativeQueuePayloadDigest(text, { ...context, __cordisxQueueKind: undefined })).toBeUndefined()
      expect(await nativeQueuePayloadDigest(text + ' altered', context)).toBeUndefined()
    },
  )

  it.each([
    { unknownNativeField: 'unseen context' },
    { imageAttachments: [{ src: 'attachment' }] },
    { fileAttachments: [{ path: 'file' }] },
    { additionalContext: { prompt: 'hidden' } },
    { threadReferences: [{ id: 'thread' }] },
    { firstTurnReasoningEffort: 'high' },
    { usedDictation: true },
    { workHomePolicyAcceptance: { accepted: true } },
  ])('fails closed on unexpected or meaningful context: %j', async addition => {
    expect(await nativeQueuePayloadDigest('hello', { prompt: 'hello', ...addition })).toBeUndefined()
  })

  it.each(['mergeConflictRepair', 'future.optional-field', '__futureOptional'])(
    'accepts native optional field %s when undefined without changing the row',
    async key => {
      const context = {
        prompt: 'hello',
        __cordisxQueueAdmission: 'admission',
        __cordisxQueueKind: 'steer',
        turnTrigger: 'composer',
        [key]: undefined,
      }
      const before = structuredClone(context)
      const digest = await nativeQueuePayloadDigest('hello', context)
      expect(digest).toBe(await nativeQueuePayloadDigest('hello', { prompt: 'hello' }))
      expect(context).toEqual(before)
      expect(Object.hasOwn(context, key)).toBe(true)
      expect(await nativeQueuePayloadDigest('hello', { ...context, [key]: 'meaningful' })).toBeUndefined()
      expect(await nativeQueuePayloadDigest('changed', context)).toBeUndefined()
    },
  )

  it('continues to reject missing mandatory queue markers when they are present', async () => {
    expect(await nativeQueuePayloadDigest('hello', { prompt: 'hello', __cordisxQueueAdmission: undefined }))
      .toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', { prompt: 'hello', __cordisxQueueKind: undefined })).toBeUndefined()
  })

  it('projects only a bounded sidebar project ID on an execution-bound existing follow-up', async () => {
    const context = { prompt: 'hello', __cordisxQueueKind: 'queue', localProjectId: 'project' }
    const projection = { boundExistingProject: true }
    expect(await nativeQueuePayloadDigest('hello', context)).toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', context, undefined, { boundExistingProject: false }))
      .toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', context, undefined, projection))
      .toBe(await nativeQueuePayloadDigest('hello', { prompt: 'hello' }))
    expect(
      await nativeQueuePayloadDigest('hello', { ...context, __cordisxQueueKind: undefined }, undefined, projection),
    ).toBeUndefined()
    for (const localProjectId of ['', 'x'.repeat(4097), 'project\n', 1, {}, []]) {
      expect(await nativeQueuePayloadDigest('hello', { ...context, localProjectId }, undefined, projection))
        .toBeUndefined()
    }
  })

  it('accepts only fixed native metadata and rejects unapproved context', async () => {
    const context = { prompt: 'hello' }
    const one = await nativeQueuePayloadDigest('hello', context, { client_type: 'desktop_app', source: 'codex' })
    const reordered = await nativeQueuePayloadDigest('hello', context, { source: 'codex', client_type: 'desktop_app' })
    const changed = await nativeQueuePayloadDigest('hello', context, { client_type: 'desktop_app' })
    expect(one).toBe(reordered)
    expect(one).not.toBe(changed)
    expect(await nativeQueuePayloadDigest('hello', context, {}))
      .toBe(await nativeQueuePayloadDigest('hello', context, { client_type: 'desktop_app' }))
    expect(await nativeQueuePayloadDigest('hello', context, { client_type: 'other' })).toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', context, { source: 'other' })).toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', context, { item: 'unapproved' })).toBeUndefined()
    const browser = await nativeQueuePayloadDigest('hello', context, { browser_preview_history_requested: 'true' })
    const attachment = await nativeQueuePayloadDigest('hello', context, {
      browser_preview_history_requested: 'thread_attachment',
    })
    expect(browser).toMatch(/^[0-9a-f]{64}$/u)
    expect(browser).not.toBe(attachment)
    expect(await nativeQueuePayloadDigest('hello', context, { browser_preview_history_requested: 'other' }))
      .toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', context, { 'cordisx.queue_intent': 'forged' })).toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', context, { hidden: { data: 1 } })).toBeUndefined()
  })

  it('associates a real desktop follow-up with its exact bounded app context', async () => {
    const additionalContext = {
      selected_page: { kind: 'opaque', value: 'page-a' },
      open_page: { kind: 'opaque', value: 'page-b' },
    }
    const context = {
      prompt: 'hello',
      __cordisxQueueKind: 'steer',
      additionalContext,
      workspaceRoots: ['/project'],
      turnTrigger: 'composer',
      inSpace: false,
      usedDictation: false,
      __cordisxServiceTier: 'default',
      imageCommentDrafts: [],
      attachmentOrder: [],
    }
    const base = await nativeQueuePayloadDigest('hello', context, {
      in_space: 'false',
      codex_app_used_dictation: 'false',
    })
    expect(base).toBe(await nativeQueuePayloadDigest('hello', { prompt: 'hello' }))
    const digest = await nativeQueueContextDigest(additionalContext)
    expect(digest).toMatch(/^[0-9a-f]{64}$/u)
    expect(digest).toBe(
      await nativeQueueContextDigest({
        open_page: additionalContext.open_page,
        selected_page: additionalContext.selected_page,
      }),
    )
    expect(digest).not.toBe(
      await nativeQueueContextDigest({ ...additionalContext, open_page: { kind: 'opaque', value: 'changed' } }),
    )
    expect(await nativeQueueContextDigest({ open_page: { kind: 'opaque', value: 'x', extra: true } })).toBeUndefined()
    expect(await nativeQueueContextDigest({ browser_tabs: { kind: 'untrusted', name: 'browser_tabs', value: 'tab' } }))
      .toBe(await nativeQueueContextDigest({ browser_tabs: { kind: 'untrusted', value: 'tab' } }))
    expect(await nativeQueueContextDigest({ browser_tabs: { kind: 'untrusted', name: 'other', value: 'tab' } }))
      .toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', { ...context, __cordisxQueueKind: 'queue' })).toBe(base)
    expect(await nativeQueuePayloadDigest('hello', { ...context, inSpace: true })).toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', context, { in_space: 'true' })).toBeUndefined()
  })

  it('allows only the native clock context to be regenerated for queued messages and follow-ups', async () => {
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date())
    const clock = {
      kind: 'application',
      value:
        `<timezone>UTC</timezone>\n<current_date>${date}</current_date>\nUse this client time context for user-facing dates, times, and schedules instead of the execution host's timezone and current date.`,
    }
    const original = { selected_page: { kind: 'untrusted', value: 'original page' } }
    const actual = { ...original, codex_apps_client_time_context: clock }
    expect(await nativeQueueContextDigest(actual, 'queue')).toBe(await nativeQueueContextDigest(original, 'queue'))
    expect(await nativeQueueContextDigest(actual, 'steer')).toBe(await nativeQueueContextDigest(original, 'steer'))
    expect(
      await nativeQueueContextDigest({
        ...original,
        codex_apps_client_time_context: { ...clock, value: clock.value + ' extra instruction' },
      }, 'steer'),
    ).toBeUndefined()
    expect(
      await nativeQueueContextDigest({
        ...actual,
        selected_page: { kind: 'untrusted', value: 'changed page' },
      }, 'steer'),
    ).not.toBe(await nativeQueueContextDigest(original, 'steer'))
    expect(
      await nativeQueueContextDigest({
        ...original,
        codex_apps_client_time_context: { ...clock, value: clock.value + ' extra instruction' },
      }, 'queue'),
    ).toBeUndefined()
    expect(
      await nativeQueueContextDigest({
        ...original,
        codex_apps_client_time_context: { ...clock, kind: 'untrusted' },
      }, 'queue'),
    ).toBeUndefined()
    expect(
      await nativeQueueContextDigest({
        ...actual,
        selected_page: { kind: 'untrusted', value: 'changed page' },
      }, 'queue'),
    ).not.toBe(await nativeQueueContextDigest(original, 'queue'))
  })
})
