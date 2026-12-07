import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createHmac } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NativeQueueAuthority } from '../packages/cli/assets/launcher/native-queue-authority.mjs'

const threadId = 'native-thread'
const queueId = 'queue-row'
const payloadDigest = 'a'.repeat(64)
const textDigest = 'b'.repeat(64)
const scope = { id: 'renderer-generation-1', valid: true }

let sandbox: string
let directory: string

function fixture() {
  const state = {
    selected: { threadId, providerId: 'provider-a', model: 'model-a', revision: '1', pending: false },
    owner: { id: 'stable-owner', generation: 'owner-generation-1' },
    thread: {
      threadId,
      exists: true,
      providerId: 'provider-a',
      model: 'model-a',
      idle: true,
      activeTurnId: undefined as string | undefined,
    },
    catalog: true,
    replay: true,
    validLease: true,
    imageAllowed: true,
    serviceFingerprint: 'c'.repeat(64),
    serial: 0,
    disposed: [] as number[],
    cleanupReports: 0,
    beforePrepare: undefined as undefined | (() => Promise<void>),
    beforeValidate: undefined as undefined | (() => Promise<void>),
    beforeRead: undefined as undefined | (() => Promise<void>),
    beforeReplay: undefined as undefined | (() => Promise<void>),
  }
  const dependencies = {
    scopeIdentity: (value: typeof scope) => value.id,
    checkScope: async (value: typeof scope) => value.valid,
    selectionSnapshot: async () => ({ ...state.selected }),
    resolveRemote: async (picked: { providerId: string; model: string }) =>
      state.catalog && picked.providerId === 'provider-a' && picked.model === 'model-a' ? { ...state.owner } : null,
    prepareLease: async () => {
      const id = ++state.serial
      await state.beforePrepare?.()
      return {
        id,
        serviceFingerprint: state.serviceFingerprint,
        privateConfig: { apiKey: 'private-credential', endpoint: 'private-endpoint', leaseId: id },
      }
    },
    validateLease: async () => {
      await state.beforeValidate?.()
      return state.validLease
    },
    disposeLease: async (lease: { id: number }) => {
      state.disposed.push(lease.id)
    },
    readThread: async () => {
      await state.beforeRead?.()
      return { ...state.thread }
    },
    canReplay: async () => {
      await state.beforeReplay?.()
      return state.replay
    },
    validateImage: async () => state.imageAllowed,
    onDisposeError: () => {
      state.cleanupReports++
    },
  }
  const create = (options = {}) => new NativeQueueAuthority({ directory, dependencies, ...options })
  return { state, dependencies, create }
}

async function issue(authority: ReturnType<ReturnType<typeof fixture>['create']>) {
  const { admission } = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
  return authority.bind(scope, admission, threadId, queueId, payloadDigest, textDigest)
}

function reservation(ticket: string, requestId: string | number = 'request-1') {
  return { ticket, threadId, queueId, payloadDigest, requestId }
}

function gate() {
  let release!: () => void
  let entered!: () => void
  const blocked = new Promise<void>(resolve => {
    release = resolve
  })
  const started = new Promise<void>(resolve => {
    entered = resolve
  })
  return {
    release,
    started,
    wait: async () => {
      entered()
      await blocked
    },
  }
}

beforeEach(async () => {
  sandbox = await mkdtemp(path.join(tmpdir(), 'cordisx-queue-authority-'))
  directory = path.join(sandbox, 'ledger')
  scope.valid = true
  scope.id = 'renderer-generation-1'
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(sandbox, { recursive: true, force: true })
})

describe('native queue authority', () => {
  it('reports only digest match booleans without changing binding decisions', async () => {
    const { create } = fixture()
    const authority = create()
    const events: unknown[] = []
    const first = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    await expect(
      authority.bind(
        scope,
        first.admission,
        threadId,
        queueId,
        'c'.repeat(64),
        textDigest,
        undefined,
        undefined,
        (name, value) => events.push([name, value]),
      ),
    ).rejects.toThrow('unavailable')
    expect(events).toEqual([['admission', true], ['text', true], ['payload', false]])
    expect(JSON.stringify(events)).not.toContain(payloadDigest)
    const second = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    await expect(
      authority.bind(
        scope,
        second.admission,
        threadId,
        queueId,
        payloadDigest,
        textDigest,
        undefined,
        undefined,
        () => {
          throw new Error('diagnostics failed')
        },
      ),
    ).resolves.toHaveProperty('ticket')
    await authority.close()
  })

  it('refuses a queued image if the selected model becomes explicitly unsupported before dispatch', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    await authority.reserve({ ...reservation(ticket), hasImage: true })
    state.imageAllowed = false
    expect(await authority.authorize('request-1')).toBe('image-unavailable')
    state.imageAllowed = true
    await authority.reserve({ ...reservation(ticket, 'request-2'), hasImage: true })
    expect(await authority.authorize('request-2')).toBe(true)
    await authority.close()
  })
  it('releases an unissued queue claim if image support changes during authorization', async () => {
    const { dependencies, create } = fixture()
    dependencies.validateImage = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(
      true,
    )
    const authority = create()
    const { ticket } = await issue(authority)
    await authority.reserve({ ...reservation(ticket), hasImage: true })
    expect(await authority.authorize('request-1')).toBe('image-unavailable')
    await authority.reserve({ ...reservation(ticket, 'request-2'), hasImage: true })
    expect(await authority.authorize('request-2')).toBe(true)
    await authority.close()
  })
  it('checks the service and thread concurrently while retaining the final scope check', async () => {
    const { state, dependencies, create } = fixture()
    const ownerGate = gate()
    const threadGate = gate()
    const started = new Set<string>()
    const resolveRemote = dependencies.resolveRemote
    dependencies.resolveRemote = async picked => {
      started.add('owner')
      await ownerGate.wait()
      return await resolveRemote(picked)
    }
    state.beforeRead = async () => {
      started.add('thread')
      await threadGate.wait()
    }
    const authority = create()
    const preparation = authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    try {
      await vi.waitFor(() => expect([...started].sort()).toEqual(['owner', 'thread']))
      scope.valid = false
      ownerGate.release()
      threadGate.release()
      await expect(preparation).rejects.toThrow('unavailable')
    } finally {
      ownerGate.release()
      threadGate.release()
      await preparation.catch(() => undefined)
      await authority.close()
    }
  })

  it('checks the thread and replay concurrently and rejects an owner change', async () => {
    const { state, create } = fixture()
    const authority = create()
    const issued = await issue(authority)
    const threadGate = gate()
    const replayGate = gate()
    const started = new Set<string>()
    state.beforeRead = async () => {
      started.add('thread')
      await threadGate.wait()
    }
    state.beforeReplay = async () => {
      started.add('replay')
      await replayGate.wait()
    }
    const pending = authority.reserve(reservation(issued.ticket))
    try {
      await vi.waitFor(() => expect([...started].sort()).toEqual(['replay', 'thread']))
      state.owner.generation = 'different-generation'
      threadGate.release()
      replayGate.release()
      await expect(pending).rejects.toThrow('unavailable')
    } finally {
      threadGate.release()
      replayGate.release()
      await pending.catch(() => undefined)
      await authority.close()
    }
  })

  it('rebinds the same queued row to the active turn without allowing a second delivery', async () => {
    const { state, create } = fixture()
    const authority = create()
    const queuedContext = 'd'.repeat(64)
    const steerContext = 'e'.repeat(64)
    const queued = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    const old = await authority.bind(
      scope,
      queued.admission,
      threadId,
      queueId,
      payloadDigest,
      textDigest,
      queuedContext,
    )
    state.thread.idle = false
    state.thread.activeTurnId = 'turn-a'
    const steer = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
    const promoted = await authority.bind(
      scope,
      steer.admission,
      threadId,
      queueId,
      payloadDigest,
      textDigest,
      steerContext,
      { ticket: old.ticket, contextDigest: queuedContext },
    )
    await authority.reserve({
      ...reservation(promoted.ticket),
      contextDigest: steerContext,
      kind: 'steer',
      expectedTurnId: 'turn-a',
    })
    expect(await authority.authorize('request-1')).toBe(true)
    await authority.complete('request-1')
    state.thread.idle = true
    state.thread.activeTurnId = undefined
    await authority.reserve({ ...reservation(old.ticket, 'old-row'), contextDigest: queuedContext })
    expect(await authority.authorize('old-row')).toBe(false)
    await authority.close()
  })

  it('keeps a Send now prepared while idle on the start path if the native turn changes', async () => {
    const { create, state } = fixture()
    const authority = create()
    const ticket = await issue(authority)
    state.thread.idle = false
    state.thread.activeTurnId = 'another-turn'
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow()
    await expect(authority.reserve({
      ...reservation(ticket),
      kind: 'steer',
      expectedTurnId: 'another-turn',
    })).rejects.toThrow()
  })

  it('rejects promotion when the original queue context or row has changed', async () => {
    const { state, create } = fixture()
    const authority = create()
    const queuedContext = 'd'.repeat(64)
    const queued = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    const old = await authority.bind(
      scope,
      queued.admission,
      threadId,
      queueId,
      payloadDigest,
      textDigest,
      queuedContext,
    )
    state.thread.idle = false
    state.thread.activeTurnId = 'turn-a'
    for (const [row, previousContext] of [[queueId, 'f'.repeat(64)], ['other-row', queuedContext]]) {
      const steer = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
      await expect(
        authority.bind(scope, steer.admission, threadId, row!, payloadDigest, textDigest, 'e'.repeat(64), {
          ticket: old.ticket,
          contextDigest: previousContext!,
        }),
      ).rejects.toThrow('unavailable')
    }
    await authority.close()
  })
  it('binds an immediate follow-up to the active native turn and claims it once', async () => {
    const { state, create } = fixture()
    state.thread.idle = false
    state.thread.activeTurnId = 'turn-a'
    const authority = create()
    const { admission } = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
    const { ticket } = await authority.bind(scope, admission, threadId, queueId, payloadDigest, textDigest)
    const request = { ...reservation(ticket), kind: 'steer' as const, expectedTurnId: 'turn-a' }
    await expect(authority.reserve({ ...request, expectedTurnId: 'turn-b' })).rejects.toThrow('unavailable')
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    await expect(authority.reserve(request)).resolves.toHaveProperty('selection')
    expect(await authority.authorize(request.requestId)).toBe(true)
    await authority.complete(request.requestId)
    await authority.reserve({ ...request, requestId: 'repeat' })
    expect(await authority.authorize('repeat')).toBe(false)
    await authority.close()
  })

  it('rejects a changed app context before reserving a follow-up', async () => {
    const { state, create } = fixture()
    state.thread.idle = false
    state.thread.activeTurnId = 'turn-a'
    const authority = create()
    const { admission } = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
    const contextDigest = 'd'.repeat(64)
    const { ticket } = await authority.bind(
      scope,
      admission,
      threadId,
      queueId,
      payloadDigest,
      textDigest,
      contextDigest,
    )
    const request = { ...reservation(ticket), contextDigest, kind: 'steer' as const, expectedTurnId: 'turn-a' }
    await expect(authority.reserve({ ...request, contextDigest: 'e'.repeat(64) })).rejects.toThrow('unavailable')
    await expect(authority.reserve(request)).resolves.toHaveProperty('selection')
    await authority.complete(request.requestId)
    await authority.close()
  })

  it('binds queued app context and rejects later changes', async () => {
    const { create } = fixture()
    const authority = create()
    const { admission } = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    const contextDigest = 'd'.repeat(64)
    const { ticket } = await authority.bind(
      scope,
      admission,
      threadId,
      queueId,
      payloadDigest,
      textDigest,
      contextDigest,
    )
    const request = { ...reservation(ticket), contextDigest }
    await expect(authority.reserve({ ...request, contextDigest: 'e'.repeat(64) })).rejects.toThrow('unavailable')
    await expect(authority.reserve(request)).resolves.toHaveProperty('selection')
    expect(await authority.authorize(request.requestId)).toBe(true)
    await authority.complete(request.requestId)
    await authority.close()
  })

  it('claims the authorized payload when the native steer adds exactly one final newline', async () => {
    const { state, create } = fixture()
    state.thread.idle = false
    state.thread.activeTurnId = 'turn-a'
    const authority = create()
    const { admission } = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
    const { ticket } = await authority.bind(scope, admission, threadId, queueId, payloadDigest, textDigest)
    const request = {
      ...reservation(ticket),
      kind: 'steer' as const,
      expectedTurnId: 'turn-a',
      payloadDigest: 'd'.repeat(64),
      newlinePayloadDigest: payloadDigest,
    }
    await expect(authority.reserve({ ...request, newlinePayloadDigest: 'e'.repeat(64) })).rejects.toThrow('unavailable')
    const reservationResult = await authority.reserve(request)
    expect(reservationResult.stripFinalNewline).toBe(true)
    expect(await authority.authorize(request.requestId)).toBe(true)
    await authority.complete(request.requestId)
    await authority.close()
  })

  it('claims a queued payload when the native builder adds exactly one final newline', async () => {
    const { create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    const request = { ...reservation(ticket), payloadDigest: 'd'.repeat(64), newlinePayloadDigest: payloadDigest }
    await expect(authority.reserve({ ...request, newlinePayloadDigest: 'e'.repeat(64) })).rejects.toThrow('unavailable')
    const result = await authority.reserve(request)
    expect(result.stripFinalNewline).toBe(true)
    expect(await authority.authorize(request.requestId)).toBe(true)
    await authority.complete(request.requestId)
    await authority.close()
  })

  it.each(['queue', 'steer'] as const)(
    'requires the current native provider and model before admitting %s',
    async kind => {
      const { state, create } = fixture()
      state.thread.idle = false
      state.thread.activeTurnId = 'turn-a'
      const authority = create()
      state.thread.model = 'different-model'
      await expect(authority.prepare(scope, { kind, threadId, textDigest, payloadDigest })).rejects.toThrow(
        'unavailable',
      )
      state.thread.model = 'model-a'
      state.thread.providerId = 'different-provider'
      await expect(authority.prepare(scope, { kind, threadId, textDigest, payloadDigest })).rejects.toThrow(
        'unavailable',
      )
      await authority.close()
    },
  )

  it('rejects an immediate follow-up if the active turn changes before binding or dispatch', async () => {
    const { state, create } = fixture()
    state.thread.idle = false
    state.thread.activeTurnId = 'turn-a'
    const authority = create()
    const first = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
    state.thread.activeTurnId = 'turn-b'
    await expect(authority.bind(scope, first.admission, threadId, queueId, payloadDigest, textDigest))
      .rejects.toThrow('unavailable')
    state.thread.activeTurnId = 'turn-a'
    const second = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
    const { ticket } = await authority.bind(scope, second.admission, threadId, queueId, payloadDigest, textDigest)
    const request = { ...reservation(ticket), kind: 'steer' as const, expectedTurnId: 'turn-a' }
    await authority.reserve(request)
    state.thread.activeTurnId = 'turn-b'
    await expect(authority.authorize(request.requestId)).rejects.toThrow('unavailable')
    await authority.complete(request.requestId)
    await authority.close()
  })

  it.each(['prepare', 'bind'] as const)(
    'rejects an active-turn change during %s lease preparation',
    async phase => {
      const { state, create } = fixture()
      state.thread.idle = false
      state.thread.activeTurnId = 'turn-a'
      const authority = create()
      const admission = phase === 'bind'
        ? (await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })).admission
        : undefined
      const pendingLease = gate()
      state.beforePrepare = pendingLease.wait
      const pending = phase === 'prepare'
        ? authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
        : authority.bind(scope, admission!, threadId, queueId, payloadDigest, textDigest)
      void pending.catch(() => undefined)
      try {
        await pendingLease.started
        state.thread.activeTurnId = 'turn-b'
      } finally {
        pendingLease.release()
      }
      await expect(pending).rejects.toThrow('unavailable')
      await authority.close()
      expect(state.disposed).toHaveLength(state.serial)
    },
  )

  it('rejects a turn change while the bound ticket is being finalized', async () => {
    const { state, create } = fixture()
    state.thread.idle = false
    state.thread.activeTurnId = 'turn-a'
    const authority = create()
    const { admission } = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
    const pendingValidation = gate()
    let validations = 0
    state.beforeValidate = async () => {
      if (++validations === 2) await pendingValidation.wait()
    }
    const binding = authority.bind(scope, admission, threadId, queueId, payloadDigest, textDigest)
    void binding.catch(() => undefined)
    try {
      await pendingValidation.started
      state.thread.activeTurnId = 'turn-b'
    } finally {
      pendingValidation.release()
    }
    await expect(binding).rejects.toThrow('unavailable')
    await authority.close()
    expect(state.disposed).toHaveLength(state.serial)
  })

  it('rejects a row whose text differs from the original queue action', async () => {
    const authority = fixture().create()
    const { admission } = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    await expect(authority.bind(scope, admission, threadId, queueId, payloadDigest, 'd'.repeat(64)))
      .rejects.toThrow('unavailable')
    await expect(authority.bind(scope, admission, threadId, queueId, payloadDigest, textDigest))
      .rejects.toThrow('unavailable')
    await authority.close()
  })

  it('rejects a row whose metadata differs from the original user action', async () => {
    const authority = fixture().create()
    const { admission } = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    await expect(authority.bind(scope, admission, threadId, queueId, 'd'.repeat(64), textDigest))
      .rejects.toThrow('unavailable')
    await authority.close()
  })

  it('permits queue admission during a turn and claims once only after an idle readback', async () => {
    const { state, create } = fixture()
    state.thread.idle = false
    const authority = create()
    const { ticket } = await issue(authority)
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    state.thread.idle = true
    const reserved = await authority.reserve(reservation(ticket))
    expect(reserved).toEqual({
      selection: { threadId, providerId: 'provider-a', model: 'model-a' },
      abandonToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
    })
    expect(JSON.stringify(reserved)).not.toContain('private-credential')
    expect(await authority.authorize('request-1')).toBe(true)
    expect(await authority.authorize('request-1')).toBe(false)
    await authority.complete('request-1')
    await authority.reserve(reservation(ticket, 'request-2'))
    expect(await authority.authorize('request-2')).toBe(false)
    expect(state.disposed).toHaveLength(state.serial)
    await authority.close()
  })

  it('replays after reopening without the original renderer, but never exposes ticket or credentials on disk', async () => {
    const { create } = fixture()
    const first = create()
    const { ticket } = await issue(first)
    await first.close()
    scope.valid = false
    const next = create()
    await expect(next.reserve(reservation(ticket))).resolves.toHaveProperty('selection')
    const authorityFile = path.join(directory, 'authority', (await readdir(path.join(directory, 'authority')))[0]!)
    const stored = await readFile(authorityFile, 'utf8')
    expect(stored).not.toContain(ticket)
    expect(stored).not.toContain('private-credential')
    expect(stored).not.toContain('private-endpoint')
    expect(stored).not.toContain(threadId)
    expect(stored).not.toContain(queueId)
    expect(await next.authorize('request-1')).toBe(true)
    await next.complete('request-1')
    await next.close()
    const afterRestart = create()
    await afterRestart.reserve(reservation(ticket, 'request-after-restart'))
    expect(await afterRestart.authorize('request-after-restart')).toBe(false)
    await afterRestart.close()
  })

  it('still validates a previously issued version 2 queue record', async () => {
    const { create } = fixture()
    const first = create()
    const { ticket } = await issue(first)
    await first.close()
    const file = path.join(directory, 'authority', (await readdir(path.join(directory, 'authority')))[0]!)
    const stored = JSON.parse(await readFile(file, 'utf8'))
    delete stored.kind
    delete stored.turnHash
    delete stored.contextDigest
    stored.version = 2
    stored.mac = createHmac('sha256', Buffer.from(ticket, 'base64url')).update(JSON.stringify([
      'cordisx-queue-authority-record-v1',
      stored.version,
      stored.ticketHash,
      stored.rowHash,
      stored.payloadDigest,
      stored.providerId,
      stored.model,
      stored.ownerId,
      stored.ownerGeneration,
      stored.serviceFingerprint,
      stored.expiresAt,
    ])).digest('hex')
    await writeFile(file, JSON.stringify(stored))
    const next = create()
    await expect(next.reserve(reservation(ticket))).resolves.toHaveProperty('selection')
    expect(await next.authorize('request-1')).toBe(true)
    await next.complete('request-1')
    await next.close()
  })

  it('consumes an admission once and rejects changed scope, pending selection or selection revision', async () => {
    const { state, create } = fixture()
    const authority = create()
    await expect(authority.prepare(scope, { kind: 'send' as 'queue', threadId, textDigest, payloadDigest })).rejects
      .toThrow('unavailable')
    const first = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    state.selected.revision = '2'
    await expect(authority.bind(scope, first.admission, threadId, queueId, payloadDigest, textDigest)).rejects.toThrow(
      'unavailable',
    )
    state.selected.revision = '1'
    await expect(authority.bind(scope, first.admission, threadId, queueId, payloadDigest, textDigest)).rejects.toThrow(
      'unavailable',
    )
    const second = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    scope.id = 'renderer-generation-2'
    await expect(authority.bind(scope, second.admission, threadId, queueId, payloadDigest, textDigest)).rejects.toThrow(
      'unavailable',
    )
    state.selected.pending = true
    await expect(authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })).rejects.toThrow(
      'unavailable',
    )
    await authority.close()
  })

  it('allows only one concurrent bind of the same in-memory admission', async () => {
    const { create } = fixture()
    const authority = create()
    const { admission } = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    const results = await Promise.allSettled([
      authority.bind(scope, admission, threadId, queueId, payloadDigest, textDigest),
      authority.bind(scope, admission, threadId, queueId, payloadDigest, textDigest),
    ])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(await readdir(path.join(directory, 'authority'))).toHaveLength(1)
    await authority.close()
  })

  it('allows only one of two authority instances to authorize the same durable row', async () => {
    const { create } = fixture()
    const first = create()
    const second = create()
    const { ticket } = await issue(first)
    await Promise.all([
      first.reserve(reservation(ticket, 'request-first')),
      second.reserve(reservation(ticket, 'request-second')),
    ])
    const results = await Promise.all([first.authorize('request-first'), second.authorize('request-second')])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(results.filter(result => !result)).toHaveLength(1)
    await Promise.all([first.complete('request-first'), second.complete('request-second')])
    await Promise.all([first.close(), second.close()])
  })

  it('rejects a changed owner, removed catalog model, missing thread and mismatched row or payload', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    state.owner.generation = 'owner-generation-2'
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    state.owner.generation = 'owner-generation-1'
    state.catalog = false
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    state.catalog = true
    state.thread.exists = false
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    state.thread.exists = true
    state.thread.model = 'different-model'
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    state.thread.model = 'model-a'
    await expect(authority.reserve({ ...reservation(ticket), queueId: 'other' })).rejects.toThrow('unavailable')
    await expect(authority.reserve({ ...reservation(ticket), payloadDigest: 'b'.repeat(64) })).rejects.toThrow(
      'unavailable',
    )
    await authority.close()
  })

  it('requires the same attested service generation at bind and replay, including after reopening', async () => {
    const { state, create } = fixture()
    const first = create()
    const { admission } = await first.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    state.serviceFingerprint = 'd'.repeat(64)
    await expect(first.bind(scope, admission, threadId, queueId, payloadDigest, textDigest)).rejects.toThrow(
      'unavailable',
    )
    state.serviceFingerprint = ''
    await expect(first.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })).rejects.toThrow(
      'unavailable',
    )
    state.serviceFingerprint = 'c'.repeat(64)
    const { ticket } = await issue(first)
    await first.close()
    const reopened = create()
    state.serviceFingerprint = 'd'.repeat(64)
    await expect(reopened.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    state.serviceFingerprint = 'c'.repeat(64)
    await reopened.reserve(reservation(ticket, 'retry'))
    expect(await reopened.authorize('retry')).toBe(true)
    await reopened.complete('retry')
    await reopened.close()
  })

  it('detects tampered durable provider data before obtaining a new private lease', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    const before = state.serial
    const file = path.join(directory, 'authority', (await readdir(path.join(directory, 'authority')))[0]!)
    const record = JSON.parse(await readFile(file, 'utf8'))
    record.providerId = 'attacker-provider'
    await writeFile(file, JSON.stringify(record))
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    expect(state.serial).toBe(before)
    await authority.close()
  })

  it('does not consume a claim on a pre-dispatch failure and permits an explicit retry', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    await authority.reserve(reservation(ticket))
    state.replay = false
    await expect(authority.authorize('request-1')).rejects.toThrow('unavailable')
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(0)
    state.replay = true
    await authority.reserve(reservation(ticket, 'manual-retry'))
    expect(await authority.authorize('manual-retry')).toBe(true)
    await authority.complete('manual-retry')
    await authority.close()
  })

  it('releases only the authorized reservation that the intermediary proves was never forwarded', async () => {
    const { create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    const first = await authority.reserve(reservation(ticket))
    expect(await authority.abandonUnsent('request-1', first.abandonToken)).toBe(false)
    expect(await authority.authorize('request-1')).toBe(true)
    expect(await authority.abandonUnsent('request-1', 'x'.repeat(43))).toBe(false)
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(1)
    expect(await authority.abandonUnsent('request-1', first.abandonToken)).toBe(true)
    expect(await authority.abandonUnsent('request-1', first.abandonToken)).toBe(false)
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(0)
    const second = await authority.reserve(reservation(ticket, 'retry'))
    expect(await authority.authorize('retry')).toBe(true)
    expect(await authority.abandonUnsent('retry', first.abandonToken)).toBe(false)
    await authority.complete('retry')
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(1)
    await authority.close()
    expect(second.abandonToken).not.toBe(first.abandonToken)
  })

  it('retains the claim when the unsent reservation lease cannot be disposed', async () => {
    const { dependencies, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    const reserved = await authority.reserve(reservation(ticket))
    expect(await authority.authorize('request-1')).toBe(true)
    const originalDispose = dependencies.disposeLease
    vi.spyOn(dependencies, 'disposeLease').mockRejectedValueOnce(new Error('cleanup failed'))
    await expect(authority.abandonUnsent('request-1', reserved.abandonToken)).rejects.toThrow('cleanup failed')
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(1)
    vi.mocked(dependencies.disposeLease).mockImplementation(originalDispose)
    await authority.complete('request-1')
    await authority.reserve(reservation(ticket, 'retry'))
    expect(await authority.authorize('retry')).toBe(false)
    await authority.close()
  })

  it('rejects owner generation changes after reserve before creating a claim', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    await authority.reserve(reservation(ticket))
    state.owner.generation = 'owner-generation-2'
    await expect(authority.authorize('request-1')).rejects.toThrow('unavailable')
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(0)
    await expect(authority.reserve(reservation(ticket, 'retry'))).rejects.toThrow('unavailable')
    await authority.close()
  })

  it('rejects an invalidated lease before claim and permits a fresh explicit retry', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    await authority.reserve(reservation(ticket))
    state.validLease = false
    await expect(authority.authorize('request-1')).rejects.toThrow('unavailable')
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(0)
    state.validLease = true
    await authority.reserve(reservation(ticket, 'retry'))
    expect(await authority.authorize('retry')).toBe(true)
    await authority.complete('retry')
    await authority.close()
  })

  it('keeps a claim spent if authority changes while the durable claim is being written', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    state.beforeReplay = async () => {
      if ((await readdir(path.join(directory, 'claims'))).length) state.owner.generation = 'owner-generation-2'
    }
    await authority.reserve(reservation(ticket))
    await expect(authority.authorize('request-1')).rejects.toThrow('unavailable')
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(1)
    state.beforeReplay = undefined
    const replacement = await issue(authority)
    await authority.reserve(reservation(replacement.ticket, 'manual-retry'))
    expect(await authority.authorize('manual-retry')).toBe(false)
    await authority.close()
  })

  it('rejects duplicate concurrent request IDs and a second authorization while one is in flight', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    const pendingReserve = gate()
    state.beforeReplay = pendingReserve.wait
    const first = authority.reserve(reservation(ticket))
    await pendingReserve.started
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    state.beforeReplay = undefined
    pendingReserve.release()
    await first
    const pendingAuthorize = gate()
    state.beforeReplay = pendingAuthorize.wait
    const authorizing = authority.authorize('request-1')
    await pendingAuthorize.started
    expect(await authority.authorize('request-1')).toBe(false)
    state.beforeReplay = undefined
    pendingAuthorize.release()
    expect(await authorizing).toBe(true)
    await authority.complete('request-1')
    await authority.close()
  })

  it('releases a lease if the reservation closes while validation is still in flight', async () => {
    const { state, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    await authority.reserve(reservation(ticket))
    const pending = gate()
    state.beforeRead = pending.wait
    const authorizing = authority.authorize('request-1')
    await pending.started
    await authority.complete('request-1')
    state.beforeRead = undefined
    pending.release()
    await expect(authorizing).rejects.toThrow('unavailable')
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(0)
    await authority.reserve(reservation(ticket, 'retry'))
    expect(await authority.authorize('retry')).toBe(true)
    await authority.complete('retry')
    await authority.close()
  })

  it('keeps a failed disposal fenced and permits an explicit cleanup retry', async () => {
    const { state, dependencies, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    await authority.reserve(reservation(ticket))
    let attempts = 0
    const dispose = vi.spyOn(dependencies, 'disposeLease').mockImplementation(async lease => {
      if (++attempts === 1) throw new Error('temporary cleanup failure')
      state.disposed.push(lease.id)
    })
    await expect(authority.complete('request-1')).rejects.toThrow('temporary cleanup failure')
    expect(await authority.authorize('request-1')).toBe(false)
    await expect(authority.reserve(reservation(ticket))).rejects.toThrow('unavailable')
    await authority.complete('request-1')
    expect(dispose).toHaveBeenCalledTimes(2)
    await authority.reserve(reservation(ticket, 'retry'))
    expect(await authority.authorize('retry')).toBe(true)
    await authority.complete('retry')
    await authority.close()
  })

  it('shares an in-flight cleanup and retries failed cleanup after close', async () => {
    const { dependencies, create } = fixture()
    const authority = create()
    const { ticket } = await issue(authority)
    await authority.reserve(reservation(ticket))
    const pending = gate()
    const dispose = vi.spyOn(dependencies, 'disposeLease').mockImplementation(async () => {
      await pending.wait()
      throw new Error('cleanup failed')
    })
    const first = authority.complete('request-1')
    await pending.started
    const second = authority.complete('request-1')
    expect(await authority.authorize('request-1')).toBe(false)
    pending.release()
    await expect(first).rejects.toThrow('cleanup failed')
    await expect(second).rejects.toThrow('cleanup failed')
    expect(dispose).toHaveBeenCalledOnce()
    dispose.mockImplementationOnce(async () => {
      throw new Error('cleanup failed again')
    })
    await expect(authority.close()).rejects.toThrow('cleanup failed')
    dispose.mockImplementationOnce(async () => undefined)
    await authority.close()
    expect(dispose).toHaveBeenCalledTimes(3)
  })

  it('disposes a lease returned after preparation timeout and permits an explicit retry', async () => {
    const { state, create } = fixture()
    const authority = create({ operationTimeoutMs: 30 })
    const { ticket } = await issue(authority)
    const pending = gate()
    state.beforePrepare = pending.wait
    const reserved = authority.reserve(reservation(ticket))
    await pending.started
    await expect(reserved).rejects.toThrow('unavailable')
    const lateLeaseId = state.serial
    state.beforePrepare = undefined
    pending.release()
    await vi.waitFor(() => expect(state.disposed).toContain(lateLeaseId))
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(0)
    await authority.reserve(reservation(ticket, 'retry'))
    expect(await authority.authorize('retry')).toBe(true)
    await authority.complete('retry')
    await authority.close()
  })

  it('retains a late lease when cleanup fails so close can retry it', async () => {
    const { state, dependencies, create } = fixture()
    const authority = create({ operationTimeoutMs: 30 })
    const { ticket } = await issue(authority)
    let attempts = 0
    const dispose = vi.spyOn(dependencies, 'disposeLease').mockImplementation(async lease => {
      if (++attempts === 1) throw new Error('late cleanup failure')
      state.disposed.push(lease.id)
    })
    const pending = gate()
    state.beforePrepare = pending.wait
    const reserved = authority.reserve(reservation(ticket))
    await pending.started
    await expect(reserved).rejects.toThrow('unavailable')
    const lateLeaseId = state.serial
    state.beforePrepare = undefined
    pending.release()
    await vi.waitFor(() => expect(state.cleanupReports).toBe(1))
    await authority.close()
    expect(dispose).toHaveBeenCalledTimes(2)
    expect(state.disposed).toContain(lateLeaseId)
  })

  it('retains a transient lease when prepare cleanup fails so close can retry it', async () => {
    const { state, dependencies, create } = fixture()
    const authority = create()
    let attempts = 0
    vi.spyOn(dependencies, 'disposeLease').mockImplementation(async lease => {
      if (++attempts === 1) throw new Error('transient cleanup failure')
      state.disposed.push(lease.id)
    })
    await expect(authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })).rejects.toThrow(
      'transient cleanup failure',
    )
    await authority.close()
    expect(state.disposed).toEqual([1])
  })

  it('expires admissions, tickets and reservations without creating a claim', async () => {
    const base = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(base)
    const { state, create } = fixture()
    const authority = create({ admissionLifetimeMs: 10, ticketLifetimeMs: 100, reservationLifetimeMs: 20 })
    const admission = await authority.prepare(scope, { kind: 'queue', threadId, textDigest, payloadDigest })
    now.mockReturnValue(base + 10)
    await expect(authority.bind(scope, admission.admission, threadId, queueId, payloadDigest, textDigest)).rejects
      .toThrow(
        'unavailable',
      )
    const { ticket } = await issue(authority)
    await authority.reserve(reservation(ticket))
    now.mockReturnValue(base + 31)
    await expect(authority.authorize('request-1')).rejects.toThrow('unavailable')
    expect(state.disposed).toHaveLength(state.serial)
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(0)
    now.mockReturnValue(base + 110)
    await expect(authority.reserve(reservation(ticket, 'expired'))).rejects.toThrow('unavailable')
    await authority.close()
  })
})
