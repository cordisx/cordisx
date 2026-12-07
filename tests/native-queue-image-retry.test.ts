import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { dispatchNativeQueue } from '../packages/cli/assets/launcher/native-queue-dispatch.mjs'
import { prepareCompactQueueImage } from '../packages/cli/assets/launcher/native-queue-local-image.mjs'
import { inspectNativeQueueWire } from '../packages/cli/assets/launcher/native-queue-wire.mjs'
import { prepareNativeQueueBinding } from '../packages/cli/src/renderer/native-queue-bind-prepare.js'
import { nativeEnrichedText } from '../packages/cli/src/renderer/native-queue-payload.js'

import { fixture, payloadDigest, queueId, scope, textDigest, threadId } from './fixtures/native-queue-authority.js'

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSEAAAAAASUVORK5CYII=',
  'base64',
)
const paths: string[] = []
afterEach(async () => {
  await Promise.all(paths.splice(0).map(file => unlink(file)))
})

async function setup() {
  const file = path.join(await realpath(tmpdir()), 'codex-clipboard-' + randomUUID() + '.png')
  await writeFile(file, png, { flag: 'wx', mode: 0o600 })
  paths.push(file)
  const context = {
    prompt: 'shape',
    __cordisxQueueKind: 'queue',
    turnTrigger: 'composer',
    workspaceRoots: ['/project'],
    imageAttachments: [{
      id: 'img',
      filename: 'different-display-name.png',
      localPath: file,
      uploadStatus: 'idle',
      src: 'data:image/png;base64,' + png.toString('base64'),
    }],
    attachmentOrder: [JSON.stringify(['image', 'img'])],
  }
  const options = {
    executionHostId: 'local',
    agentMode: 'custom',
    permissionProfileId: null,
    shouldSendPermissionOverrides: false,
    usePermissionSelection: false,
    permissionSelection: null,
    serviceTier: null,
    collaborationMode: {
      mode: 'default',
      settings: { model: 'model-a', reasoning_effort: null, developer_instructions: null },
    },
  }
  const bind = {
    threadId,
    queueId,
    cwd: '/project',
    options,
    submissionOptions: options,
    context,
    text: context.prompt,
    admission: 'admission',
    explicitRetry: true,
  }
  const params = {
    threadId: bind.threadId,
    clientUserMessageId: bind.queueId,
    model: 'model-a',
    input: [{ type: 'text', text: nativeEnrichedText('shape', context, true)!.text }, {
      type: 'localImage',
      path: file,
    }],
    personality: 'friendly',
    summary: 'detailed',
    multiAgentMode: 'explicitRequestOnly',
    turnTrigger: 'composer',
    permissions: null,
    sandboxPolicy: null,
    approvalPolicy: null,
    cwd: null,
    effort: null,
    responsesapiClientMetadata: { 'cordisx.queue_intent': 'a'.repeat(43), workspace_kind: 'project' },
  }
  const message = { id: 18, method: 'turn/start', params }
  const read = async () => ({ thread: { id: threadId, cwd: '/project', status: { type: 'idle' } } })
  return { file, message, bind, read, parsed: inspectNativeQueueWire(message) }
}

it('binds the visible row to the exact project, ordered native paths and original bytes', async () => {
  const { file, message, bind, read, parsed } = await setup()
  const row = await prepareNativeQueueBinding(bind)
  expect(row?.compactImage).toBeDefined()
  const shape = await prepareCompactQueueImage(message, parsed, read)
  expect(shape!.digest).toBe(row!.compactImage!.shape)
  const frozen = await shape!.freeze()
  expect(frozen!.digest).toBe(row!.compactImage!.bytes)
  expect(frozen!.input).toEqual([{ type: 'image', url: bind.context.imageAttachments[0]!.src }])
  const replacement = Buffer.concat([png, Buffer.from('changed')])
  await writeFile(file, replacement)
  expect((await shape!.freeze())!.digest).not.toBe(frozen!.digest)
  expect(frozen!.input[0]!.url).toBe(bind.context.imageAttachments[0]!.src)
  const moved = await prepareCompactQueueImage(
    message,
    parsed,
    async () => ({ thread: { ...(await read()).thread, cwd: '/other' } }),
  )
  expect(moved!.digest).not.toBe(shape!.digest)
})

it('preserves explicit controls and refuses a changed thread or a substituted file', async () => {
  const { file, message, bind, read, parsed } = await setup()
  const explicit = { ...bind.options, permissionProfileId: ':read-only' }
  expect((await prepareNativeQueueBinding({ ...bind, options: explicit, submissionOptions: explicit }))?.compactImage)
    .toBeUndefined()
  expect((await prepareNativeQueueBinding({ ...bind, explicitRetry: false }))?.compactImage).toBeUndefined()
  expect(
    await prepareCompactQueueImage(
      { ...message, params: { ...message.params, approvalPolicy: 'never' } },
      parsed,
      read,
    ),
  ).toBeUndefined()
  await expect(
    prepareCompactQueueImage(message, parsed, async () => ({ thread: { ...(await read()).thread, id: 'other' } })),
  ).rejects.toThrow()
  const shape = await prepareCompactQueueImage(message, parsed, read)
  await unlink(file)
  await symlink('/dev/null', file)
  await expect(shape!.freeze()).rejects.toThrow()
})

it('requires the original bytes before authorizing a path-bound image retry', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cordisx-image-authority-'))
  const a = fixture(() => path.join(dir, 'ledger')).create()
  const shape = 'd'.repeat(64)
  const bytes = 'e'.repeat(64)
  const context = 'f'.repeat(64)
  const { admission } = await a.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
  const { ticket } = await a.bind(
    scope,
    admission,
    threadId,
    queueId,
    payloadDigest,
    textDigest,
    context,
    undefined,
    undefined,
    { shape, bytes },
  )
  const request = {
    threadId,
    queueId,
    payloadDigest,
    ticket,
    requestId: 'request',
    hasImage: true,
    compactImageDigest: shape,
  }
  try {
    await expect(a.reserve({ ...request, compactImageDigest: bytes })).rejects.toThrow()
    await expect(a.reserve({ ...request, threadId: 'other' })).rejects.toThrow()
    const prepared = await a.reserve(request)
    expect(prepared.compactImage).toBe(true)
    expect(await a.authorize(request.requestId, '1'.repeat(64))).toBe(false)
    await a.complete(request.requestId)
    await a.reserve(request)
    expect(await a.authorize(request.requestId, bytes)).toBe(true)
    await a.complete(request.requestId)
    await a.reserve(request)
    expect(await a.authorize(request.requestId, bytes)).toBe(false)
  } finally {
    await a.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each(['same-row', 'changed-file', 'changed-project'] as const)(
  'dispatches only the exact stored image for %s',
  async scenario => {
    const { file, bind, message, parsed, read } = await setup()
    const d = await mkdtemp(path.join(tmpdir(), 'cordisx-image-dispatch-'))
    const authority = fixture(() => path.join(d, 'ledger')).create()
    const row = (await prepareNativeQueueBinding(bind))!
    expect(row.payloadDigest).toBe(parsed.payloadDigest)
    const { admission } = await authority.prepare(scope, {
      kind: 'queue',
      threadId,
      textDigest: row.textDigest,
      payloadDigest: row.payloadDigest,
    })
    const { ticket } = await authority.bind(
      scope,
      admission,
      threadId,
      queueId,
      row.payloadDigest,
      row.textDigest,
      row.contextDigest,
      undefined,
      undefined,
      row.compactImage,
    )
    message.params.responsesapiClientMetadata['cordisx.queue_intent'] = ticket
    const write = vi.fn(async (_line: string) => undefined)
    const reject = vi.fn()
    let reads = 0
    try {
      if (scenario === 'changed-file') await writeFile(file, Buffer.concat([png, Buffer.from('substituted')]))
      await dispatchNativeQueue(message, {
        readThread: async () => {
          const observed = await read()
          if (++reads > 1 && scenario === 'changed-project') observed.thread.cwd = '/changed'
          return observed
        },
        gate: { begin: () => 1, current: () => true, end: () => {} },
        desktopCalls: new Map(),
        tracking: { pinQueue: async () => true, unpinQueue: async () => {}, uncertain: async () => {} },
        forwardNative: write,
        reject,
        controlCall: (
          method: string,
          params: Parameters<typeof authority.reserve>[0] & { imageBytesDigest?: string; abandonToken: string },
        ) => {
          if (method === 'queue-reserve') return authority.reserve(params)
          if (method === 'queue-authorize') return authority.authorize(params.requestId, params.imageBytesDigest)
          if (method === 'queue-abandon') return authority.abandonUnsent(params.requestId, params.abandonToken)
          return authority.complete(params.requestId)
        },
      })
      if (scenario === 'same-row') {
        expect(reject).not.toHaveBeenCalled()
        expect(write).toHaveBeenCalledTimes(1)
        const sent = JSON.parse(write.mock.calls[0]![0]).params
        expect(sent.input[1]).toEqual({ type: 'image', url: bind.context.imageAttachments[0]!.src })
        expect(sent).toMatchObject({
          model: 'model-a',
          approvalPolicy: null,
          sandboxPolicy: null,
          personality: 'friendly',
          responsesapiClientMetadata: { workspace_kind: 'project' },
        })
      } else {
        expect(write).not.toHaveBeenCalled()
        expect(reject).toHaveBeenCalledOnce()
      }
    } finally {
      await authority.close()
      await rm(d, { recursive: true, force: true })
    }
  },
)
