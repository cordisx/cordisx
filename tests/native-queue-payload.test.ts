import { describe, expect, it } from 'vitest'
import {
  nativeQueueContextDigest,
  nativeQueuePayloadDigest,
} from '../packages/cli/src/renderer/native-queue-payload.js'

describe('local queue payload association', () => {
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

  it.each([
    { unknownNativeField: undefined },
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
    expect(await nativeQueuePayloadDigest('hello', { ...context, __cordisxQueueKind: 'queue' })).toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', { ...context, inSpace: true })).toBeUndefined()
    expect(await nativeQueuePayloadDigest('hello', context, { in_space: 'true' })).toBeUndefined()
  })
})
