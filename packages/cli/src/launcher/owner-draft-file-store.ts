import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

import { acquireKernelOperationLock, KernelOperationBusyError } from './kernel-operation-lock.js'
import type { OwnerDocumentStoreScope } from './owner-document-store.js'

/** The owner is supplied by the authenticated Host, never by plugin input. */
export type DraftScope =
  | { readonly kind: 'new'; readonly draftId: string }
  | { readonly kind: 'session'; readonly session: { readonly providerId: string; readonly remoteSessionId: string } }

export interface DraftFile {
  readonly id: string
  readonly name: string
  readonly mediaType: 'text/plain' | 'image/png' | 'image/jpeg'
  readonly size: number
  readonly sha256: string
}

export type DraftFileResult<T> =
  | { readonly status: 'ok'; readonly value: T }
  | { readonly status: 'conflict'; readonly code: string }
  | { readonly status: 'unavailable'; readonly code: string }
  | { readonly status: 'unknown' }

type Entry = { scope: string; file: DraftFile; blob: string; deleting?: true }
type Manifest = { version: 1; entries: Entry[] }
const maxFileBytes = 131_072
const maxOwnerBytes = 33_554_432
const maxManifestBytes = 2_097_152
const safeId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const digestPattern = /^[a-f0-9]{64}$/u
const blobPattern = /^[a-f0-9-]{36}\.blob$/u
const digest = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex')

function ownerKey(owner: OwnerDocumentStoreScope): string {
  if (!owner.profileId || !owner.identity.source || !owner.identity.pluginId) throw Error('invalid-owner')
  return digest(JSON.stringify([owner.profileId, owner.identity.source, owner.identity.pluginId]))
}

function scopeKey(scope: DraftScope): string {
  if (scope.kind === 'new' && safeId.test(scope.draftId)) return digest(JSON.stringify(['new', scope.draftId]))
  if (scope.kind === 'session' && scope.session.providerId && scope.session.remoteSessionId) {
    return digest(JSON.stringify(['session', scope.session.providerId, scope.session.remoteSessionId]))
  }
  throw Error('invalid-scope')
}

function validFile(file: DraftFile): boolean {
  return !!file && typeof file === 'object' && typeof file.id === 'string' && typeof file.sha256 === 'string'
    && typeof file.name === 'string' && typeof file.mediaType === 'string'
    && safeId.test(file.id) && digestPattern.test(file.sha256)
    && [...file.name].length > 0 && [...file.name].length <= 128 && file.name.trim().length > 0
    && !/[\/\\\u0000-\u001f\u007f-\u009f]/u.test(file.name) && file.name !== '.' && file.name !== '..'
    && ['text/plain', 'image/png', 'image/jpeg'].includes(file.mediaType)
    && Number.isSafeInteger(file.size) && file.size > 0 && file.size <= maxFileBytes
}

function parseManifest(content: string): Manifest {
  const value: unknown = JSON.parse(content)
  if (!value || typeof value !== 'object') throw Error('invalid-manifest')
  const candidate = value as Partial<Manifest>
  if (candidate.version !== 1 || !Array.isArray(candidate.entries)) throw Error('invalid-manifest')
  const pairs = new Set<string>()
  for (const entry of candidate.entries) {
    if (
      !entry || typeof entry !== 'object' || !digestPattern.test(entry.scope)
      || !entry.file || !validFile(entry.file) || !blobPattern.test(entry.blob)
      || (entry.deleting !== undefined && entry.deleting !== true)
    ) throw Error('invalid-manifest')
    const pair = `${entry.scope}/${entry.file.id}`
    if (pairs.has(pair)) throw Error('invalid-manifest')
    pairs.add(pair)
  }
  return { version: 1, entries: candidate.entries }
}

/** Storage primitive only. A Host principal/lease must be checked before every call. */
export class OwnerDraftFileStore {
  constructor(private readonly home: string, private readonly isCurrent: (owner: OwnerDocumentStoreScope) => boolean) {}

  private async withOwner<T>(
    owner: OwnerDocumentStoreScope,
    run: (dir: string, manifest: Manifest) => Promise<DraftFileResult<T>>,
    effectful = false,
  ): Promise<DraftFileResult<T>> {
    let dir: string
    try {
      if (!this.isCurrent(owner)) return { status: 'unavailable', code: 'owner-unavailable' }
      dir = path.join(this.home, 'state', 'owner-draft-files', 'v1', ownerKey(owner))
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const info = await lstat(dir)
      if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) {
        throw Error('invalid-store-directory')
      }
    } catch {
      return { status: 'unavailable', code: 'storage-unavailable' }
    }
    let release: (() => Promise<void>) | undefined
    try {
      const deadline = Date.now() + 2_000
      while (!release) {
        if (!this.isCurrent(owner)) return { status: 'unavailable', code: 'owner-unavailable' }
        try {
          release = await acquireKernelOperationLock(path.join(dir, 'mutex'))
        } catch (error) {
          if (!(error instanceof KernelOperationBusyError) || Date.now() >= deadline) throw error
          await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
      if (!this.isCurrent(owner)) return { status: 'unavailable', code: 'owner-unavailable' }
      let manifest: Manifest
      try {
        const handle = await open(path.join(dir, 'manifest.json'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const info = await handle.stat()
          if (!info.isFile() || info.size > maxManifestBytes) throw Error('invalid-manifest')
          manifest = parseManifest(await handle.readFile('utf8'))
        } finally {
          await handle.close()
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        manifest = { version: 1, entries: [] }
      }
      const result = await run(dir, manifest)
      return this.isCurrent(owner)
        ? result
        : effectful
        ? { status: 'unknown' }
        : { status: 'unavailable', code: 'owner-unavailable' }
    } catch (error) {
      return {
        status: 'unavailable',
        code: error instanceof KernelOperationBusyError ? 'storage-busy' : 'storage-unavailable',
      }
    } finally {
      await release?.().catch(() => undefined)
    }
  }

  private async commit(dir: string, manifest: Manifest, current: () => boolean): Promise<void> {
    const contents = JSON.stringify(manifest)
    if (Buffer.byteLength(contents) > maxManifestBytes) throw Error('storage-full')
    const temporary = path.join(dir, `${randomUUID()}.manifest-tmp`)
    const handle = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    try {
      await handle.writeFile(contents)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (!current()) throw Error('owner-unavailable')
    await rename(temporary, path.join(dir, 'manifest.json'))
    const directory = await open(dir, constants.O_RDONLY)
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  }

  async list(owner: OwnerDocumentStoreScope, scope: DraftScope): Promise<DraftFileResult<readonly DraftFile[]>> {
    let key: string
    try {
      key = scopeKey(scope)
    } catch {
      return { status: 'conflict', code: 'invalid-scope' }
    }
    return this.withOwner(
      owner,
      async (_dir, manifest) => ({
        status: 'ok',
        value: manifest.entries.filter(e => e.scope === key && !e.deleting).map(e => e.file),
      }),
    )
  }

  async put(
    owner: OwnerDocumentStoreScope,
    scope: DraftScope,
    file: DraftFile,
    bytes: Uint8Array,
  ): Promise<DraftFileResult<DraftFile>> {
    let key: string
    try {
      key = scopeKey(scope)
    } catch {
      return { status: 'conflict', code: 'invalid-scope' }
    }
    if (!validFile(file) || !(bytes instanceof Uint8Array) || bytes.byteLength !== file.size) {
      return { status: 'conflict', code: 'invalid-file' }
    }
    const stableBytes = Uint8Array.from(bytes)
    if (digest(stableBytes) !== file.sha256) return { status: 'conflict', code: 'invalid-file' }
    const stableFile: DraftFile = {
      id: file.id,
      name: file.name,
      mediaType: file.mediaType,
      size: file.size,
      sha256: file.sha256,
    }
    return this.withOwner<DraftFile>(owner, async (dir, manifest) => {
      const old = manifest.entries.find(e => e.scope === key && e.file.id === stableFile.id)
      if (old?.deleting) return { status: 'conflict', code: 'deletion-pending' }
      if (old) {
        return JSON.stringify(old.file) === JSON.stringify(stableFile)
          ? { status: 'ok', value: old.file }
          : { status: 'conflict', code: 'file-id-conflict' }
      }
      if (manifest.entries.reduce((sum, entry) => sum + entry.file.size, 0) + stableFile.size > maxOwnerBytes) {
        return { status: 'unavailable', code: 'storage-full' }
      }
      const blob = `${randomUUID()}.blob`
      const next: Manifest = { version: 1, entries: [...manifest.entries, { scope: key, file: stableFile, blob }] }
      if (Buffer.byteLength(JSON.stringify(next)) > maxManifestBytes) {
        return { status: 'unavailable', code: 'storage-full' }
      }
      try {
        const handle = await open(
          path.join(dir, blob),
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
          0o600,
        )
        try {
          await handle.writeFile(stableBytes)
          await handle.sync()
        } finally {
          await handle.close()
        }
        if (!this.isCurrent(owner)) return { status: 'unavailable', code: 'owner-unavailable' }
        await this.commit(dir, next, () => this.isCurrent(owner))
      } catch {
        return { status: 'unknown' }
      }
      return { status: 'ok', value: stableFile }
    }, true)
  }

  async read(
    owner: OwnerDocumentStoreScope,
    scope: DraftScope,
    id: string,
  ): Promise<DraftFileResult<{ file: DraftFile; bytes: Uint8Array }>> {
    let key: string
    try {
      key = scopeKey(scope)
    } catch {
      return { status: 'conflict', code: 'invalid-scope' }
    }
    if (!safeId.test(id)) return { status: 'conflict', code: 'invalid-id' }
    return this.withOwner<{ file: DraftFile; bytes: Uint8Array }>(owner, async (dir, manifest) => {
      const entry = manifest.entries.find(e => e.scope === key && e.file.id === id)
      if (!entry || entry.deleting) return { status: 'conflict', code: 'not-found' }
      const handle = await open(path.join(dir, entry.blob), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      let bytes: Buffer
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size !== entry.file.size) return { status: 'unavailable', code: 'file-corrupt' }
        bytes = await handle.readFile()
      } finally {
        await handle.close()
      }
      if (bytes.length !== entry.file.size || digest(bytes) !== entry.file.sha256) {
        return { status: 'unavailable', code: 'file-corrupt' }
      }
      return { status: 'ok', value: { file: entry.file, bytes } }
    })
  }

  async move(
    owner: OwnerDocumentStoreScope,
    from: DraftScope,
    to: DraftScope,
    id: string,
    expectedSha256: string,
  ): Promise<DraftFileResult<DraftFile>> {
    let source: string, target: string
    try {
      source = scopeKey(from)
      target = scopeKey(to)
    } catch {
      return { status: 'conflict', code: 'invalid-scope' }
    }
    if (!safeId.test(id) || !digestPattern.test(expectedSha256)) return { status: 'conflict', code: 'invalid-file' }
    return this.withOwner<DraftFile>(owner, async (dir, manifest) => {
      const entry = manifest.entries.find(e => e.scope === source && e.file.id === id)
      const existing = manifest.entries.find(e => e.scope === target && e.file.id === id)
      // A matching destination is not proof that this invocation moved it.
      // Callers must reconcile an unknown result explicitly; never infer ownership from content.
      if (!entry) return { status: 'conflict', code: 'not-found' }
      if (entry.deleting) return { status: 'conflict', code: 'deletion-pending' }
      if (entry.file.sha256 !== expectedSha256 || (existing && existing !== entry)) {
        return { status: 'conflict', code: 'file-id-conflict' }
      }
      if (source === target) return { status: 'ok', value: entry.file }
      if (!this.isCurrent(owner)) return { status: 'unavailable', code: 'owner-unavailable' }
      try {
        await this.commit(dir, {
          version: 1,
          entries: manifest.entries.map(e => e === entry ? { ...e, scope: target } : e),
        }, () => this.isCurrent(owner))
      } catch {
        return { status: 'unknown' }
      }
      return { status: 'ok', value: entry.file }
    }, true)
  }

  async remove(
    owner: OwnerDocumentStoreScope,
    scope: DraftScope,
    id: string,
    expectedSha256: string,
  ): Promise<DraftFileResult<null>> {
    let key: string
    try {
      key = scopeKey(scope)
    } catch {
      return { status: 'conflict', code: 'invalid-scope' }
    }
    if (!safeId.test(id) || !digestPattern.test(expectedSha256)) return { status: 'conflict', code: 'invalid-file' }
    return this.withOwner<null>(owner, async (dir, manifest) => {
      const entry = manifest.entries.find(e => e.scope === key && e.file.id === id)
      if (!entry) return { status: 'ok', value: null }
      if (entry.file.sha256 !== expectedSha256) return { status: 'conflict', code: 'file-id-conflict' }
      try {
        if (!this.isCurrent(owner)) return { status: 'unavailable', code: 'owner-unavailable' }
        if (!entry.deleting) {
          await this.commit(dir, {
            version: 1,
            entries: manifest.entries.map(e => e === entry ? { ...e, deleting: true } : e),
          }, () => this.isCurrent(owner))
        }
        if (!this.isCurrent(owner)) return { status: 'unknown' }
        try {
          await unlink(path.join(dir, entry.blob))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        await this.commit(
          dir,
          { version: 1, entries: manifest.entries.filter(e => e !== entry) },
          () => this.isCurrent(owner),
        )
      } catch {
        return { status: 'unknown' }
      }
      return { status: 'ok', value: null }
    }, true)
  }
}
