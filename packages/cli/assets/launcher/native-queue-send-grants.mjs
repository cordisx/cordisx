import { constants } from 'node:fs'
import { lstat, mkdir, open, unlink } from 'node:fs/promises'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import path from 'node:path'

// This ledger does not authorize a Send by itself. Its caller must first verify
// the user, provider, service owner, queue row, and canonical payload digest.
// A successful claim must be made immediately before dispatch; an unsuccessful
// claim or any thrown storage error must never dispatch the queued message.
const MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1_000
const HASH = /^[a-f0-9]{64}$/u
const TICKET = /^[A-Za-z0-9_-]{43}$/u
const CREATE_PRIVATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function equalHash(left, right) {
  return typeof left === 'string' && HASH.test(left) && typeof right === 'string' && HASH.test(right)
    && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

function identity(input) {
  if (input === null || typeof input !== 'object') throw new TypeError('Invalid queue grant binding')
  const fields = ['threadId', 'queueId', 'providerId', 'model', 'serviceGeneration']
  for (const name of fields) {
    const value = input[name]
    if (typeof value !== 'string' || value.length === 0 || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new TypeError('Invalid queue grant binding')
    }
  }
  if (typeof input.payloadDigest !== 'string' || !HASH.test(input.payloadDigest)) {
    throw new TypeError('Invalid queue payload digest')
  }
  return {
    rowHash: digest(JSON.stringify(['cordisx-queue-row-v1', input.threadId, input.queueId])),
    bindingHash: digest(JSON.stringify([
      'cordisx-queue-binding-v1',
      input.threadId,
      input.queueId,
      input.providerId,
      input.model,
      input.serviceGeneration,
      input.payloadDigest,
    ])),
  }
}

async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function privateDirectory(directory) {
  let created = false
  try {
    await mkdir(directory, { mode: 0o700 })
    created = true
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
  // Do not silently repair permissions on a pre-existing directory.
  if (created) {
    const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      await handle.chmod(0o700)
    } finally {
      await handle.close()
    }
  }
  const stat = await lstat(directory)
  if (
    !stat.isDirectory() || (stat.mode & 0o7777) !== 0o700
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  ) {
    throw new Error('Queue grant storage is not private')
  }
}

async function writeExclusive(filename, value) {
  const handle = await open(filename, CREATE_PRIVATE, 0o600)
  try {
    await handle.chmod(0o600)
    await handle.writeFile(JSON.stringify(value), 'utf8')
    await handle.sync()
  } finally {
    // Never remove a partial file: it may represent an uncertain write.
    await handle.close()
  }
}

async function readTicket(filename) {
  let handle
  try {
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await handle.stat()
    if (
      !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 2_048
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    ) return undefined
    const buffer = Buffer.alloc(2_049)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > 2_048) return undefined
    const value = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'))
    if (
      value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'bindingHash,expiresAt,issuedAt,rowHash,ticketHash,version'
      || value.version !== 1 || !HASH.test(value.ticketHash) || !HASH.test(value.rowHash)
      || !HASH.test(value.bindingHash) || !Number.isSafeInteger(value.issuedAt)
      || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.issuedAt
      || value.expiresAt - value.issuedAt > MAX_LIFETIME_MS
    ) return undefined
    return value
  } catch (error) {
    if (error instanceof SyntaxError || error?.code === 'ENOENT' || error?.code === 'ELOOP') return undefined
    throw error
  } finally {
    await handle?.close()
  }
}

/**
 * One durable dispatch attempt per native queue row, across Host processes.
 * The directory must be a private, trusted directory on a local filesystem that
 * supports exclusive creation and directory fsync. It must not be cleared while
 * queued messages or unreconciled outcomes can still exist.
 */
export class NativeQueueSendGrants {
  constructor(directory) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
      throw new TypeError('Queue grant storage requires an absolute path')
    }
    if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
      throw new Error('Queue grant storage requires no-follow file opens')
    }
    this.directory = path.resolve(directory)
  }

  async #prepare() {
    await privateDirectory(this.directory)
    await syncDirectory(path.dirname(this.directory))
    const tickets = path.join(this.directory, 'tickets')
    const claims = path.join(this.directory, 'claims')
    await privateDirectory(tickets)
    await privateDirectory(claims)
    await syncDirectory(this.directory)
    return { tickets, claims }
  }

  async issue(input) {
    const { rowHash, bindingHash } = identity(input)
    const issuedAt = Date.now()
    const { expiresAt } = input
    if (
      !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt
      || expiresAt - issuedAt > MAX_LIFETIME_MS
    ) throw new TypeError('Invalid queue grant expiration')
    const { tickets } = await this.#prepare()
    const ticket = randomBytes(32).toString('base64url')
    const ticketHash = digest(ticket)
    await writeExclusive(path.join(tickets, ticketHash), {
      version: 1,
      ticketHash,
      rowHash,
      bindingHash,
      issuedAt,
      expiresAt,
    })
    await syncDirectory(tickets)
    return ticket
  }

  async claim(input) {
    const ticket = input?.ticket
    const expiresAt = input?.expiresAt
    if (typeof ticket !== 'string' || !TICKET.test(ticket) || !Number.isSafeInteger(expiresAt)) return false
    const claimId = input?.claimId
    if (claimId !== undefined && (typeof claimId !== 'string' || !TICKET.test(claimId))) return false
    let binding
    try {
      binding = identity(input)
    } catch {
      return false
    }
    const { tickets, claims } = await this.#prepare()
    const ticketHash = digest(ticket)
    const record = await readTicket(path.join(tickets, ticketHash))
    const now = Date.now()
    if (
      record === undefined || !equalHash(record.ticketHash, ticketHash)
      || !equalHash(record.rowHash, binding.rowHash) || !equalHash(record.bindingHash, binding.bindingHash)
      || expiresAt !== record.expiresAt || now < record.issuedAt || now >= record.expiresAt
    ) return false
    try {
      await writeExclusive(path.join(claims, binding.rowHash), {
        version: claimId === undefined ? 1 : 2,
        rowHash: binding.rowHash,
        bindingHash: binding.bindingHash,
        ticketHash,
        claimedAt: now,
        ...(claimId === undefined ? {} : { claimHash: digest(claimId) }),
      })
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      throw error
    }
    await syncDirectory(claims)
    // Even if expiry occurs during a slow durable write, the row stays spent.
    const finishedAt = Date.now()
    return finishedAt >= record.issuedAt && finishedAt < record.expiresAt
  }

  /** Release only the exact, still-current claim proved not to have been forwarded. */
  async releaseUnsent(input) {
    const ticket = input?.ticket
    const claimId = input?.claimId
    if (
      typeof ticket !== 'string' || !TICKET.test(ticket)
      || typeof claimId !== 'string' || !TICKET.test(claimId)
    ) return false
    let binding
    try {
      binding = identity(input)
    } catch {
      return false
    }
    const { claims } = await this.#prepare()
    const filename = path.join(claims, binding.rowHash)
    let handle
    try {
      handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW)
      const file = await handle.stat()
      if (
        !file.isFile() || file.nlink !== 1 || (file.mode & 0o7777) !== 0o600 || file.size > 2_048
        || (typeof process.getuid === 'function' && file.uid !== process.getuid())
      ) return false
      const data = Buffer.alloc(2_049)
      const { bytesRead } = await handle.read(data, 0, data.length, 0)
      if (bytesRead > 2_048) return false
      const record = JSON.parse(data.subarray(0, bytesRead).toString('utf8'))
      if (
        record === null || typeof record !== 'object' || Array.isArray(record)
        || Object.keys(record).sort().join(',') !== 'bindingHash,claimHash,claimedAt,rowHash,ticketHash,version'
        || record.version !== 2 || !equalHash(record.rowHash, binding.rowHash)
        || !equalHash(record.bindingHash, binding.bindingHash) || !equalHash(record.ticketHash, digest(ticket))
        || !equalHash(record.claimHash, digest(claimId)) || !Number.isSafeInteger(record.claimedAt)
      ) return false
      const current = await lstat(filename)
      if (!current.isFile() || current.dev !== file.dev || current.ino !== file.ino || current.nlink !== 1) return false
      await unlink(filename)
      await syncDirectory(claims)
      return true
    } catch (error) {
      if (error instanceof SyntaxError || error?.code === 'ENOENT' || error?.code === 'ELOOP') return false
      throw error
    } finally {
      await handle?.close()
    }
  }
}
