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

it('binds compact image retries with explicit reasoning effort and rejects mismatched effort', async () => {
  const { bind, message, read } = await setup()
  const withEffort = {
    ...bind.options,
    collaborationMode: {
      mode: 'default',
      settings: { model: 'model-a', reasoning_effort: 'high', developer_instructions: null },
    },
  }
  const row = await prepareNativeQueueBinding({ ...bind, options: withEffort, submissionOptions: withEffort })
  expect(row?.compactImage).toBeDefined()
  const matching = { ...message, params: { ...message.params, effort: 'high' } }
  const shape = await prepareCompactQueueImage(matching, inspectNativeQueueWire(matching), read)
  expect(shape?.digest).toBe(row!.compactImage!.shape)
  const mismatched = { ...message, params: { ...message.params, effort: 'low' } }
  const wrongShape = await prepareCompactQueueImage(mismatched, inspectNativeQueueWire(mismatched), read)
  expect(wrongShape?.digest).not.toBe(row!.compactImage!.shape)
})

it('allows failed-image retry across restart after proven pre-turn rejection while keeping unknown outcomes fenced', async () => {
  const { bind, message, read } = await setup()
  const dir = await mkdtemp(path.join(tmpdir(), 'cordisx-image-restart-'))
  const f1 = fixture(() => path.join(dir, 'ledger'))
  const first = f1.create()
  const f2 = fixture(() => path.join(dir, 'ledger'))
  f2.state.owner = { id: 'owner-1', generation: 'generation-2' }
  const restarted = f2.create()
  const row = (await prepareNativeQueueBinding(bind))!
  try {
    // 1. Before restart: reserve, authorize, then abandon after proven pre-turn native provider failure.
    const prep1 = await first.prepare(scope, {
      kind: 'queue',
      threadId,
      textDigest: row.textDigest,
      payloadDigest: row.payloadDigest,
    })
    const bound1 = await first.bind(
      scope,
      prep1.admission,
      threadId,
      queueId,
      row.payloadDigest,
      row.textDigest,
      row.contextDigest,
      undefined,
      undefined,
      row.compactImage,
    )
    const res1 = await first.reserve({
      ticket: bound1.ticket,
      threadId,
      queueId,
      payloadDigest: row.payloadDigest,
      contextDigest: row.contextDigest,
      requestId: 'before-restart',
      hasImage: true,
      compactImageDigest: row.compactImage!.shape,
    })
    expect(await first.authorize('before-restart', row.compactImage!.bytes)).toBe(true)
    expect(await first.abandonUnsent('before-restart', res1.abandonToken)).toBe(true)

    // 2. After restart (new ownerGeneration): explicit user retry rebinds cleanly and delivers the exact image.
    const prep2 = await restarted.prepare(scope, {
      kind: 'queue',
      threadId,
      textDigest: row.textDigest,
      payloadDigest: row.payloadDigest,
    })
    const bound2 = await restarted.bind(
      scope,
      prep2.admission,
      threadId,
      queueId,
      row.payloadDigest,
      row.textDigest,
      row.contextDigest,
      undefined,
      undefined,
      row.compactImage,
    )
    message.params.responsesapiClientMetadata['cordisx.queue_intent'] = bound2.ticket
    const write = vi.fn(async (_line: string) => undefined)
    const reject = vi.fn()
    await dispatchNativeQueue(message, {
      readThread: read,
      gate: { begin: () => 1, current: () => true, end: () => {} },
      desktopCalls: new Map(),
      queueAbandonTokens: new Map(),
      tracking: { pinQueue: async () => true, unpinQueue: async () => {}, uncertain: async () => {} },
      forwardNative: write,
      reject,
      controlCall: (
        method: string,
        params: Parameters<typeof restarted.reserve>[0] & { imageBytesDigest?: string; abandonToken: string },
      ) => {
        if (method === 'queue-reserve') return restarted.reserve(params)
        if (method === 'queue-authorize') return restarted.authorize(params.requestId, params.imageBytesDigest)
        if (method === 'queue-abandon') return restarted.abandonUnsent(params.requestId, params.abandonToken)
        return restarted.complete(params.requestId)
      },
    })
    expect(reject).not.toHaveBeenCalled()
    expect(write).toHaveBeenCalledTimes(1)
    expect(JSON.parse(write.mock.calls[0]![0]).params.input[1]).toEqual({
      type: 'image',
      url: bind.context.imageAttachments[0]!.src,
    })

    // 3. Unknown outcome (no abandon): claim remains spent across another restart and refuses replay.
    const f3 = fixture(() => path.join(dir, 'ledger'))
    f3.state.owner = { id: 'owner-1', generation: 'generation-3' }
    const afterUnknown = f3.create()
    try {
      const prep3 = await afterUnknown.prepare(scope, {
        kind: 'queue',
        threadId,
        textDigest: row.textDigest,
        payloadDigest: row.payloadDigest,
      })
      const bound3 = await afterUnknown.bind(
        scope,
        prep3.admission,
        threadId,
        queueId,
        row.payloadDigest,
        row.textDigest,
        row.contextDigest,
        undefined,
        undefined,
        row.compactImage,
      )
      await afterUnknown.reserve({
        ticket: bound3.ticket,
        threadId,
        queueId,
        payloadDigest: row.payloadDigest,
        contextDigest: row.contextDigest,
        requestId: 'after-unknown',
        hasImage: true,
        compactImageDigest: row.compactImage!.shape,
      })
      expect(await afterUnknown.authorize('after-unknown', row.compactImage!.bytes)).toBe(false)
    } finally {
      await afterUnknown.close()
    }
  } finally {
    await first.close()
    await restarted.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each(
  [
    ['jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])],
    [
      'webp',
      'image/webp',
      Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')]),
    ],
    ['gif', 'image/gif', Buffer.from('GIF89a\x01\x00\x01\x00', 'binary')],
  ] as const,
)('supports %s clipboard images on compact retry while rejecting magic-byte mismatches', async (ext, mime, bytes) => {
  const file = path.join(await realpath(tmpdir()), `codex-clipboard-${randomUUID()}.${ext}`)
  await writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
  paths.push(file)
  const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`
  const context = {
    prompt: 'shape',
    __cordisxQueueKind: 'queue',
    turnTrigger: 'composer',
    workspaceRoots: ['/project'],
    imageAttachments: [{
      id: 'img',
      filename: `attachment.${ext}`,
      localPath: file,
      uploadStatus: 'idle',
      src: dataUrl,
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
  const message = {
    id: 24,
    method: 'turn/start',
    params: {
      threadId,
      clientUserMessageId: queueId,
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
    },
  }
  const read = async () => ({ thread: { id: threadId, cwd: '/project', status: { type: 'idle' } } })
  const row = await prepareNativeQueueBinding(bind)
  expect(row?.compactImage).toBeDefined()
  const shape = await prepareCompactQueueImage(message, inspectNativeQueueWire(message), read)
  expect(shape?.digest).toBe(row!.compactImage!.shape)
  const frozen = await shape!.freeze()
  expect(frozen?.digest).toBe(row!.compactImage!.bytes)
  expect(frozen?.input).toEqual([{ type: 'image', url: dataUrl }])
  // Corrupt magic bytes -> freeze must reject the mismatched file.
  await writeFile(file, Buffer.from('not-an-image-payload'))
  expect(await shape!.freeze()).toBeUndefined()
})
