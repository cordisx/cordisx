import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import type { ChannelContentBlock, ChannelEventRef, ChannelThreadRef, ChannelUserInput } from '@cordisx/channel-runtime'
import type { ChannelOutboundMedia } from '@cordisx/channel-runtime'
import { validateOutboundMedia } from '@cordisx/channel-runtime'
import { appendEnvelopeContextOrPlain } from './message-envelope.js'

const scope = (event: ChannelEventRef) =>
  JSON.stringify([
    event.adapterId,
    event.accountId,
    event.tenantId,
    event.conversationId,
    event.threadId,
    event.eventId,
    event.messageId,
    event.actor?.userId,
  ])
const entries = new Map<
  string,
  { scope: string; file: string; mediaType: string; expires: number; size: number; name?: string }
>()
const tickets = new Map<string, { expires: number; images: string[]; text: string; handles: string[] }>()
const referencedAttachments = new WeakMap<
  ChannelUserInput,
  readonly Extract<ChannelContentBlock, { type: 'attachment' }>[]
>()
let root: Promise<string> | undefined
const lifetime = 60 * 60 * 1000
const PROGRESS_THROTTLE_MS = 500
const PROGRESS_THROTTLE_BYTES = 1024 * 1024
const resourceHandle = (event: ChannelEventRef, resourceKey: string) =>
  `attachment:${createHash('sha256').update(scope(event)).update(resourceKey).digest('hex')}`

export type ChannelInboundResourceStatus = {
  readonly state: 'ready'
  readonly attachment: Extract<ChannelContentBlock, { type: 'attachment' }>
  readonly expiresAt: number
} | {
  readonly state: 'preparing'
  readonly bytesReceived: number
  readonly startedAt: number
} | { readonly state: 'expired' | 'not-prepared' | 'unavailable' }

export class ChannelInboundResources {
  private readonly outbound = new Map<string, { attachment: string; target: string }>()
  private disposed = false
  private readonly active = new Set<Readable>()
  private readonly handles = new Set<string>()
  private readonly preparing = new Map<string, Set<{ scope: string; bytesReceived: number; startedAt: number }>>()
  private readonly expiredHandles = new Map<string, { scope: string; expiredAt: number }>()
  private readonly directory = (async () => {
    root ??= mkdtemp(path.join(os.tmpdir(), 'cordisx-channel-resources-'))
    const directory = path.join(await root, randomUUID())
    await mkdir(directory, { mode: 0o700 })
    return directory
  })()
  private readonly timer = setInterval(() => {
    void this.expire()
  }, 60_000)
  constructor() {
    this.timer.unref()
  }
  async grantOutbound(
    handle: string,
    source: ChannelEventRef,
    target: ChannelThreadRef,
  ): Promise<ChannelOutboundMedia> {
    const entry = entries.get(handle)
    if (
      this.disposed || !entry || !this.handles.has(handle) || entry.scope !== scope(source)
      || entry.expires <= Date.now()
      || threadScope(source) !== threadScope(target)
    ) throw new Error('RESOURCE_SOURCE_DENIED')
    const format = entry.mediaType === 'image/png' ? 'png' : entry.mediaType === 'image/jpeg'
      ? 'jpeg'
      : entry.mediaType === 'audio/ogg'
      ? 'opus'
      : entry.mediaType === 'application/pdf'
      ? 'pdf'
      : entry.mediaType === 'video/mp4'
      ? 'mp4'
      : entry.mediaType === 'application/octet-stream'
      ? 'binary'
      : undefined
    if (!format) throw new Error('RESOURCE_OUTBOUND_FORMAT_UNSUPPORTED')
    const token = `media:${randomUUID()}`
    const metadata = {
      type: format === 'opus'
        ? 'audio'
        : format === 'mp4'
        ? 'video'
        : format === 'pdf' || format === 'binary'
        ? 'file'
        : 'image',
      handle: token,
      format,
      size: entry.size,
      sha256: '0'.repeat(64),
      ...(format === 'pdf' || format === 'mp4' || format === 'binary'
        ? { filename: entry.name ?? (format === 'binary' ? 'attachment.bin' : `attachment.${format}`) }
        : {}),
    }
    // Validate outbound limits before allocating an inbound file in memory.
    validateOutboundMedia(metadata)
    const bytes = await boundedResourceBytes(entry.file, entry.size)
    const media = validateOutboundMedia({ ...metadata, sha256: createHash('sha256').update(bytes).digest('hex') })
    this.outbound.set(token, { attachment: handle, target: threadScope(target) })
    return media
  }
  async resolve(handle: string, target: ChannelThreadRef, maximumBytes: number): Promise<Uint8Array> {
    const grant = this.outbound.get(handle)
    const entry = grant && entries.get(grant.attachment)
    if (
      this.disposed || !grant || grant.target !== threadScope(target) || !entry
      || entry.expires <= Date.now() || !Number.isSafeInteger(maximumBytes) || maximumBytes <= 0
      || entry.size > maximumBytes
    ) throw new Error('RESOURCE_SOURCE_DENIED')
    return boundedResourceBytes(entry.file, maximumBytes)
  }
  ownsOutbound(handle: string): boolean {
    return this.outbound.has(handle)
  }
  status(event: ChannelEventRef, resourceKey: string): ChannelInboundResourceStatus {
    if (this.disposed) return { state: 'unavailable' }
    const handle = resourceHandle(event, resourceKey), entry = entries.get(handle)
    if (entry && this.handles.has(handle) && entry.scope === scope(event)) {
      if (entry.expires <= Date.now()) return { state: 'expired' }
      return {
        state: 'ready',
        expiresAt: entry.expires,
        attachment: {
          type: 'attachment',
          handle,
          mediaType: entry.mediaType,
          size: entry.size,
          ...(entry.name ? { name: entry.name } : {}),
        },
      }
    }
    const inFlight = this.preparing.get(handle)
    if (inFlight) {
      const expectedScope = scope(event)
      let latest: { bytesReceived: number; startedAt: number } | undefined
      for (const candidate of inFlight) {
        if (candidate.scope === expectedScope && (!latest || candidate.bytesReceived >= latest.bytesReceived)) {
          latest = candidate
        }
      }
      if (latest) {
        return { state: 'preparing', bytesReceived: latest.bytesReceived, startedAt: latest.startedAt }
      }
    }
    const expired = this.expiredHandles.get(handle)
    return {
      state: expired && expired.scope === scope(event) && expired.expiredAt + lifetime > Date.now()
        ? 'expired'
        : 'not-prepared',
    }
  }
  async readRange(event: ChannelEventRef, resourceKey: string, offset: number, length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1 || length > 65536) {
      throw new Error('RESOURCE_RANGE_INVALID')
    }
    const status = this.status(event, resourceKey)
    if (status.state !== 'ready' || offset >= status.attachment.size) throw new Error('RESOURCE_NOT_READY')
    const entry = entries.get(status.attachment.handle)!
    const file = await open(entry.file, 'r')
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size !== entry.size) throw new Error('RESOURCE_CHANGED')
      const bytes = Buffer.alloc(Math.min(length, entry.size - offset))
      let received = 0
      while (received < bytes.length) {
        const result = await file.read(bytes, received, bytes.length - received, offset + received)
        if (!result.bytesRead) throw new Error('RESOURCE_CHANGED')
        received += result.bytesRead
      }
      if (this.status(event, resourceKey).state !== 'ready') throw new Error('RESOURCE_NOT_READY')
      return bytes
    } finally {
      await file.close()
    }
  }
  async inspect(event: ChannelEventRef, resourceKey: string): Promise<ChannelInboundResourceStatus> {
    const current = this.status(event, resourceKey)
    if (current.state !== 'ready') return current
    const entry = entries.get(current.attachment.handle)!
    const info = await stat(entry.file).catch(() => undefined)
    if (!info?.isFile() || info.size !== entry.size) {
      if (entries.get(current.attachment.handle) === entry && this.handles.has(current.attachment.handle)) {
        entries.delete(current.attachment.handle)
        this.handles.delete(current.attachment.handle)
        await rm(entry.file, { force: true })
      }
      return { state: 'unavailable' }
    }
    return this.status(event, resourceKey)
  }
  async ingest(
    event: ChannelEventRef,
    stream: Readable,
    kind: string,
    name?: string,
    resourceKey = '',
    onProgress?: () => void,
  ): Promise<ChannelContentBlock> {
    if (this.disposed || this.active.size >= 4 || this.handles.size >= 128) {
      stream.destroy()
      throw new Error('RESOURCE_CAPACITY_UNAVAILABLE')
    }
    this.active.add(stream)
    // A stalled transfer still times out, but a progressing transfer has no
    // fixed total download deadline or ordinary-file size limit.
    const timeout = setTimeout(() => stream.destroy(new Error('RESOURCE_TIMEOUT')), 60_000)
    timeout.unref()
    const maximum = kind === 'image' ? 10_000_000 : Infinity
    const handle = resourceHandle(event, resourceKey)
    const existing = entries.get(handle)
    if (existing && existing.expires > Date.now()) {
      clearTimeout(timeout)
      this.active.delete(stream)
      stream.destroy()
      return {
        type: 'attachment',
        handle,
        mediaType: existing.mediaType,
        size: existing.size,
        ...(existing.name ? { name: existing.name } : {}),
      }
    }
    const inFlight = { scope: scope(event), bytesReceived: 0, startedAt: Date.now() }
    let inFlightSet = this.preparing.get(handle)
    if (!inFlightSet) {
      inFlightSet = new Set()
      this.preparing.set(handle, inFlightSet)
    }
    inFlightSet.add(inFlight)
    let file: string | undefined
    let output: Awaited<ReturnType<typeof open>> | undefined
    let size = 0
    let header = Buffer.alloc(0)
    let progressReported = false
    let lastProgressAt = 0
    let lastProgressBytes = 0
    try {
      file = path.join(await this.directory, randomUUID())
      output = await open(file, 'wx', 0o600)
      for await (const chunk of stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        if (size > maximum || this.disposed) {
          throw new Error('RESOURCE_TOO_LARGE')
        }
        inFlight.bytesReceived = size
        timeout.refresh()
        if (onProgress) {
          const now = Date.now()
          if (
            !progressReported
            || now - lastProgressAt >= PROGRESS_THROTTLE_MS
            || size - lastProgressBytes >= PROGRESS_THROTTLE_BYTES
          ) {
            onProgress()
            progressReported = true
            lastProgressAt = now
            lastProgressBytes = size
          }
        }
        if (header.length < 64) header = Buffer.concat([header, bytes.subarray(0, 64 - header.length)])
        await output.writeFile(bytes)
      }
      if (!size) throw new Error('RESOURCE_EMPTY')
      onProgress?.()
      const mediaType = header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? 'image/png'
        : header.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
        ? 'image/jpeg'
        : header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP'
        ? 'image/webp'
        : header.toString('ascii', 0, 4) === 'OggS'
        ? 'audio/ogg'
        : header.toString('ascii', 4, 8) === 'ftyp'
        ? 'video/mp4'
        : header.toString('ascii', 0, 5) === '%PDF-'
        ? 'application/pdf'
        : 'application/octet-stream'
      if (kind === 'image' && !mediaType.startsWith('image/')) throw new Error('RESOURCE_IMAGE_FORMAT_UNSUPPORTED')
      const filename = name
        ? path.basename(name.replace(/\\/gu, '/')).replace(/[\x00-\x1f\x7f]/gu, '').trim().slice(0, 255)
        : undefined
      const safeName = filename && filename !== '.' && filename !== '..' && !filename.endsWith('.')
        ? filename
        : undefined
      entries.set(handle, {
        scope: scope(event),
        file,
        mediaType,
        expires: Date.now() + lifetime,
        size,
        ...(safeName ? { name: safeName } : {}),
      })
      this.handles.add(handle)
      this.expiredHandles.delete(handle)
      return {
        type: 'attachment',
        handle,
        mediaType,
        size,
        ...(safeName ? { name: safeName } : {}),
      }
    } catch (error) {
      stream.destroy()
      if (output && file) await rm(file, { force: true })
      throw error
    } finally {
      clearTimeout(timeout)
      this.active.delete(stream)
      inFlightSet.delete(inFlight)
      if (!inFlightSet.size) this.preparing.delete(handle)
      await output?.close()
    }
  }
  private async expire() {
    for (const handle of this.handles) {
      const entry = entries.get(handle)
      if (entry && entry.expires <= Date.now()) {
        this.expiredHandles.set(handle, { scope: entry.scope, expiredAt: entry.expires })
        while (this.expiredHandles.size > 128) {
          const oldest = this.expiredHandles.keys().next().value
          if (oldest !== undefined) this.expiredHandles.delete(oldest)
        }
        entries.delete(handle)
        this.handles.delete(handle)
        await rm(entry.file, { force: true })
      }
    }
    for (const [handle, entry] of this.expiredHandles) {
      if (entry.expiredAt + lifetime <= Date.now()) this.expiredHandles.delete(handle)
    }
  }
  async dispose() {
    this.disposed = true
    for (const stream of this.active) stream.destroy()
    clearInterval(this.timer)
    for (const handle of this.handles) entries.delete(handle)
    this.handles.clear()
    this.preparing.clear()
    this.expiredHandles.clear()
    this.outbound.clear()
    await rm(await this.directory, { recursive: true, force: true })
  }
}

const threadScope = (event: ChannelThreadRef) =>
  JSON.stringify([
    event.adapterId,
    event.accountId,
    event.tenantId,
    event.conversationId,
    event.threadId,
    event.kind,
    event.semantics,
  ])

async function boundedResourceBytes(file: string, maximum: number): Promise<Buffer> {
  const input = await open(file, 'r')
  try {
    const info = await input.stat()
    if (!info.isFile() || info.size <= 0 || info.size > maximum) throw new Error('RESOURCE_TOO_LARGE')
    const bytes = Buffer.alloc(info.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = await input.read(bytes, offset, bytes.length - offset, offset)
      if (!read.bytesRead) throw new Error('RESOURCE_CHANGED')
      offset += read.bytesRead
    }
    return bytes
  } finally {
    await input.close()
  }
}

export async function channelAttachmentTicket(message: ChannelUserInput): Promise<string | undefined> {
  const attachments = [
    ...message.content.filter(block => block.type === 'attachment'),
    ...referencedAttachments.get(message) ?? [],
  ]
  if (!attachments.length) return undefined
  const images: string[] = [], descriptions: string[] = [], handles: string[] = []
  for (const block of attachments) {
    const entry = entries.get(block.handle)
    if (!entry || entry.scope !== scope(message.source.event) || entry.expires <= Date.now()) {
      descriptions.push('[Attachment unavailable: expired, revoked, or source mismatch]')
      continue
    }
    if (!(await stat(entry.file).catch(() => undefined))?.isFile()) {
      descriptions.push('[Attachment unavailable: local resource missing]')
      continue
    }
    if (entry.mediaType.startsWith('image/')) images.push(entry.file)
    else {descriptions.push(
        JSON.stringify({
          attachment: block.name ?? 'attachment',
          mediaType: entry.mediaType,
          localFile: entry.file,
          handling:
            'Read only if your tools and sandbox support this file. No automatic transcription or video understanding is provided.',
        }),
      )}
    handles.push(block.handle)
  }
  for (const [ticket, entry] of tickets) if (entry.expires <= Date.now()) tickets.delete(ticket)
  if (tickets.size >= 128) throw new Error('ATTACHMENT_TICKETS_BUSY')
  const ticket = randomUUID()
  tickets.set(ticket, { images, text: descriptions.join('\n'), handles, expires: Date.now() + 60_000 })
  return ticket
}

/** Keep referenced resources private to the exact inbound input and its source scope. */
export function channelRegisterReferencedAttachments(
  message: ChannelUserInput,
  blocks: readonly Extract<ChannelContentBlock, { type: 'attachment' }>[],
): void {
  referencedAttachments.set(message, blocks)
}

export function consumeChannelAttachmentTicket(value: unknown): { images: string[]; text: string } {
  if (value === undefined) return { images: [], text: '' }
  if (typeof value !== 'string') throw new Error('ATTACHMENT_TICKET_INVALID')
  const entry = tickets.get(value)
  tickets.delete(value)
  if (!entry || entry.expires <= Date.now()) throw new Error('ATTACHMENT_TICKET_INVALID')
  if (entry.handles.some(handle => !entries.has(handle) || entries.get(handle)!.expires <= Date.now())) {
    throw new Error('ATTACHMENT_TICKET_REVOKED')
  }
  return { images: entry.images, text: entry.text }
}

/** Read only previously authorized inbound images, with a shared ACP frame budget. */
export async function channelAcpImages(files: readonly string[]) {
  if (files.length > 5) throw new Error('CHANNEL_IMAGE_LIMIT')
  let remaining = 8 * 1024 * 1024
  const result: { type: 'image'; data: string; mimeType: string }[] = []
  for (const file of files) {
    const entry = [...entries.values()].find(item => item.file === file)
    if (
      !entry || entry.expires <= Date.now() || !['image/png', 'image/jpeg'].includes(entry.mediaType)
      || entry.size > remaining
    ) throw new Error('CHANNEL_IMAGE_UNAVAILABLE')
    const bytes = await boundedResourceBytes(file, remaining)
    if (bytes.length !== entry.size) throw new Error('CHANNEL_IMAGE_UNAVAILABLE')
    remaining -= bytes.length
    result.push({ type: 'image', data: bytes.toString('base64'), mimeType: entry.mediaType })
  }
  return result
}

export function channelNativeResourceInput(prompt: string, ticket?: unknown) {
  const attachments = consumeChannelAttachmentTicket(ticket)
  return [
    { type: 'text', text: appendEnvelopeContextOrPlain(prompt, attachments.text), text_elements: [] },
    ...attachments.images.map(file => ({ type: 'localImage', path: file })),
  ]
}
