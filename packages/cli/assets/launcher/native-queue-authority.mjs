import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import path from 'node:path'

import { NativeQueueSendGrants } from './native-queue-send-grants.mjs'
import { nativeQueueCanonicalContext } from './native-queue-normalize.mjs'

const HASH = /^[a-f0-9]{64}$/u
const TOKEN = /^[A-Za-z0-9_-]{43}$/u
const MAX_TICKET_LIFETIME = 7 * 24 * 60 * 60 * 1_000
const MAX_ADMISSION_LIFETIME = 2 * 60 * 1_000
const MAX_RESERVATION_LIFETIME = 2 * 60 * 1_000
const MAX_OPERATION_TIMEOUT = 2 * 60 * 1_000
const MAX_ADMISSIONS = 1_024

function unavailable() {
  return new Error('Queue authority unavailable')
}

function opaque(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value)
}

function sha(value) {
  return createHash('sha256').update(value).digest('hex')
}

const EMPTY_CONTEXT_DIGEST = sha(nativeQueueCanonicalContext(undefined))

function sameHash(left, right) {
  return typeof left === 'string' && HASH.test(left) && typeof right === 'string' && HASH.test(right)
    && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

function rowHash(threadId, queueId) {
  return sha(JSON.stringify(['cordisx-queue-authority-row-v1', threadId, queueId]))
}

function ownerGeneration(owner, serviceFingerprint) {
  return sha(JSON.stringify(['cordisx-queue-owner-v2', owner.id, owner.generation, serviceFingerprint]))
}

function sign(ticket, record) {
  return createHmac('sha256', Buffer.from(ticket, 'base64url')).update(JSON.stringify([
    'cordisx-queue-authority-record-v1',
    record.version,
    record.ticketHash,
    record.rowHash,
    record.payloadDigest,
    record.providerId,
    record.model,
    record.ownerId,
    record.ownerGeneration,
    record.serviceFingerprint,
    record.expiresAt,
    ...(record.version >= 3 ? [record.kind, record.turnHash] : []),
    ...(record.version >= 4 ? [record.contextDigest] : []),
    ...(record.version === 5 ? [record.imageShapeDigest, record.imageBytesDigest] : []),
  ])).digest('hex')
}

function requestKey(requestId) {
  if (opaque(requestId)) return `s:${requestId}`
  if (Number.isSafeInteger(requestId) && requestId >= 0) return `n:${requestId}`
  throw unavailable()
}

function selection(value, threadId) {
  if (
    value?.threadId !== threadId || value?.pending !== false || !opaque(value?.providerId)
    || !opaque(value?.model) || !opaque(value?.revision)
  ) throw unavailable()
  return Object.freeze({ threadId, providerId: value.providerId, model: value.model, revision: value.revision })
}

function owner(value) {
  if (!opaque(value?.id) || !opaque(value?.generation)) throw unavailable()
  return Object.freeze({ id: value.id, generation: value.generation })
}

function sameOwner(left, right) {
  return left.id === right.id && left.generation === right.generation
}

function sameSelection(left, right) {
  // A projection revision may advance while its selected target remains the
  // same. Actual provider/model, scope, owner and active turn are checked
  // independently before admitting a queued operation.
  return left.threadId === right.threadId && left.providerId === right.providerId && left.model === right.model
}

async function verifyDirectory(directory) {
  const stat = await lstat(directory)
  if (
    !stat.isDirectory() || (stat.mode & 0o7777) !== 0o700
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  ) throw unavailable()
}

async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function recordDirectory(directory, create) {
  await verifyDirectory(directory)
  const target = path.join(directory, 'authority')
  if (create) {
    let created = false
    try {
      await mkdir(target, { mode: 0o700 })
      created = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    if (created) {
      const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        await handle.chmod(0o700)
      } finally {
        await handle.close()
      }
    }
  }
  await verifyDirectory(target)
  await syncDirectory(directory)
  return target
}

async function writeRecord(directory, ticket, record) {
  const target = await recordDirectory(directory, true)
  const handle = await open(
    path.join(target, record.ticketHash),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await handle.chmod(0o600)
    await handle.writeFile(JSON.stringify({ ...record, mac: sign(ticket, record) }), 'utf8')
    await handle.sync()
  } finally {
    // Orphaned or partial records are never treated as usable tickets.
    await handle.close()
  }
  await syncDirectory(target)
}

async function readRecord(directory, ticket) {
  let handle
  try {
    const target = await recordDirectory(directory, false)
    const ticketHash = sha(ticket)
    handle = await open(path.join(target, ticketHash), constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await handle.stat()
    if (
      !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 4_096
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    ) throw unavailable()
    const buffer = Buffer.alloc(4_097)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > 4_096) throw unavailable()
    const record = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'))
    const legacy = record?.version === 2
    const keys = legacy
      ? 'expiresAt,mac,model,ownerGeneration,ownerId,payloadDigest,providerId,rowHash,serviceFingerprint,ticketHash,version'
      : record?.version === 3
      ? 'expiresAt,kind,mac,model,ownerGeneration,ownerId,payloadDigest,providerId,rowHash,serviceFingerprint,ticketHash,turnHash,version'
      : record?.version === 5
      ? 'contextDigest,expiresAt,imageBytesDigest,imageShapeDigest,kind,mac,model,ownerGeneration,ownerId,payloadDigest,providerId,rowHash,serviceFingerprint,ticketHash,turnHash,version'
      : 'contextDigest,expiresAt,kind,mac,model,ownerGeneration,ownerId,payloadDigest,providerId,rowHash,serviceFingerprint,ticketHash,turnHash,version'
    if (
      record === null || typeof record !== 'object' || Array.isArray(record)
      || Object.keys(record).sort().join(',') !== keys
      || ![2, 3, 4, 5].includes(record.version) || !sameHash(record.ticketHash, ticketHash)
      || !HASH.test(record.rowHash) || !HASH.test(record.payloadDigest) || !HASH.test(record.mac)
      || !HASH.test(record.serviceFingerprint)
      || !opaque(record.providerId) || !opaque(record.model) || !opaque(record.ownerId)
      || !opaque(record.ownerGeneration) || !Number.isSafeInteger(record.expiresAt)
      || (!legacy && !(record.kind === 'queue' && record.turnHash === null
        || record.kind === 'steer' && typeof record.turnHash === 'string' && HASH.test(record.turnHash)))
      || record.version >= 4 && !HASH.test(record.contextDigest)
      || record.version === 5 && (record.kind !== 'queue' || !sameHash(record.imageShapeDigest, record.imageShapeDigest)
          || !sameHash(record.imageBytesDigest, record.imageBytesDigest))
      || !sameHash(record.mac, sign(ticket, record))
    ) throw unavailable()
    if (legacy) return { ...record, kind: 'queue', turnHash: null, contextDigest: EMPTY_CONTEXT_DIGEST }
    if (record.version === 3) return { ...record, contextDigest: EMPTY_CONTEXT_DIGEST }
    return record
  } catch {
    throw unavailable()
  } finally {
    await handle?.close()
  }
}

/** Internal Host capability. It never dispatches a native request itself. */
export class NativeQueueAuthority {
  #deps
  #ledger
  #admissions = new Map()
  #reservations = new Map()
  #reserving = new Set()
  #transientDisposals = new Map()
  #closed = false

  constructor(
    {
      directory,
      dependencies,
      admissionLifetimeMs = 60_000,
      ticketLifetimeMs = MAX_TICKET_LIFETIME,
      reservationLifetimeMs = 60_000,
      operationTimeoutMs = 15_000,
    },
  ) {
    if (
      typeof directory !== 'string' || !path.isAbsolute(directory) || dependencies == null
      || !Number.isSafeInteger(admissionLifetimeMs) || admissionLifetimeMs <= 0
      || admissionLifetimeMs > MAX_ADMISSION_LIFETIME || !Number.isSafeInteger(ticketLifetimeMs)
      || ticketLifetimeMs <= 0 || ticketLifetimeMs > MAX_TICKET_LIFETIME
      || !Number.isSafeInteger(reservationLifetimeMs) || reservationLifetimeMs <= 0
      || reservationLifetimeMs > MAX_RESERVATION_LIFETIME || !Number.isSafeInteger(operationTimeoutMs)
      || operationTimeoutMs <= 0 || operationTimeoutMs > MAX_OPERATION_TIMEOUT
    ) throw unavailable()
    for (
      const name of [
        'scopeIdentity',
        'checkScope',
        'selectionSnapshot',
        'resolveRemote',
        'prepareLease',
        'validateLease',
        'disposeLease',
        'readThread',
        'canReplay',
      ]
    ) {
      if (typeof dependencies[name] !== 'function') throw unavailable()
    }
    this.directory = path.resolve(directory)
    this.#ledger = new NativeQueueSendGrants(this.directory)
    this.#deps = dependencies
    this.admissionLifetimeMs = admissionLifetimeMs
    this.ticketLifetimeMs = ticketLifetimeMs
    this.reservationLifetimeMs = reservationLifetimeMs
    this.operationTimeoutMs = operationTimeoutMs
  }

  #checkOpen() {
    if (this.#closed) throw unavailable()
  }

  async #bounded(operation) {
    let timer
    try {
      return await Promise.race([
        operation,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(unavailable()), this.operationTimeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  #call(operation) {
    return this.#bounded(Promise.resolve().then(operation))
  }

  #reportDisposeFailure() {
    if (this.#deps.onDisposeError) this.#deps.onDisposeError(new Error('Queue lease cleanup failed'))
    else process.emitWarning('Queue lease cleanup failed')
  }

  async #disposeTransient(lease) {
    const current = this.#transientDisposals.get(lease)
    if (current !== undefined) return current
    const pending = (async () => {
      await this.#deps.disposeLease(lease)
      if (this.#transientDisposals.get(lease) === pending) this.#transientDisposals.delete(lease)
    })()
    this.#transientDisposals.set(lease, pending)
    try {
      await pending
    } catch (error) {
      if (this.#transientDisposals.get(lease) === pending) this.#transientDisposals.set(lease, undefined)
      throw error
    }
  }

  async #prepareLease(picked, expectedOwner) {
    let abandoned = false
    const pending = Promise.resolve().then(() => this.#deps.prepareLease({ selection: picked, owner: expectedOwner }))
      .then(async lease => {
        if (!abandoned) return lease
        if (lease != null) {
          try {
            await this.#disposeTransient(lease)
          } catch {
            this.#reportDisposeFailure()
          }
        }
        return undefined
      })
    try {
      return await this.#bounded(pending)
    } catch (error) {
      abandoned = true
      throw error
    }
  }

  async #inspect(scope, threadId, kind = 'queue') {
    this.#checkOpen()
    if (!opaque(threadId) || await this.#call(() => this.#deps.checkScope(scope)) !== true) throw unavailable()
    const scopeId = this.#deps.scopeIdentity(scope)
    if (!opaque(scopeId)) throw unavailable()
    const picked = selection(await this.#call(() => this.#deps.selectionSnapshot(scope)), threadId)
    const [resolvedOwner, thread] = await Promise.all([
      this.#call(() =>
        this.#deps.resolveRemote({
          providerId: picked.providerId,
          model: picked.model,
        })
      ),
      this.#call(() => this.#deps.readThread(threadId)),
    ])
    const currentOwner = owner(resolvedOwner)
    if (
      thread?.threadId !== threadId || thread.exists !== true
      || thread.providerId !== picked.providerId || thread.model !== picked.model
      || await this.#call(() => this.#deps.checkScope(scope)) !== true
      || this.#deps.scopeIdentity(scope) !== scopeId
    ) throw unavailable()
    if (kind === 'steer' && (thread.idle !== false || !opaque(thread.activeTurnId))) {
      throw new Error('Queue steer requires an active turn')
    }
    this.#checkOpen()
    return {
      scopeId,
      picked,
      owner: currentOwner,
      kind,
      turnHash: kind === 'steer' ? sha(thread.activeTurnId) : null,
    }
  }

  async #checkIssued(scope, expected) {
    const current = await this.#inspect(scope, expected.picked.threadId, expected.kind)
    if (
      current.scopeId !== expected.scopeId || !sameSelection(current.picked, expected.picked)
      || !sameOwner(current.owner, expected.owner) || current.turnHash !== expected.turnHash
    ) throw unavailable()
  }

  async #checkReplay(threadId, picked, expectedOwner, expiresAt, serviceFingerprint, kind, turnHash) {
    this.#checkOpen()
    if (Date.now() >= expiresAt) throw unavailable()
    const [thread, replayAllowed] = await Promise.all([
      this.#call(() => this.#deps.readThread(threadId)),
      this.#call(() => this.#deps.canReplay({ threadId, selection: picked, owner: expectedOwner, serviceFingerprint })),
    ])
    if (
      thread?.exists !== true || thread.threadId !== threadId
      || thread.providerId !== picked.providerId || thread.model !== picked.model
      || (kind === 'queue'
        ? thread.idle !== true
        : thread.idle !== false || !opaque(thread.activeTurnId) || !sameHash(sha(thread.activeTurnId), turnHash))
      || replayAllowed !== true
      || Date.now() >= expiresAt
    ) throw unavailable()
    const finalOwner = owner(await this.#call(() => this.#deps.resolveRemote(picked)))
    if (!sameOwner(finalOwner, expectedOwner) || Date.now() >= expiresAt) throw unavailable()
    this.#checkOpen()
  }

  async #validateLease(lease, picked, expectedOwner, expectedServiceFingerprint) {
    if (
      lease == null || typeof lease.serviceFingerprint !== 'string' || !HASH.test(lease.serviceFingerprint)
      || expectedServiceFingerprint !== undefined && !sameHash(lease.serviceFingerprint, expectedServiceFingerprint)
      || await this.#call(() => this.#deps.validateLease(lease, { selection: picked, owner: expectedOwner })) !== true
    ) {
      throw unavailable()
    }
    return lease.serviceFingerprint
  }

  async prepare(scope, action) {
    if (
      !['queue', 'steer'].includes(action?.kind) || !opaque(action.threadId) || typeof action.textDigest !== 'string'
      || !HASH.test(action.textDigest) || typeof action.payloadDigest !== 'string' || !HASH.test(action.payloadDigest)
    ) throw unavailable()
    const expected = await this.#inspect(scope, action.threadId, action.kind)
    let lease, serviceFingerprint
    try {
      lease = await this.#prepareLease(expected.picked, expected.owner)
      serviceFingerprint = await this.#validateLease(lease, expected.picked, expected.owner)
    } finally {
      if (lease != null) await this.#disposeTransient(lease)
    }
    await this.#checkIssued(scope, expected)
    const now = Date.now()
    for (const [id, admission] of this.#admissions) if (now >= admission.expiresAt) this.#admissions.delete(id)
    if (this.#admissions.size >= MAX_ADMISSIONS) throw unavailable()
    const admission = randomBytes(32).toString('base64url')
    const expiresAt = now + this.admissionLifetimeMs
    this.#admissions.set(admission, {
      ...expected,
      serviceFingerprint,
      textDigest: action.textDigest,
      payloadDigest: action.payloadDigest,
      expiresAt,
    })
    return { admission, expiresAt }
  }

  async bind(
    scope,
    admission,
    threadId,
    queueId,
    payloadDigest,
    textDigest,
    contextDigest = EMPTY_CONTEXT_DIGEST,
    previous,
    diagnostic,
    compactImage,
  ) {
    if (typeof admission !== 'string' || !TOKEN.test(admission)) throw unavailable()
    const expected = this.#admissions.get(admission)
    this.#admissions.delete(admission)
    try {
      diagnostic?.('admission', expected !== undefined)
      if (expected !== undefined) {
        diagnostic?.('text', sameHash(expected.textDigest, textDigest))
        diagnostic?.('payload', sameHash(expected.payloadDigest, payloadDigest))
      }
    } catch { /* Observation never changes a send. */ }
    if (
      expected === undefined || Date.now() >= expected.expiresAt || threadId !== expected.picked.threadId
      || !opaque(queueId) || typeof payloadDigest !== 'string' || !HASH.test(payloadDigest)
      || !sameHash(expected.textDigest, textDigest) || !sameHash(expected.payloadDigest, payloadDigest)
      || typeof contextDigest !== 'string' || !HASH.test(contextDigest)
    ) throw unavailable()
    if (
      compactImage !== undefined && (expected.kind !== 'queue' || previous !== undefined
        || typeof compactImage?.shape !== 'string' || !HASH.test(compactImage.shape)
        || typeof compactImage.bytes !== 'string' || !HASH.test(compactImage.bytes))
    ) throw unavailable()
    if (previous !== undefined) {
      if (
        expected.kind !== 'steer' || typeof previous?.ticket !== 'string' || !TOKEN.test(previous.ticket)
        || typeof previous.contextDigest !== 'string' || !HASH.test(previous.contextDigest)
      ) throw unavailable()
      const original = await readRecord(this.directory, previous.ticket)
      if (
        original.kind !== 'queue' || !sameHash(original.rowHash, rowHash(threadId, queueId))
        || !sameHash(original.payloadDigest, payloadDigest) || !sameHash(original.contextDigest, previous.contextDigest)
        || original.providerId !== expected.picked.providerId || original.model !== expected.picked.model
        || original.ownerId !== expected.owner.id || original.ownerGeneration !== expected.owner.generation
        || !sameHash(original.serviceFingerprint, expected.serviceFingerprint) || Date.now() >= original.expiresAt
      ) {
        throw unavailable()
      }
    }
    let lease
    let issued
    try {
      await this.#checkIssued(scope, expected)
      lease = await this.#prepareLease(expected.picked, expected.owner)
      await this.#validateLease(lease, expected.picked, expected.owner, expected.serviceFingerprint)
      await this.#checkIssued(scope, expected)
      if (Date.now() >= expected.expiresAt) throw unavailable()
      const expiresAt = Date.now() + this.ticketLifetimeMs
      const ticket = await this.#ledger.issue({
        threadId,
        queueId,
        providerId: expected.picked.providerId,
        model: expected.picked.model,
        serviceGeneration: ownerGeneration(expected.owner, expected.serviceFingerprint),
        payloadDigest,
        expiresAt,
      })
      await writeRecord(this.directory, ticket, {
        version: compactImage ? 5 : 4,
        ...(compactImage ? { imageShapeDigest: compactImage.shape, imageBytesDigest: compactImage.bytes } : {}),
        kind: expected.kind,
        turnHash: expected.turnHash,
        ticketHash: sha(ticket),
        rowHash: rowHash(threadId, queueId),
        payloadDigest,
        contextDigest,
        providerId: expected.picked.providerId,
        model: expected.picked.model,
        ownerId: expected.owner.id,
        ownerGeneration: expected.owner.generation,
        serviceFingerprint: expected.serviceFingerprint,
        expiresAt,
      })
      await this.#validateLease(lease, expected.picked, expected.owner, expected.serviceFingerprint)
      if (Date.now() >= expected.expiresAt || Date.now() >= expiresAt) throw unavailable()
      issued = { ticket, expiresAt }
    } finally {
      if (lease != null) await this.#disposeTransient(lease)
    }
    await this.#checkIssued(scope, expected)
    if (Date.now() >= expected.expiresAt || Date.now() >= issued.expiresAt) throw unavailable()
    return issued
  }

  async reserve({
    ticket,
    threadId,
    queueId,
    payloadDigest,
    directPayloadDigest,
    newlinePayloadDigest,
    contextDigest = EMPTY_CONTEXT_DIGEST,
    compactContextDigests,
    requestId,
    kind = 'queue',
    expectedTurnId,
    hasImage = false,
    compactImageDigest,
  }) {
    this.#checkOpen()
    if (
      typeof ticket !== 'string' || !TOKEN.test(ticket) || !opaque(threadId) || !opaque(queueId)
      || typeof payloadDigest !== 'string' || !HASH.test(payloadDigest) || !['queue', 'steer'].includes(kind)
      || typeof contextDigest !== 'string' || !HASH.test(contextDigest)
      || compactContextDigests !== undefined && (
          kind !== 'queue' || !Array.isArray(compactContextDigests) || compactContextDigests.length === 0
          || compactContextDigests.length > 2
          || !compactContextDigests.every(digest => typeof digest === 'string' && HASH.test(digest))
        )
      || directPayloadDigest !== undefined
        && (kind !== 'steer' || typeof directPayloadDigest !== 'string' || !HASH.test(directPayloadDigest))
      || newlinePayloadDigest !== undefined && (typeof newlinePayloadDigest !== 'string'
          || !HASH.test(newlinePayloadDigest))
      || (kind === 'steer' ? !opaque(expectedTurnId) : expectedTurnId !== undefined)
      || typeof hasImage !== 'boolean'
      || compactImageDigest !== undefined
        && (kind !== 'queue' || !hasImage || typeof compactImageDigest !== 'string' || !HASH.test(compactImageDigest))
    ) throw unavailable()
    const key = requestKey(requestId)
    if (this.#reservations.has(key) || this.#reserving.has(key)) throw unavailable()
    this.#reserving.add(key)
    let lease
    try {
      const record = await readRecord(this.directory, ticket)
      const exactPayload = sameHash(record.payloadDigest, payloadDigest)
        || kind === 'steer' && directPayloadDigest !== undefined && sameHash(record.payloadDigest, directPayloadDigest)
      const stripFinalNewline = !exactPayload && sameHash(record.payloadDigest, newlinePayloadDigest)
      const exactContext = sameHash(record.contextDigest, contextDigest)
      const compactImage = record.version === 5 && hasImage && kind === 'queue' && compactImageDigest !== undefined
        && (sameHash(record.imageShapeDigest, compactImageDigest) || exactContext)
      const compactExecution = record.version !== 5 && !exactContext && kind === 'queue'
        && compactContextDigests !== undefined
        && compactContextDigests.some(digest => sameHash(record.contextDigest, digest))
      if (
        !sameHash(record.rowHash, rowHash(threadId, queueId)) || !exactPayload && !stripFinalNewline
        || (record.version === 5 ? !compactImage : !exactContext && !compactExecution)
        || record.kind !== kind || kind === 'steer' && !sameHash(record.turnHash, sha(expectedTurnId))
        || Date.now() >= record.expiresAt
      ) throw unavailable()
      const picked = Object.freeze({ threadId, providerId: record.providerId, model: record.model })
      const currentOwner = Object.freeze({ id: record.ownerId, generation: record.ownerGeneration })
      await this.#checkReplay(
        threadId,
        picked,
        currentOwner,
        record.expiresAt,
        record.serviceFingerprint,
        kind,
        record.turnHash,
      )
      lease = await this.#prepareLease(picked, currentOwner)
      await this.#validateLease(lease, picked, currentOwner, record.serviceFingerprint)
      await this.#checkReplay(
        threadId,
        picked,
        currentOwner,
        record.expiresAt,
        record.serviceFingerprint,
        kind,
        record.turnHash,
      )
      this.#checkOpen()
      const expiresAt = Math.min(record.expiresAt, Date.now() + this.reservationLifetimeMs)
      const entry = {
        key,
        ticket,
        threadId,
        queueId,
        payloadDigest: record.payloadDigest,
        picked,
        hasImage,
        ...(compactImage ? { imageBytesDigest: record.imageBytesDigest } : {}),
        owner: currentOwner,
        serviceFingerprint: record.serviceFingerprint,
        kind,
        turnHash: record.turnHash,
        ticketExpiresAt: record.expiresAt,
        expiresAt,
        claimId: randomBytes(32).toString('base64url'),
        lease,
        status: 'reserved',
        timer: undefined,
        disposing: undefined,
      }
      entry.timer = setTimeout(() => {
        void this.complete(requestId).catch(() => {
          this.#reportDisposeFailure()
        })
      }, Math.max(0, expiresAt - Date.now()))
      entry.timer.unref?.()
      this.#reservations.set(key, entry)
      lease = undefined
      return {
        selection: entry.picked,
        abandonToken: entry.claimId,
        ...(compactImage ? { compactImage: true } : {}),
        ...(compactExecution ? { compactExecution: true } : {}),
        ...(stripFinalNewline ? { stripFinalNewline } : {}),
      }
    } finally {
      this.#reserving.delete(key)
      if (lease != null) await this.#disposeTransient(lease)
    }
  }

  #current(entry) {
    if (
      this.#closed || this.#reservations.get(entry.key) !== entry || entry.status !== 'authorizing'
      || Date.now() >= entry.expiresAt
    ) {
      throw unavailable()
    }
  }

  async authorize(requestId, imageBytesDigest) {
    const key = requestKey(requestId)
    const entry = this.#reservations.get(key)
    if (
      entry === undefined || entry.status !== 'reserved'
      || entry.imageBytesDigest !== undefined && !sameHash(entry.imageBytesDigest, imageBytesDigest)
    ) return false
    entry.status = 'authorizing'
    try {
      this.#current(entry)
      await this.#validateLease(entry.lease, entry.picked, entry.owner, entry.serviceFingerprint)
      this.#current(entry)
      await this.#checkReplay(
        entry.threadId,
        entry.picked,
        entry.owner,
        entry.ticketExpiresAt,
        entry.serviceFingerprint,
        entry.kind,
        entry.turnHash,
      )
      this.#current(entry)
      const imageBeforeClaim = !entry.hasImage || await this.#deps.validateImage?.(entry.picked) === true
      this.#current(entry)
      if (!imageBeforeClaim) {
        await this.complete(requestId)
        return 'image-unavailable'
      }
      const claimed = await this.#ledger.claim({
        ticket: entry.ticket,
        threadId: entry.threadId,
        queueId: entry.queueId,
        payloadDigest: entry.payloadDigest,
        providerId: entry.picked.providerId,
        model: entry.picked.model,
        serviceGeneration: ownerGeneration(entry.owner, entry.serviceFingerprint),
        expiresAt: entry.ticketExpiresAt,
        claimId: entry.claimId,
      })
      if (!claimed) {
        await this.complete(requestId)
        return false
      }
      this.#current(entry)
      await this.#validateLease(entry.lease, entry.picked, entry.owner, entry.serviceFingerprint)
      this.#current(entry)
      await this.#checkReplay(
        entry.threadId,
        entry.picked,
        entry.owner,
        entry.ticketExpiresAt,
        entry.serviceFingerprint,
        entry.kind,
        entry.turnHash,
      )
      this.#current(entry)
      const imageAfterClaim = !entry.hasImage || await this.#deps.validateImage?.(entry.picked) === true
      this.#current(entry)
      if (!imageAfterClaim) {
        entry.status = 'authorized'
        if (!await this.abandonUnsent(requestId, entry.claimId)) throw unavailable()
        return 'image-unavailable'
      }
      if (entry.hasImage) {
        await this.#validateLease(entry.lease, entry.picked, entry.owner, entry.serviceFingerprint)
        this.#current(entry)
        await this.#checkReplay(
          entry.threadId,
          entry.picked,
          entry.owner,
          entry.ticketExpiresAt,
          entry.serviceFingerprint,
          entry.kind,
          entry.turnHash,
        )
        this.#current(entry)
      }
      entry.status = 'authorized'
      return true
    } catch (error) {
      await this.complete(requestId)
      throw error
    }
  }

  async complete(requestId) {
    const key = requestKey(requestId)
    const entry = this.#reservations.get(key)
    if (entry === undefined) return
    await this.#disposeEntry(entry)
  }

  /** Recheck the same authorized reservation without consuming its durable claim again. */
  async validateForWrite(requestId) {
    const entry = this.#reservations.get(requestKey(requestId))
    const current = () =>
      !this.#closed && this.#reservations.get(entry?.key) === entry
      && entry?.status === 'authorized' && Date.now() < entry.expiresAt && Date.now() < entry.ticketExpiresAt
    if (!entry || !current()) return false
    try {
      if (this.#deps.validateLeaseForWrite) {
        if (
          !sameHash(entry.lease?.serviceFingerprint, entry.serviceFingerprint)
          || await this.#call(() =>
              this.#deps.validateLeaseForWrite(entry.lease, {
                selection: entry.picked,
                owner: entry.owner,
              })
            ) !== true
        ) return false
      } else await this.#validateLease(entry.lease, entry.picked, entry.owner, entry.serviceFingerprint)
      if (!current()) return false
      if (this.#deps.currentLeaseForWrite) {
        return current() && this.#deps.currentLeaseForWrite(entry.lease, {
              selection: entry.picked,
              owner: entry.owner,
            }) === true
      }
      const latest = owner(
        this.#deps.currentRemote
          ? this.#deps.currentRemote(entry.picked)
          : await this.#call(() => this.#deps.resolveRemote(entry.picked)),
      )
      return current() && sameOwner(latest, entry.owner)
    } catch {
      return false
    }
  }

  /** The authenticated intermediary confirms that no native write was attempted. */
  async abandonUnsent(requestId, abandonToken) {
    const entry = this.#reservations.get(requestKey(requestId))
    if (
      entry === undefined || entry.status !== 'authorized'
      || typeof abandonToken !== 'string' || !TOKEN.test(abandonToken)
      || !timingSafeEqual(Buffer.from(abandonToken), Buffer.from(entry.claimId))
    ) return false
    entry.status = 'abandoning'
    await this.#disposeEntry(entry)
    return await this.#ledger.releaseUnsent({
      ticket: entry.ticket,
      claimId: entry.claimId,
      threadId: entry.threadId,
      queueId: entry.queueId,
      payloadDigest: entry.payloadDigest,
      providerId: entry.picked.providerId,
      model: entry.picked.model,
      serviceGeneration: ownerGeneration(entry.owner, entry.serviceFingerprint),
    })
  }

  async #disposeEntry(entry) {
    if (entry.disposing !== undefined) return entry.disposing
    entry.status = 'closing'
    clearTimeout(entry.timer)
    const disposing = (async () => {
      await this.#deps.disposeLease(entry.lease)
      if (this.#reservations.get(entry.key) === entry) this.#reservations.delete(entry.key)
    })()
    entry.disposing = disposing
    try {
      await disposing
    } finally {
      if (entry.disposing === disposing) entry.disposing = undefined
    }
  }

  async close() {
    this.#closed = true
    this.#admissions.clear()
    const entries = [...this.#reservations.values()]
    const transient = [...this.#transientDisposals.keys()]
    const results = await Promise.allSettled([
      ...entries.map(entry => this.#disposeEntry(entry)),
      ...transient.map(lease => this.#disposeTransient(lease)),
    ])
    if (results.some(result => result.status === 'rejected')) throw new Error('Queue lease cleanup failed')
  }
}
