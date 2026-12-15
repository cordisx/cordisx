import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  BUILTIN_ROLE_DEFINITIONS,
  type RbacRoleDefinition,
  ROLE_ID_PATTERN,
  sanitizePermissionScopeList,
} from '../rbac-policy.js'

interface PersistedRoleRecord {
  readonly id: string
  readonly label: string
  readonly labelEn?: string
  readonly description?: string
  readonly descriptionEn?: string
  readonly allow: readonly string[]
  readonly deny: readonly string[]
  readonly updatedAt?: string
}

interface RoleStoreDocument {
  readonly version: 1
  readonly roles: readonly PersistedRoleRecord[]
}

const MAX_ROLES = 128
const BUILTIN_IDS = new Set(BUILTIN_ROLE_DEFINITIONS.map(role => role.id))

function parsePersistedRole(raw: unknown): PersistedRoleRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || !ROLE_ID_PATTERN.test(obj.id) || obj.id === 'admin') return undefined
  const label = typeof obj.label === 'string' && obj.label.trim().length > 0 ? obj.label.trim().slice(0, 64) : obj.id
  const labelEn = typeof obj.labelEn === 'string' && obj.labelEn.trim().length > 0
    ? obj.labelEn.trim().slice(0, 64)
    : undefined
  const description = typeof obj.description === 'string' && obj.description.trim().length > 0
    ? obj.description.trim().slice(0, 240)
    : undefined
  const descriptionEn = typeof obj.descriptionEn === 'string' && obj.descriptionEn.trim().length > 0
    ? obj.descriptionEn.trim().slice(0, 240)
    : undefined
  const updatedAt = typeof obj.updatedAt === 'string' ? obj.updatedAt : undefined
  return {
    id: obj.id,
    label,
    ...(labelEn ? { labelEn } : {}),
    ...(description ? { description } : {}),
    ...(descriptionEn ? { descriptionEn } : {}),
    allow: sanitizePermissionScopeList(obj.allow),
    deny: sanitizePermissionScopeList(obj.deny),
    ...(updatedAt ? { updatedAt } : {}),
  }
}

function mergeRoles(persisted: readonly PersistedRoleRecord[]): readonly RbacRoleDefinition[] {
  const customById = new Map(persisted.map(role => [role.id, role]))
  const result: RbacRoleDefinition[] = []

  for (const builtin of BUILTIN_ROLE_DEFINITIONS) {
    if (builtin.immutable) {
      result.push(builtin)
      continue
    }
    const override = customById.get(builtin.id)
    if (override) {
      result.push(Object.freeze({
        ...builtin,
        label: override.label || builtin.label,
        ...(override.labelEn ? { labelEn: override.labelEn } : builtin.labelEn ? { labelEn: builtin.labelEn } : {}),
        ...(override.description
          ? { description: override.description }
          : builtin.description
          ? { description: builtin.description }
          : {}),
        ...(override.descriptionEn
          ? { descriptionEn: override.descriptionEn }
          : builtin.descriptionEn
          ? { descriptionEn: builtin.descriptionEn }
          : {}),
        allow: override.allow,
        deny: override.deny,
        ...(override.updatedAt ? { updatedAt: override.updatedAt } : {}),
      }))
      customById.delete(builtin.id)
    } else {
      result.push(builtin)
    }
  }

  for (const custom of [...customById.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    result.push(Object.freeze({
      id: custom.id,
      label: custom.label,
      ...(custom.labelEn ? { labelEn: custom.labelEn } : {}),
      ...(custom.description ? { description: custom.description } : {}),
      ...(custom.descriptionEn ? { descriptionEn: custom.descriptionEn } : {}),
      builtin: false,
      allow: custom.allow,
      deny: custom.deny,
      ...(custom.updatedAt ? { updatedAt: custom.updatedAt } : {}),
    }))
  }

  return Object.freeze(result)
}

/**
 * Atomic `0600` JSON store for extensible RBAC role templates (`<CORDISX_HOME>/roles.json`).
 * Built-in `admin` is always immutable (`*`); `member`, `viewer`, and custom roles are customizable.
 */
export class ManagerRbacStore {
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(homeDir: string) {
    this.filePath = path.join(homeDir, 'roles.json')
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async readPersisted(): Promise<PersistedRoleRecord[]> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
      const doc = parsed as Partial<RoleStoreDocument>
      if (doc.version !== 1 || !Array.isArray(doc.roles)) return []
      return doc.roles.map(parsePersistedRole).filter((role): role is PersistedRoleRecord => role !== undefined)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw error
    }
  }

  private readPersistedSync(): PersistedRoleRecord[] {
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
      const doc = parsed as Partial<RoleStoreDocument>
      if (doc.version !== 1 || !Array.isArray(doc.roles)) return []
      return doc.roles.map(parsePersistedRole).filter((role): role is PersistedRoleRecord => role !== undefined)
    } catch {
      return []
    }
  }

  private async writePersisted(roles: readonly PersistedRoleRecord[]): Promise<void> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    const payload: RoleStoreDocument = { version: 1, roles }
    try {
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      await chmod(tmpPath, 0o600)
      await rename(tmpPath, this.filePath)
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined)
      throw error
    }
  }

  async listRoles(): Promise<readonly RbacRoleDefinition[]> {
    return mergeRoles(await this.readPersisted())
  }

  listRolesSync(): readonly RbacRoleDefinition[] {
    return mergeRoles(this.readPersistedSync())
  }

  async getRole(roleId: string): Promise<RbacRoleDefinition | undefined> {
    if (!ROLE_ID_PATTERN.test(roleId)) return undefined
    const roles = await this.listRoles()
    return roles.find(role => role.id === roleId)
  }

  getRoleSync(roleId: string): RbacRoleDefinition | undefined {
    if (!ROLE_ID_PATTERN.test(roleId)) return undefined
    return this.listRolesSync().find(role => role.id === roleId)
  }

  async upsertRole(input: {
    readonly id: string
    readonly label: string
    readonly labelEn?: string
    readonly description?: string
    readonly descriptionEn?: string
    readonly allow: readonly string[]
    readonly deny?: readonly string[]
  }): Promise<
    | { readonly ok: true; readonly role: RbacRoleDefinition }
    | { readonly ok: false; readonly error: 'invalid-request' | 'immutable-role' | 'limit-reached' }
  > {
    const id = input.id.trim().toLowerCase()
    if (!ROLE_ID_PATTERN.test(id)) return { ok: false, error: 'invalid-request' }
    if (id === 'admin') return { ok: false, error: 'immutable-role' }
    const label = input.label.trim().slice(0, 64)
    if (!label) return { ok: false, error: 'invalid-request' }
    const allow = sanitizePermissionScopeList(input.allow)
    const deny = sanitizePermissionScopeList(input.deny ?? [])
    return await this.serialized(async () => {
      const persisted = await this.readPersisted()
      const index = persisted.findIndex(role => role.id === id)
      if (index < 0 && persisted.length >= MAX_ROLES) {
        return { ok: false, error: 'limit-reached' }
      }
      const nextEntry: PersistedRoleRecord = {
        id,
        label,
        ...(input.labelEn?.trim() ? { labelEn: input.labelEn.trim().slice(0, 64) } : {}),
        ...(input.description?.trim() ? { description: input.description.trim().slice(0, 240) } : {}),
        ...(input.descriptionEn?.trim() ? { descriptionEn: input.descriptionEn.trim().slice(0, 240) } : {}),
        allow,
        deny,
        updatedAt: new Date().toISOString(),
      }
      const next = [...persisted]
      if (index >= 0) next[index] = nextEntry
      else next.push(nextEntry)
      await this.writePersisted(next)
      const merged = mergeRoles(next).find(role => role.id === id)!
      return { ok: true, role: merged }
    })
  }

  async deleteRole(roleId: string): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly error: 'invalid-request' | 'builtin-role' | 'not-found' }
  > {
    const id = roleId.trim().toLowerCase()
    if (!ROLE_ID_PATTERN.test(id)) return { ok: false, error: 'invalid-request' }
    if (BUILTIN_IDS.has(id)) return { ok: false, error: 'builtin-role' }
    return await this.serialized(async () => {
      const persisted = await this.readPersisted()
      const next = persisted.filter(role => role.id !== id)
      if (next.length === persisted.length) return { ok: false, error: 'not-found' }
      await this.writePersisted(next)
      return { ok: true }
    })
  }
}
