/**
 * Pure, browser-safe RBAC capability catalog, scope matching, and effective-policy evaluation.
 * Shared between Host server guards and Web Manager client UI filtering.
 */
import type { AccountPermissionPolicy } from './rbac-evaluator.js'

export {
  type AccountPermissionPolicy,
  type BuiltinAccountRole,
  type EffectivePermissionsSnapshot,
  type EvaluatedPermissionPolicy,
  evaluateEffectivePermissions,
  evaluateFromSnapshot,
  type ExtensibleRoleId,
  HOST_SYSTEM_CAPABILITY_SCOPES,
  matchPermissionPattern,
  pluginAccessScope,
  pluginConfigReadScope,
  pluginConfigWriteScope,
  pluginCustomScope,
  pluginPageScope,
  pluginPermissionsManageScope,
  type RbacRoleAllowDeny,
  toBuiltinAccountRole,
} from './rbac-evaluator.js'

export interface RbacRoleDefinition {
  readonly id: string
  readonly label: string
  readonly labelEn?: string
  readonly description?: string
  readonly descriptionEn?: string
  readonly builtin: boolean
  readonly immutable?: boolean
  readonly allow: readonly string[]
  readonly deny: readonly string[]
  readonly updatedAt?: string
}

export interface HostCapabilityDescriptor {
  readonly scope: string
  readonly group: 'plugins' | 'models' | 'channels' | 'management' | 'tasks' | 'platform'
  readonly label: string
  readonly labelEn: string
  readonly description: string
  readonly descriptionEn: string
}

export interface DiscoveredPluginPageScope {
  readonly pageId: string
  readonly scope: string
  readonly title: string
  readonly placement?: 'app-rail' | 'settings'
  readonly routeId?: string
}

export interface DiscoveredPluginCustomScope {
  readonly scopeId: string
  readonly scope: string
  readonly label: string
  readonly labelEn?: string
  readonly description?: string
  readonly descriptionEn?: string
}

export interface DiscoveredPluginPermissionEntry {
  readonly pluginId: string
  readonly title: string
  readonly version?: string
  readonly accessScope: string
  readonly configReadScope: string
  readonly configWriteScope: string
  readonly permissionsManageScope: string
  readonly pages: readonly DiscoveredPluginPageScope[]
  readonly customScopes: readonly DiscoveredPluginCustomScope[]
}

export interface DynamicPermissionCatalog {
  readonly version: 1
  readonly generatedAt: string
  readonly systemCapabilities: readonly HostCapabilityDescriptor[]
  readonly plugins: readonly DiscoveredPluginPermissionEntry[]
}

export const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u
export const PERMISSION_SCOPE_PATTERN = /^(?:\*|[a-z0-9*][a-z0-9._:*@-]{0,191})$/u
export const MAX_POLICY_SCOPES = 512

export const HOST_SYSTEM_CAPABILITIES: readonly HostCapabilityDescriptor[] = Object.freeze([
  Object.freeze({
    scope: 'host.plugins.manage',
    group: 'plugins',
    label: '插件安装与启停',
    labelEn: 'Manage plugins & lifecycle',
    description: '安装、更新、启用、禁用、卸载插件及管理插件市场源。',
    descriptionEn: 'Install, update, enable, disable, uninstall plugins and manage marketplace sources.',
  }),
  Object.freeze({
    scope: 'host.plugins.config',
    group: 'plugins',
    label: '全局插件配置',
    labelEn: 'Configure all plugins',
    description: '查看并修改所有插件的配置参数。',
    descriptionEn: 'View and modify configuration settings across all plugins.',
  }),
  Object.freeze({
    scope: 'host.plugins.permissions',
    group: 'plugins',
    label: '插件运行时权限审批',
    labelEn: 'Manage plugin runtime permissions',
    description: '审批、授予或撤销插件的运行时能力权限。',
    descriptionEn: 'Review, grant, or revoke plugin runtime capability permissions.',
  }),
  Object.freeze({
    scope: 'host.models.manage',
    group: 'models',
    label: '模型服务管理',
    labelEn: 'Manage model services',
    description: '配置模型提供方、连接密钥、平台模型服务与执行策略。',
    descriptionEn: 'Configure model providers, API connections, and platform model services.',
  }),
  Object.freeze({
    scope: 'host.channels.manage',
    group: 'channels',
    label: '频道凭据与托管服务',
    labelEn: 'Manage channel credentials & services',
    description: '管理频道凭据、外部机器人密钥与托管服务登录态。',
    descriptionEn: 'Manage channel credentials, bot secrets, and managed service sign-ins.',
  }),
  Object.freeze({
    scope: 'host.usage.read',
    group: 'models',
    label: '消耗与用量查看',
    labelEn: 'View usage overview',
    description: '查看平台模型 Token 消耗与成本概览统计。',
    descriptionEn: 'View platform token consumption and estimated cost overview.',
  }),
  Object.freeze({
    scope: 'host.shares.manage',
    group: 'management',
    label: '匿名分享管理',
    labelEn: 'Manage anonymous shares',
    description: '创建、查看与撤销匿名只读会话分享链接。',
    descriptionEn: 'Create, inspect, and revoke anonymous read-only session share links.',
  }),
  Object.freeze({
    scope: 'host.accounts.manage',
    group: 'management',
    label: '账号与权限管理',
    labelEn: 'Manage accounts & RBAC',
    description: '审批账号、编辑角色模板、分配权限策略及配置登录方式。',
    descriptionEn: 'Approve accounts, manage role templates, assign policies, and configure login providers.',
  }),
  Object.freeze({
    scope: 'host.mesh.manage',
    group: 'management',
    label: 'Mesh 节点与组网管理',
    labelEn: 'Manage Mesh network',
    description: '创建 Mesh 配对邀请、加入节点、配置链接策略与撤销对端。',
    descriptionEn: 'Create Mesh invites, join peers, update link policies, and revoke peers.',
  }),
  Object.freeze({
    scope: 'host.settings.platform',
    group: 'platform',
    label: '平台级配置与锁定',
    labelEn: 'Manage platform-layer settings',
    description: '修改平台默认配置并锁定特定配置项防止个人层覆盖。',
    descriptionEn: 'Edit platform default settings and lock keys against user-layer overrides.',
  }),
  Object.freeze({
    scope: 'host.tasks.write',
    group: 'tasks',
    label: '发起与控制任务会话',
    labelEn: 'Create & steer task sessions',
    description: '创建对话、发送消息及控制正在执行的会话轮次。',
    descriptionEn: 'Create conversations, submit messages, and control active turns.',
  }),
])

export const BUILTIN_ROLE_DEFINITIONS: readonly RbacRoleDefinition[] = Object.freeze([
  Object.freeze({
    id: 'admin',
    label: '管理员',
    labelEn: 'Admin',
    description: '拥有全部系统与插件权限（不可修改）。',
    descriptionEn: 'Full system and plugin permissions (immutable).',
    builtin: true,
    immutable: true,
    allow: Object.freeze(['*']),
    deny: Object.freeze([]),
  }),
  Object.freeze({
    id: 'member',
    label: '成员',
    labelEn: 'Member',
    description: '可访问已安装插件并使用对话与任务，无后台管理或配置修改权限。',
    descriptionEn: 'Can access installed plugins and run tasks without admin or platform configuration rights.',
    builtin: true,
    allow: Object.freeze(['plugin:*:access', 'plugin:*:page:*', 'host.tasks.write', 'host.usage.read']),
    deny: Object.freeze([]),
  }),
  Object.freeze({
    id: 'viewer',
    label: '只读访客',
    labelEn: 'Viewer',
    description: '仅可只读访问授权插件与页面，不可发起任务或修改配置。',
    descriptionEn: 'Read-only access to permitted plugins and pages; cannot run tasks or change settings.',
    builtin: true,
    allow: Object.freeze(['plugin:*:access', 'plugin:*:page:*']),
    deny: Object.freeze([]),
  }),
])

export function sanitizePermissionScopeList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return Object.freeze([])
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!PERMISSION_SCOPE_PATTERN.test(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (result.length >= MAX_POLICY_SCOPES) break
  }
  return Object.freeze(result)
}

export function sanitizeAccountPermissionPolicy(raw: unknown): AccountPermissionPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const allow = sanitizePermissionScopeList(record.allow)
  const deny = sanitizePermissionScopeList(record.deny)
  if (allow.length === 0 && deny.length === 0) return undefined
  return Object.freeze({
    ...(allow.length > 0 ? { allow } : {}),
    ...(deny.length > 0 ? { deny } : {}),
  })
}
