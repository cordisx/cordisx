/**
 * Minimal browser-safe RBAC runtime evaluator.
 * Kept separate from `rbac-policy.ts` catalog metadata so the standalone Web Manager
 * initial synchronous bundle never pulls in admin UI descriptions or sanitizers.
 */

export type BuiltinAccountRole = 'admin' | 'member' | 'viewer'
export type ExtensibleRoleId = BuiltinAccountRole | (string & {})

export function toBuiltinAccountRole(role: ExtensibleRoleId): BuiltinAccountRole {
  if (role === 'admin') return 'admin'
  if (role === 'viewer') return 'viewer'
  return 'member'
}

export interface AccountPermissionPolicy {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
}

export interface RbacRoleAllowDeny {
  readonly allow: readonly string[]
  readonly deny: readonly string[]
  readonly immutable?: boolean
}

export interface EffectivePermissionsSnapshot {
  readonly isAdmin: boolean
  readonly roleId: string
  readonly allow: readonly string[]
  readonly deny: readonly string[]
  readonly capabilities: readonly string[]
}

export const HOST_SYSTEM_CAPABILITY_SCOPES: readonly string[] = [
  'host.plugins.manage',
  'host.plugins.config',
  'host.plugins.permissions',
  'host.models.manage',
  'host.channels.manage',
  'host.usage.read',
  'host.shares.manage',
  'host.accounts.manage',
  'host.mesh.manage',
  'host.settings.platform',
  'host.tasks.write',
]

const BUILTIN_ROLE_ALLOWS: Readonly<Record<string, readonly string[]>> = {
  admin: ['*'],
  member: ['plugin:*:access', 'plugin:*:page:*', 'host.tasks.write', 'host.usage.read'],
  viewer: ['plugin:*:access', 'plugin:*:page:*'],
}

export function pluginAccessScope(pluginId: string): string {
  return `plugin:${pluginId}:access`
}

export function pluginPageScope(pluginId: string, pageId: string): string {
  return `plugin:${pluginId}:page:${pageId}`
}

export function pluginConfigReadScope(pluginId: string): string {
  return `plugin:${pluginId}:config:read`
}

export function pluginConfigWriteScope(pluginId: string): string {
  return `plugin:${pluginId}:config:write`
}

export function pluginPermissionsManageScope(pluginId: string): string {
  return `plugin:${pluginId}:permissions:manage`
}

export function pluginCustomScope(pluginId: string, scopeId: string): string {
  return `plugin:${pluginId}:custom:${scopeId}`
}

/**
 * Match a permission pattern against a concrete scope string.
 * Supports `*` (global wildcard), segment wildcards like `plugin:*:access`, `plugin:foo:*`, `host.*`.
 */
export function matchPermissionPattern(pattern: string, targetScope: string): boolean {
  if (pattern === '*') return true
  if (pattern === targetScope) return true
  if (!pattern.includes('*')) return false

  if (pattern.endsWith('.*') && !pattern.slice(0, -2).includes('*')) {
    return targetScope.startsWith(pattern.slice(0, -1))
  }
  if (pattern.endsWith(':*') && !pattern.slice(0, -2).includes('*')) {
    return targetScope.startsWith(pattern.slice(0, -1))
  }

  const patternParts = pattern.split(':')
  const targetParts = targetScope.split(':')
  if (patternParts.length > 1 || targetParts.length > 1) {
    for (let index = 0; index < patternParts.length; index++) {
      const part = patternParts[index]!
      if (part === '*' && index === patternParts.length - 1) return targetParts.length >= patternParts.length
      if (index >= targetParts.length) return false
      if (part !== '*' && part !== targetParts[index]) return false
    }
    return patternParts.length === targetParts.length
  }

  const dotPattern = pattern.split('.')
  const dotTarget = targetScope.split('.')
  if (dotPattern.length !== dotTarget.length) return false
  for (let index = 0; index < dotPattern.length; index++) {
    if (dotPattern[index] !== '*' && dotPattern[index] !== dotTarget[index]) return false
  }
  return true
}

function matchesAny(patterns: readonly string[], scope: string): boolean {
  return patterns.some(pattern => matchPermissionPattern(pattern, scope))
}

function impliedAllowScopesFor(targetScope: string): readonly string[] {
  const scopes = [targetScope]
  const pluginConfigReadMatch = /^plugin:([^:]+):config:read$/u.exec(targetScope)
  if (pluginConfigReadMatch) {
    const pluginId = pluginConfigReadMatch[1]!
    scopes.push(pluginConfigWriteScope(pluginId), 'host.plugins.config')
  }
  const pluginConfigWriteMatch = /^plugin:([^:]+):config:write$/u.exec(targetScope)
  if (pluginConfigWriteMatch) {
    scopes.push('host.plugins.config')
  }
  const pluginPermMatch = /^plugin:([^:]+):permissions:manage$/u.exec(targetScope)
  if (pluginPermMatch) {
    scopes.push('host.plugins.permissions')
  }
  return scopes
}

export interface EvaluatedPermissionPolicy {
  readonly isAdmin: boolean
  readonly roleId: string
  readonly allow: readonly string[]
  readonly deny: readonly string[]
  can(scope: string): boolean
  canAccessPlugin(pluginId: string): boolean
  canAccessPluginPage(pluginId: string, pageId: string): boolean
  canReadPluginConfig(pluginId: string): boolean
  canWritePluginConfig(pluginId: string): boolean
  canManagePluginPermissions(pluginId: string): boolean
  hasAnyPluginConfigAccess(): boolean
  hasAnyPluginPermissionAccess(): boolean
  isUnrestrictedPluginAccess(): boolean
  toSnapshot(): EffectivePermissionsSnapshot
}

/**
 * Evaluate effective permissions from role definition + optional per-account overrides.
 * Invariants:
 *  - `admin` role or `isAdmin: true` always resolves to immutable `*`.
 *  - `deny` ALWAYS overrides `allow` (deny-overrides-allow).
 */
export function evaluateEffectivePermissions(input: {
  readonly isAdmin?: boolean
  readonly roleId: string
  readonly role?: RbacRoleAllowDeny
  readonly accountPolicy?: AccountPermissionPolicy
}): EvaluatedPermissionPolicy {
  const isAdmin = input.isAdmin === true || input.roleId === 'admin'
  if (isAdmin) {
    const snapshot: EffectivePermissionsSnapshot = {
      isAdmin: true,
      roleId: 'admin',
      allow: ['*'],
      deny: [],
      capabilities: HOST_SYSTEM_CAPABILITY_SCOPES,
    }
    return {
      isAdmin: true,
      roleId: 'admin',
      allow: snapshot.allow,
      deny: snapshot.deny,
      can: () => true,
      canAccessPlugin: () => true,
      canAccessPluginPage: () => true,
      canReadPluginConfig: () => true,
      canWritePluginConfig: () => true,
      canManagePluginPermissions: () => true,
      hasAnyPluginConfigAccess: () => true,
      hasAnyPluginPermissionAccess: () => true,
      isUnrestrictedPluginAccess: () => true,
      toSnapshot: () => snapshot,
    }
  }

  const roleAllow = input.role?.allow ?? BUILTIN_ROLE_ALLOWS[input.roleId] ?? []
  const roleDeny = input.role?.deny ?? []
  const allow = [...new Set([...roleAllow, ...(input.accountPolicy?.allow ?? [])])]
  const deny = [...new Set([...roleDeny, ...(input.accountPolicy?.deny ?? [])])]

  const isDirectlyDenied = (scope: string): boolean => matchesAny(deny, scope)

  const can = (scope: string): boolean => {
    if (isDirectlyDenied(scope)) return false
    const candidates = impliedAllowScopesFor(scope)
    return candidates.some(candidate => !isDirectlyDenied(candidate) && matchesAny(allow, candidate))
  }

  const canAccessPlugin = (pluginId: string): boolean => {
    const access = pluginAccessScope(pluginId)
    if (isDirectlyDenied(access)) return false
    return matchesAny(allow, access)
  }

  const canAccessPluginPage = (pluginId: string, pageId: string): boolean => {
    if (!canAccessPlugin(pluginId)) return false
    const page = pluginPageScope(pluginId, pageId)
    if (isDirectlyDenied(page)) return false
    return matchesAny(allow, page)
  }

  const canReadPluginConfig = (pluginId: string): boolean => can(pluginConfigReadScope(pluginId))
  const canWritePluginConfig = (pluginId: string): boolean => can(pluginConfigWriteScope(pluginId))
  const canManagePluginPermissions = (pluginId: string): boolean => can(pluginPermissionsManageScope(pluginId))

  const hasAnyPluginConfigAccess = (): boolean => {
    if (can('host.plugins.config')) return true
    return allow.some(pattern => /^plugin:[^:]+:config:(?:read|write|\*)$/u.test(pattern) && !isDirectlyDenied(pattern))
  }

  const hasAnyPluginPermissionAccess = (): boolean => {
    if (can('host.plugins.permissions')) return true
    return allow.some(pattern =>
      /^plugin:[^:]+:permissions:(?:manage|\*)$/u.test(pattern) && !isDirectlyDenied(pattern)
    )
  }

  const isUnrestrictedPluginAccess = (): boolean => {
    if (!matchesAny(allow, 'plugin:*:access') && !allow.includes('*')) return false
    return !deny.some(pattern => pattern === '*' || pattern.startsWith('plugin:'))
  }

  const grantedCapabilities = HOST_SYSTEM_CAPABILITY_SCOPES.filter(scope => can(scope))

  const snapshot: EffectivePermissionsSnapshot = {
    isAdmin: false,
    roleId: input.roleId,
    allow,
    deny,
    capabilities: grantedCapabilities,
  }

  return {
    isAdmin: false,
    roleId: input.roleId,
    allow,
    deny,
    can,
    canAccessPlugin,
    canAccessPluginPage,
    canReadPluginConfig,
    canWritePluginConfig,
    canManagePluginPermissions,
    hasAnyPluginConfigAccess,
    hasAnyPluginPermissionAccess,
    isUnrestrictedPluginAccess,
    toSnapshot: () => snapshot,
  }
}

export function evaluateFromSnapshot(snapshot: EffectivePermissionsSnapshot | undefined): EvaluatedPermissionPolicy {
  if (!snapshot) {
    return evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
  }
  return evaluateEffectivePermissions({
    isAdmin: snapshot.isAdmin,
    roleId: snapshot.roleId,
    role: { allow: snapshot.allow, deny: snapshot.deny },
  })
}
