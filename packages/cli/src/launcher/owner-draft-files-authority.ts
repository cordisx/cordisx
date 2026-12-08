import { type DraftFile, type DraftScope, OwnerDraftFileStore } from './owner-draft-file-store.js'
import { type OwnerDocumentPrincipal, verifyOwnerDocumentPrincipalToken } from './owner-document-rpc.js'
import type { OwnerDocumentStoreScope } from './owner-document-store.js'

type Json = Record<string, unknown>
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const sha = /^[a-f0-9]{64}$/u
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u
function obj(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}
function keys(value: Json, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}
function scope(value: unknown): DraftScope | undefined {
  const v = obj(value)
  if (!v) return undefined
  if (v.kind === 'new' && keys(v, ['kind', 'draftId']) && typeof v.draftId === 'string' && id.test(v.draftId)) {
    return { kind: 'new', draftId: v.draftId }
  }
  const session = obj(v.session)
  if (
    v.kind === 'session' && keys(v, ['kind', 'session']) && session
    && keys(session, ['providerId', 'remoteSessionId'])
    && typeof session.providerId === 'string' && session.providerId.length > 0 && session.providerId.length <= 128
    && typeof session.remoteSessionId === 'string' && session.remoteSessionId.length > 0
    && session.remoteSessionId.length <= 512
  ) {
    return { kind: 'session', session: { providerId: session.providerId, remoteSessionId: session.remoteSessionId } }
  }
  return undefined
}
function metadata(value: unknown): DraftFile | undefined {
  const f = obj(value)
  if (
    !f || !keys(f, ['id', 'name', 'mediaType', 'size', 'sha256'])
    || typeof f.id !== 'string' || !id.test(f.id) || typeof f.name !== 'string'
    || (f.mediaType !== 'text/plain' && f.mediaType !== 'image/png' && f.mediaType !== 'image/jpeg')
    || typeof f.size !== 'number' || !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > 131_072
    || typeof f.sha256 !== 'string' || !sha.test(f.sha256)
  ) return undefined
  return { id: f.id, name: f.name, mediaType: f.mediaType, size: f.size, sha256: f.sha256 }
}

/** Private Host authority; caller identity comes only from a verified Host-issued token and live lease. */
export class OwnerDraftFilesAuthority {
  constructor(
    private readonly input: {
      readonly homeDir: string
      readonly secret: string
      readonly profileId: string
      readonly generation: string
      readonly principalAllowed: (principal: OwnerDocumentPrincipal) => boolean
    },
  ) {}

  async run(token: unknown, command: unknown): Promise<unknown> {
    if (typeof token !== 'string' || token.length > 8192) return { status: 'unavailable', code: 'owner-unavailable' }
    const principal = verifyOwnerDocumentPrincipalToken(this.input.secret, token)
    const current = () => {
      try {
        return !!principal && principal.profileId === this.input.profileId
          && principal.generation === this.input.generation && this.input.principalAllowed(principal)
      } catch {
        return false
      }
    }
    if (!current() || !principal) return { status: 'unavailable', code: 'owner-unavailable' }
    return this.runForOwner({ profileId: principal.profileId, identity: principal.identity }, current, command)
  }

  /** Internal Web owner adapter; both scope and live lease come from the Host's renderer grant. */
  async runForOwner(owner: OwnerDocumentStoreScope, current: () => boolean, command: unknown): Promise<unknown> {
    if (owner.profileId !== this.input.profileId || !current()) {
      return { status: 'unavailable', code: 'owner-unavailable' }
    }
    const c = obj(command)
    if (
      !c || c.contract !== 'cordisx.platform-draft-files/v1' || c.schemaVersion !== 1
      || typeof c.operation !== 'string'
    ) return { status: 'conflict', code: 'invalid-command' }
    const store = new OwnerDraftFileStore(this.input.homeDir, current)
    const s = scope(c.scope)
    if (c.operation === 'list' && s && keys(c, ['contract', 'schemaVersion', 'operation', 'scope'])) {
      return store.list(owner, s)
    }
    if (c.operation === 'put' && s && keys(c, ['contract', 'schemaVersion', 'operation', 'scope', 'file', 'data'])) {
      const file = metadata(c.file)
      if (!file || typeof c.data !== 'string' || c.data.length > 174_764 || !base64.test(c.data)) {
        return { status: 'conflict', code: 'invalid-file' }
      }
      const bytes = Buffer.from(c.data, 'base64')
      if (bytes.toString('base64') !== c.data) return { status: 'conflict', code: 'invalid-file' }
      return store.put(owner, s, file, bytes)
    }
    if (
      c.operation === 'read' && s && keys(c, ['contract', 'schemaVersion', 'operation', 'scope', 'id'])
      && typeof c.id === 'string' && id.test(c.id)
    ) {
      const result = await store.read(owner, s, c.id)
      return result.status === 'ok'
        ? { status: 'ok', value: { file: result.value.file, data: Buffer.from(result.value.bytes).toString('base64') } }
        : result
    }
    if (
      c.operation === 'move'
      && keys(c, ['contract', 'schemaVersion', 'operation', 'from', 'to', 'id', 'expectedSha256'])
    ) {
      const from = scope(c.from), to = scope(c.to)
      if (
        from && to && typeof c.id === 'string' && id.test(c.id)
        && typeof c.expectedSha256 === 'string' && sha.test(c.expectedSha256)
      ) return store.move(owner, from, to, c.id, c.expectedSha256)
    }
    if (
      c.operation === 'remove' && s
      && keys(c, ['contract', 'schemaVersion', 'operation', 'scope', 'id', 'expectedSha256'])
      && typeof c.id === 'string' && id.test(c.id) && typeof c.expectedSha256 === 'string' && sha.test(c.expectedSha256)
    ) {
      return store.remove(owner, s, c.id, c.expectedSha256)
    }
    return { status: 'conflict', code: 'invalid-command' }
  }
}
