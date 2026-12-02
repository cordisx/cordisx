import { describe, expect, it } from 'vitest'
import { inspectNativeQueueWire, validNativeQueueTurn } from '../packages/cli/assets/launcher/native-queue-wire.mjs'
import { nativeQueuePayloadDigest } from '../packages/cli/src/renderer/native-queue-payload.js'

const ticket = 'a'.repeat(43)
function message() {
  return {
    id: 1,
    method: 'turn/start',
    params: {
      threadId: 'thread',
      clientUserMessageId: 'queue',
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
      model: 'model',
      responsesapiClientMetadata: { client_type: 'desktop_app', 'cordisx.queue_intent': ticket },
    },
  }
}

describe('queued native request boundary', () => {
  it('matches the initial plain-text row and removes the marker from forwarded metadata', async () => {
    const request = message()
    const result = inspectNativeQueueWire(request)
    const expected = await nativeQueuePayloadDigest('hello', { prompt: 'hello' }, { client_type: 'desktop_app' })
    expect(result).toMatchObject({ marked: true, threadId: 'thread', queueId: 'queue', payloadDigest: expected })
    expect(result.cleanMetadata).toEqual({ client_type: 'desktop_app' })
    expect(validNativeQueueTurn(request, 'model')).toBe(true)
  })

  it.each(['project', 'projectless'])(
    'does not forward native workspace metadata added at dispatch: %s',
    async kind => {
      const request = message()
      Object.assign(request.params.responsesapiClientMetadata, { workspace_kind: kind })
      const result = inspectNativeQueueWire(request)
      expect(result.payloadDigest).toBe(await nativeQueuePayloadDigest('hello', { prompt: 'hello' }))
      expect(result.cleanMetadata).toEqual({ client_type: 'desktop_app' })
    },
  )

  it('rejects an unrecognized native workspace metadata value', () => {
    const request = message()
    Object.assign(request.params.responsesapiClientMetadata, { workspace_kind: 'unapproved context' })
    expect(() => inspectNativeQueueWire(request)).toThrow()
  })

  it.each([
    { cwd: '/different/project' },
    { sandboxPolicy: { type: 'dangerFullAccess' } },
    { approvalPolicy: 'never' },
    { additionalContext: [{ kind: 'application', value: 'hidden' }] },
    { responsesapiClientMetadataPatch: { hidden: 'extra' } },
    { unknownNativeField: true },
    { model: 'other' },
  ])('rejects a changed or unproved native turn override: %j', changes => {
    const request = message()
    Object.assign(request.params, changes)
    expect(validNativeQueueTurn(request, 'model')).toBe(false)
  })

  it('does not authorize attachments, text spans, a different method, or a second internal marker', () => {
    const attachment = message()
    attachment.params.input.push({ type: 'image', text: 'x', text_elements: [] })
    expect(() => inspectNativeQueueWire(attachment)).toThrow()
    const spans = message()
    spans.params.input[0]!.text_elements.push({} as never)
    expect(() => inspectNativeQueueWire(spans)).toThrow()
    const steer = { ...message(), method: 'turn/steer' }
    expect(() => inspectNativeQueueWire(steer)).toThrow()
    const extra = message()
    Object.assign(extra.params.responsesapiClientMetadata, { 'cordisx.operation_token': 'other' })
    expect(() => inspectNativeQueueWire(extra)).toThrow()
  })
})
