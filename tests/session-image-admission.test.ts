import { decodableCodexImages } from '../packages/cli/src/providers/codex-image-decode.js'
import { describe, expect, it, vi } from 'vitest'
import { exactNativeToolWitness, withNativeToolCall } from '../packages/cli/src/launcher/native-delegated-tool-call.js'
import { imageAdmission, reviewedInlineImages } from '../packages/cli/src/launcher/session-image-admission.js'
import { declaredImageSupport, nativeImageSupport } from '../packages/cli/src/providers/model-image-support.js'
import { prepareFileTurn } from '../packages/cli/src/providers/local-turn-files.js'
import type { ProviderConnection } from '../packages/cli/src/providers/contracts.js'
import type { NativeSubmissionControlServer } from '../packages/cli/src/launcher/native-submission-control-server.js'

const image = {
  type: 'image',
  url:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGP4qJZAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULACU23EzyKFLPAAAAAElFTkSuQmCC',
}
const session = { providerId: 'provider', remoteSessionId: 'session' }, model = 'selected'
const params = { model, input: [image] }
const files = {
  contract: 'cordisx.platform-turn-files/v1',
  schemaVersion: 1,
  expectedModelId: model,
  items: [{ name: 'image', mediaType: 'image/png', data: image.url.split(',')[1]! }],
} as const

describe('image admission at the selected model and runtime', () => {
  it('rejects a PNG with intact magic bytes but a corrupted IDAT checksum', async () => {
    const bytes = Buffer.from(image.url.split(',')[1]!, 'base64')
    const idat = bytes.indexOf('IDAT') - 4
    const crc = idat + 8 + bytes.readUInt32BE(idat)
    bytes[crc] = bytes[crc]! ^ 255
    expect(await decodableCodexImages([{ type: 'image', url: 'data:image/png;base64,' + bytes.toString('base64') }]))
      .toBe(false)
  })
  it('distinguishes an excluded image from an incomplete or ambiguous runtime catalog', async () => {
    expect(declaredImageSupport(['text', 'image', 'audio'])).toBe(true)
    expect(declaredImageSupport(['text', 'audio'])).toBe(false)
    for (const bad of [null, [], ['text', 12], ['future']]) expect(declaredImageSupport(bad)).toBeUndefined()
    const candidate = { model, hidden: false, inputModalities: ['text', 'image'] }
    const missing = vi.fn(async () => ({ data: [candidate], nextCursor: 'again' }))
    expect(await nativeImageSupport(missing, session.providerId, model)).toBeUndefined()
    expect(await nativeImageSupport(async () => ({ data: [candidate, candidate] }), session.providerId, model))
      .toBeUndefined()
    expect(
      await nativeImageSupport(
        async () => {
          throw Error('failed')
        },
        session.providerId,
        model,
      ),
    ).toBeUndefined()
    const read = vi.fn(async (p: Readonly<Record<string, unknown>>) =>
      p.cursor ? { data: [candidate] } : { data: [], nextCursor: 'next' }
    )
    expect(await nativeImageSupport(read, session.providerId, model)).toBe(true)
    expect(read).toHaveBeenLastCalledWith(
      expect.objectContaining({ modelProvider: session.providerId, cursor: 'next' }),
    )
  })
  it('requires the same service and native model, and refuses unpinned or steering image inputs before a write', async () => {
    const nativeRequest = vi.fn(async (method: string) =>
      method === 'thread/read'
        ? { thread: { id: session.remoteSessionId, modelProvider: session.providerId } }
        : { data: [{ model, hidden: false, inputModalities: ['text', 'image'] }] }
    )
    const native = { nativeRequest } as unknown as Pick<NativeSubmissionControlServer, 'nativeRequest'>
    const entry = (id: string, supported?: boolean) => ({
      providerId: id,
      pluginId: 'fixture',
      models: [{
        id: model,
        label: model,
        aliases: [],
        ...(supported === undefined ? {} : { supportsImageInput: supported }),
      }],
    })
    const probe = (
      catalog: () => Promise<ReturnType<typeof entry>[]>,
      input: Record<string, unknown> = params,
      mode = 'start',
    ) => imageAdmission(native, catalog, session.remoteSessionId, input, mode)
    expect(
      await probe(async () => [entry(session.providerId, true)], {
        ...params,
        collaborationMode: { settings: { model: 'other' } },
      }),
    ).toBe('session-image-capability-unconfirmed')
    expect(await probe(async () => [entry('other', true)])).toBe('session-image-capability-unconfirmed')
    expect(await probe(async () => [entry(session.providerId)])).toBe('session-image-capability-unconfirmed')
    expect(await probe(async () => [entry(session.providerId, false)])).toBe('session-image-unsupported')
    expect(await probe(async () => [entry(session.providerId, true)], { input: [image] })).toBe(
      'session-image-capability-unconfirmed',
    )
    expect(await probe(async () => [entry(session.providerId, true)], params, 'steer')).toBe(
      'session-image-capability-unconfirmed',
    )
    expect(await probe(async () => [entry(session.providerId, true)])).toBeUndefined()
    expect(nativeRequest.mock.calls.every(([method]) => method === 'thread/read' || method === 'model/list')).toBe(true)
  })
  it('retains the approved model, bytes, target and operation in one exact invocation', () => {
    const source = 'source', target = 'target', operationId = 'operation', turn = 'source-turn'
    const args = { runtime: 'codex', mode: 'start', sessionId: target, operationId, params }
    const metadata = { 'openai/threadId': source, 'openai/turnId': turn, 'openai/toolCallId': 'call' }
    const marker = {
      type: 'text',
      text: '[CordisX delegated input ' + JSON.stringify({ kind: 'agent-delegated', sessionId: source, operationId })
        + ']',
      text_elements: [],
    }
    const request = { threadId: target, clientUserMessageId: operationId, model, input: [marker, image] }
    withNativeToolCall('unified-session:send', args, metadata, () => true, () => {
      expect(exactNativeToolWitness('turn/start', request)).toMatchObject({ source, turn, call: 'call' })
      for (
        const change of [{ threadId: 'other' }, { model: 'other' }, { clientUserMessageId: 'other' }, {
          input: [marker, { ...image, url: image.url + 'AA' }],
        }, { input: [marker, { type: 'localImage', path: 'synthetic' }] }]
      ) {
        expect(exactNativeToolWitness('turn/start', { ...request, ...change })).toBeUndefined()
      }
    })
    expect(exactNativeToolWitness('turn/start', request)).toBeUndefined()
    for (
      const value of [
        { type: 'image', url: 'https://example.test/image.png' },
        { type: 'localImage', path: '/synthetic' },
        { ...image, detail: 'high' },
        { ...image, url: image.url + '=' },
      ]
    ) expect(reviewedInlineImages([value])).toBe(false)
  })
  it('publishes a file diagnostic only for a matched, pre-dispatch admission', async () => {
    const feature = 'turn-input-images/v1', excluded = 'turn-input-images-unsupported/v1'
    const probe = async (features: string[], runtime: boolean | undefined, readModel = model) => {
      const provider = {
        listModels: async () => ({
          ok: true,
          value: [{
            ref: { providerId: session.providerId, modelId: model },
            features: ['turn-input-files/v1', ...features],
          }],
        }),
        readSession: async () => ({
          ok: true,
          value: { ref: session, state: 'active', model: { modelId: readModel }, turns: [] },
        }),
      } as unknown as Pick<ProviderConnection, 'listModels' | 'readSession'>
      return await prepareFileTurn(provider, session, '', files, undefined, async () => runtime)
    }
    for (
      const [features, runtime, reason] of [
        [[], true, 'capability-unconfirmed'],
        [[feature, excluded], true, 'capability-unconfirmed'],
        [[excluded], true, 'unsupported'],
        [[feature], undefined, 'capability-unconfirmed'],
        [[feature], false, 'unsupported'],
      ] as const
    ) {
      expect(await probe([...features], runtime)).toMatchObject({
        ok: false,
        error: { fileInput: { kind: 'image', reason, dispatch: 'not-dispatched' } },
      })
    }
    expect(await probe([feature], true)).toMatchObject({ ok: true, value: { model, input: [image] } })
    const changed = await probe([feature], true, 'another-model')
    expect(changed.ok).toBe(false)
    if (!changed.ok) expect(changed.error.fileInput).toBeUndefined()
  })
})
