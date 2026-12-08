import { describe, expect, it, vi } from 'vitest'
import { inspectNativeQueueWire, validNativeQueueTurn } from '../packages/cli/assets/launcher/native-queue-wire.mjs'
import { dispatchNativeQueue } from '../packages/cli/assets/launcher/native-queue-dispatch.mjs'
import { prepareNativeQueueBinding } from '../packages/cli/src/renderer/native-queue-bind-prepare.js'
import { nativeEnrichedText } from '../packages/cli/src/renderer/native-queue-payload.js'

const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSEAAAAAASUVORK5CYII='
const ticket = 'a'.repeat(43)

function fixture() {
  const context = {
    prompt: 'synthetic',
    __cordisxQueueKind: 'queue',
    turnTrigger: 'composer',
    workspaceRoots: ['/project'],
    imageAttachments: [{
      id: 'one',
      filename: 'different-display-name.png',
      localPath: '/synthetic/one.png',
      src: image,
      uploadStatus: 'idle',
    }],
    attachmentOrder: [JSON.stringify(['image', 'one'])],
  }
  const mode = { mode: 'default', settings: { model: 'model', reasoning_effort: 'high', developer_instructions: null } }
  const options = {
    executionHostId: 'remote-host',
    agentMode: 'custom',
    permissionProfileId: null,
    shouldSendPermissionOverrides: false,
    usePermissionSelection: false,
    permissionSelection: null,
    serviceTier: null,
    collaborationMode: mode,
  }
  const binding = {
    threadId: 'thread',
    queueId: 'row',
    text: 'synthetic',
    context,
    cwd: '/project',
    options,
    submissionOptions: options,
    admission: 'admission',
  }
  const message = {
    id: 7,
    method: 'turn/start',
    params: {
      threadId: 'thread',
      clientUserMessageId: 'row',
      model: 'model',
      environments: [{ environmentId: 'remote-host', cwd: '/project', runtimeWorkspaceRoots: ['/project'] }],
      collaborationMode: mode,
      input: [{ type: 'text', text: nativeEnrichedText('synthetic', context, true)!.text, text_elements: [] }, {
        type: 'image',
        url: image,
      }],
      responsesapiClientMetadata: { 'cordisx.queue_intent': ticket },
    },
  }
  return { binding, message }
}

describe('remote native queued image', () => {
  it('matches the native basename header for a local image', async () => {
    const { binding, message } = fixture()
    binding.options.executionHostId = 'local'
    message.params.environments[0]!.environmentId = 'local'
    Object.assign(message.params.input[1]!, { type: 'localImage', path: '/synthetic/one.png' })
    delete (message.params.input[1] as { url?: string }).url
    const row = await prepareNativeQueueBinding(binding)
    expect(row).toBeDefined()
    expect(inspectNativeQueueWire(message).contextDigest).toBe(row!.contextDigest)
  })

  it('binds the exact inline bytes, header, execution host and target', async () => {
    const { binding, message } = fixture()
    const row = await prepareNativeQueueBinding(binding)
    expect(row).toBeDefined()
    const wire = inspectNativeQueueWire(message)
    expect(wire).toMatchObject({ hasImage: true, payloadDigest: row!.payloadDigest, contextDigest: row!.contextDigest })
    expect(validNativeQueueTurn(message, 'model')).toBe(true)
    const changed = structuredClone(message)
    changed.params.input[1]!.url = image.replace('AAAAE', 'AAAAF')
    expect(inspectNativeQueueWire(changed).contextDigest).not.toBe(row!.contextDigest)
    const conflicting = structuredClone(message)
    Object.assign(conflicting.params.input[1]!, { image_url: image.replace('AAAAE', 'AAAAF') })
    expect(() => inspectNativeQueueWire(conflicting)).toThrow('Conflicting queued image URLs')
    const other = structuredClone(message)
    other.params.environments[0]!.environmentId = 'other-host'
    expect(inspectNativeQueueWire(other).contextDigest).not.toBe(row!.contextDigest)
  })

  it('forwards the original inline image once only after the row digest is accepted', async () => {
    const { binding, message } = fixture()
    Object.assign(message.params.input[1]!, { detail: 'high', futureField: { keep: true } })
    const row = await prepareNativeQueueBinding(binding)
    expect(row).toBeDefined()
    const forwardNative = vi.fn(async () => {})
    const reject = vi.fn(async () => {})
    const controlCall = vi.fn(async (method, value) => {
      if (method === 'queue-reserve') {
        if (value.threadId !== 'thread' || value.contextDigest !== row!.contextDigest) throw new Error('mismatch')
        return { selection: { threadId: 'thread', model: 'model' }, abandonToken: 'b'.repeat(43) }
      }
      if (method === 'queue-authorize') return true
      return true
    })
    await dispatchNativeQueue(message, {
      gate: { begin: () => 'gate', current: () => true, handoff: () => true, end: () => {} },
      desktopCalls: new Map(),
      tracking: { pinQueue: async () => true, unpinQueue: async () => {}, uncertain: async () => {} },
      forwardNative,
      reject,
      controlCall,
    })
    expect(reject).not.toHaveBeenCalled()
    expect(forwardNative).toHaveBeenCalledTimes(1)
    expect(JSON.parse(forwardNative.mock.calls[0]![0]).params.input[1]).toEqual({
      type: 'image',
      url: image,
      detail: 'high',
      futureField: { keep: true },
    })
  })

  it('forwards a follow-up when Desktop adds its clock context at dispatch', async () => {
    const { binding, message } = fixture()
    binding.context.__cordisxQueueKind = 'steer'
    Object.assign(binding.context, { additionalContext: { page: { kind: 'untrusted', value: 'original' } } })
    Object.assign(message, { method: 'turn/steer' })
    Object.assign(message.params, { expectedTurnId: 'active-turn' })
    delete (message.params as { model?: string }).model
    delete (message.params as { environments?: unknown }).environments
    delete (message.params as { collaborationMode?: unknown }).collaborationMode
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date())
    const additionalContext = {
      page: { kind: 'untrusted', value: 'original' },
      codex_apps_client_time_context: {
        kind: 'application',
        value:
          `<timezone>UTC</timezone>\n<current_date>${date}</current_date>\nUse this client time context for user-facing dates, times, and schedules instead of the execution host's timezone and current date.`,
      },
    }
    Object.assign(message.params, { additionalContext })
    const row = await prepareNativeQueueBinding(binding)
    expect(row).toBeDefined()
    expect(inspectNativeQueueWire(message).contextDigest).toBe(row!.contextDigest)
    const forwardNative = vi.fn(async () => {})
    const reject = vi.fn(async () => {})
    await dispatchNativeQueue(message, {
      gate: { begin: () => 'gate', current: () => true, handoff: () => true, end: () => {} },
      desktopCalls: new Map(),
      tracking: { pinQueue: async () => true, unpinQueue: async () => {}, uncertain: async () => {} },
      forwardNative,
      reject,
      controlCall: vi.fn(async (method, value) => {
        if (method === 'queue-reserve') {
          if (value.contextDigest !== row!.contextDigest || value.expectedTurnId !== 'active-turn') {
            throw new Error('mismatch')
          }
          return { selection: { threadId: 'thread', model: 'model' }, abandonToken: 'b'.repeat(43) }
        }
        return true
      }),
    })
    expect(reject).not.toHaveBeenCalled()
    expect(forwardNative).toHaveBeenCalledOnce()
    const forwarded = JSON.parse(forwardNative.mock.calls[0]![0])
    expect(forwarded.params.additionalContext).toEqual(additionalContext)
    expect(forwarded.params.input[1]).toEqual(message.params.input[1])
    const changed = structuredClone(message)
    Object.assign(changed.params, {
      additionalContext: { ...additionalContext, page: { kind: 'untrusted', value: 'changed' } },
    })
    expect(inspectNativeQueueWire(changed).contextDigest).not.toBe(row!.contextDigest)
  })

  it('rejects a changed image representation between native input and execution preparation', async () => {
    const { message } = fixture()
    const prepared = structuredClone(message)
    Object.assign(prepared.params.input[1]!, { detail: 'high' })
    const forwardNative = vi.fn(async () => {})
    const reject = vi.fn(async () => {})
    await dispatchNativeQueue(prepared, {
      originalMessage: message,
      gate: { begin: () => 'gate', current: () => true, end: () => {} },
      desktopCalls: new Map(),
      tracking: { pinQueue: async () => true, unpinQueue: async () => {}, uncertain: async () => {} },
      forwardNative,
      reject,
      controlCall: vi.fn(async () => true),
    })
    expect(reject).toHaveBeenCalledOnce()
    expect(forwardNative).not.toHaveBeenCalled()
  })
})
