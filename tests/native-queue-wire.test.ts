import { describe, expect, it } from 'vitest'
import { inspectNativeQueueWire, validNativeQueueTurn } from '../packages/cli/assets/launcher/native-queue-wire.mjs'
import { nativeQueueExecutionFromRow } from '../packages/cli/assets/launcher/native-queue-normalize.mjs'
import { nativeQueueAnnotations } from '../packages/cli/assets/launcher/native-queue-annotations.mjs'
import {
  nativeQueueContextDigest,
  nativeQueuePayloadDigest,
} from '../packages/cli/src/renderer/native-queue-payload.js'
import { queuedAnnotation, queuedAnnotationWire } from './fixtures/native-queue-annotation.js'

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
  it('binds a direct annotation steer to the comment and selected response', async () => {
    const initial = message()
    const direct = {
      ...initial,
      method: 'turn/steer',
      params: {
        ...initial.params,
        expectedTurnId: 'turn-a',
        input: [{ type: 'text', text: queuedAnnotationWire.replace('my request\n', '\n'), text_elements: [] }],
      },
    }
    delete (direct.params as { model?: string }).model
    const inspected = inspectNativeQueueWire(direct)
    expect(inspected.payloadDigest).toBe(await nativeQueuePayloadDigest('my comment', { prompt: 'my comment' }))
    expect(inspected.contextDigest)
      .toBe(await nativeQueueContextDigest(undefined, 'steer', undefined, nativeQueueAnnotations(queuedAnnotation)!))
    expect(validNativeQueueTurn(direct, 'model')).toBe(true)
    const changed = structuredClone(direct)
    changed.params.input[0]!.text = changed.params.input[0]!.text.replace('selected response', 'different response')
    expect(inspectNativeQueueWire(changed).contextDigest).not.toBe(inspected.contextDigest)
    expect(() => inspectNativeQueueWire({ ...direct, method: 'turn/start' })).toThrow('Invalid queued annotations')
  })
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

  it.each(['true', 'thread_attachment'])('binds the native browser-context setting: %s', async value => {
    const request = message()
    Object.assign(request.params.responsesapiClientMetadata, { browser_preview_history_requested: value })
    const parsed = inspectNativeQueueWire(request)
    expect(parsed.payloadDigest).toBe(
      await nativeQueuePayloadDigest('hello', { prompt: 'hello' }, {
        browser_preview_history_requested: value,
      }),
    )
    expect(parsed.cleanMetadata.browser_preview_history_requested).toBe(value)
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

  it('recognizes an exact active turn for a plain-text immediate follow-up', () => {
    const request = message()
    const steer = { ...request, method: 'turn/steer', params: { ...request.params, expectedTurnId: 'turn-a' } }
    delete (steer.params as { model?: string }).model
    expect(inspectNativeQueueWire(steer)).toMatchObject({ kind: 'steer', expectedTurnId: 'turn-a' })
    expect(validNativeQueueTurn(steer, 'model')).toBe(true)
    expect(validNativeQueueTurn({ ...steer, params: { ...steer.params, expectedTurnId: '' } }, 'model')).toBe(false)
    expect(validNativeQueueTurn({ ...steer, params: { ...steer.params, additionalContext: ['unexpected'] } }, 'model'))
      .toBe(false)
  })

  it('binds the exact desktop app context on a steer request', async () => {
    const initial = message()
    const additionalContext = { selected_page: { kind: 'opaque', value: 'original' } }
    const steer = {
      ...initial,
      method: 'turn/steer',
      params: { ...initial.params, expectedTurnId: 'turn-a', additionalContext },
    }
    delete (steer.params as { model?: string }).model
    expect(validNativeQueueTurn(steer, 'model')).toBe(true)
    expect(inspectNativeQueueWire(steer).contextDigest).toBe(await nativeQueueContextDigest(additionalContext))
    const altered = structuredClone(steer)
    altered.params.additionalContext.selected_page.value = 'changed'
    expect(inspectNativeQueueWire(altered).contextDigest).not.toBe(inspectNativeQueueWire(steer).contextDigest)
    expect(
      validNativeQueueTurn(
        { ...steer, params: { ...steer.params, additionalContext: { unapproved: 'raw' } } },
        'model',
      ),
    ).toBe(false)
  })

  it('binds the exact desktop app context on a queued turn', async () => {
    const request = message()
    const additionalContext = { selected_page: { kind: 'untrusted', value: 'original' } }
    Object.assign(request.params, { additionalContext })
    expect(validNativeQueueTurn(request, 'model')).toBe(true)
    expect(inspectNativeQueueWire(request).contextDigest).toBe(await nativeQueueContextDigest(additionalContext))
    const changed = structuredClone(request)
    Object.assign(changed.params, { additionalContext: { selected_page: { kind: 'untrusted', value: 'changed' } } })
    expect(inspectNativeQueueWire(changed).contextDigest).not.toBe(inspectNativeQueueWire(request).contextDigest)
  })

  it('binds a queued native execution to the original workspace, model, and permission profile', async () => {
    const collaborationMode = {
      mode: 'default',
      settings: { developer_instructions: null, model: 'model', reasoning_effort: 'high' },
    }
    const options = {
      agentMode: 'full-access',
      executionHostId: 'local',
      permissionProfileId: ':danger-full-access',
      shouldSendPermissionOverrides: false,
      usePermissionSelection: false,
      permissionSelection: null,
      serviceTier: null,
      collaborationMode,
    }
    const context = { workspaceRoots: ['/project', '/other'] }
    const execution = nativeQueueExecutionFromRow('/project', context, options, options)
    expect(execution).toBeTypeOf('string')
    const request = message()
    Object.assign(request.params, {
      environments: [{ environmentId: 'local', cwd: '/project', runtimeWorkspaceRoots: context.workspaceRoots }],
      collaborationMode,
      permissions: ':danger-full-access',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      multiAgentMode: 'explicitRequestOnly',
      summary: 'detailed',
      personality: 'pragmatic',
      turnTrigger: 'composer',
    })
    expect(validNativeQueueTurn(request, 'model')).toBe(true)
    expect(inspectNativeQueueWire(request).contextDigest)
      .toBe(await nativeQueueContextDigest(undefined, 'queue', execution))
    const changed = structuredClone(request)
    Object.assign(changed.params, {
      environments: [{ environmentId: 'local', cwd: '/different', runtimeWorkspaceRoots: context.workspaceRoots }],
    })
    expect(inspectNativeQueueWire(changed).contextDigest).not.toBe(inspectNativeQueueWire(request).contextDigest)
    expect(validNativeQueueTurn({ ...request, params: { ...request.params, permissions: ':workspace' } }, 'model'))
      .toBe(false)
    expect(validNativeQueueTurn({ ...request, params: { ...request.params, approvalPolicy: 'on-request' } }, 'model'))
      .toBe(false)
    expect(validNativeQueueTurn(request, 'other-model')).toBe(false)
  })

  it('offers only a one-newline native representation as an alternate payload', async () => {
    const initial = message()
    const steer = { ...initial, method: 'turn/steer', params: { ...initial.params, expectedTurnId: 'turn-a' } }
    delete (steer.params as { model?: string }).model
    steer.params.input[0]!.text = 'hello\n\n'
    const parsed = inspectNativeQueueWire(steer)
    expect(parsed.newlinePayloadDigest).toBe(await nativeQueuePayloadDigest('hello\n', { prompt: 'hello\n' }))
    expect(parsed.newlinePayloadDigest).not.toBe(await nativeQueuePayloadDigest('hello', { prompt: 'hello' }))
    expect(inspectNativeQueueWire({ ...steer, method: 'turn/start' }).newlinePayloadDigest)
      .toBe(parsed.newlinePayloadDigest)
  })
})
