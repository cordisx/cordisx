/**
 * RBAC scope definitions and fail-closed authorization helpers for `@cordisx/plugin-browser-cdp`.
 * Mirrors CordisX Host's `EvaluatedPermissionPolicy` shape so routes enforce exact scopes
 * without importing private Host internals.
 */

export const BROWSER_RBAC_SCOPES = Object.freeze(
  {
    view: 'browser.view',
    comment: 'browser.comment',
    interact: 'browser.interact',
    manageProfiles: 'browser.manage-profiles',
    launchPrivileged: 'browser.launch-privileged',
    hostLaunchPrivileged: 'host.browser.launch-privileged',
    hostPlatformSettings: 'host.settings.platform',
  } as const,
)

export type BrowserPermissionScope =
  | typeof BROWSER_RBAC_SCOPES.view
  | typeof BROWSER_RBAC_SCOPES.comment
  | typeof BROWSER_RBAC_SCOPES.interact
  | typeof BROWSER_RBAC_SCOPES.manageProfiles
  | typeof BROWSER_RBAC_SCOPES.launchPrivileged

export interface BrowserPermissionDescriptor {
  readonly scope: BrowserPermissionScope
  readonly label: string
  readonly labelEn: string
  readonly description: string
  readonly descriptionEn: string
  readonly privileged?: boolean | undefined
}

export const BROWSER_RBAC_DESCRIPTORS: readonly BrowserPermissionDescriptor[] = Object.freeze([
  Object.freeze({
    scope: BROWSER_RBAC_SCOPES.view,
    label: '查看浏览器画面与标签页',
    labelEn: 'View browser viewport & tabs',
    description: '连接已授权的浏览器会话、查看实时画面与列出标签页。',
    descriptionEn: 'Connect to authorized browser sessions, view live frames, and list tabs.',
  }),
  Object.freeze({
    scope: BROWSER_RBAC_SCOPES.comment,
    label: 'DOM 检查与批注截图',
    labelEn: 'Inspect DOM & review comments',
    description: '检查页面元素样式/选择器并截取批注画面发送到对话。',
    descriptionEn: 'Inspect element selectors/styles and capture region screenshots for review comments.',
  }),
  Object.freeze({
    scope: BROWSER_RBAC_SCOPES.interact,
    label: '轻交互操作浏览器',
    labelEn: 'Light browser interaction',
    description: '执行点击、滚动、悬停、页面导航、切换标签与简单文本输入。',
    descriptionEn: 'Perform clicks, scroll, hover, navigation, tab switching, and simple text input.',
  }),
  Object.freeze({
    scope: BROWSER_RBAC_SCOPES.manageProfiles,
    label: '管理个人浏览器配置',
    labelEn: 'Manage browser profiles',
    description: '创建、修改、删除非特权浏览器配置并发现本机已开启调试端口的 Chrome。',
    descriptionEn: 'Create, edit, and delete non-privileged browser profiles and discover local Chrome endpoints.',
  }),
  Object.freeze({
    scope: BROWSER_RBAC_SCOPES.launchPrivileged,
    label: '特权浏览器启动参数',
    labelEn: 'Privileged browser launch options',
    description: '允许配置 OS 用户身份 (runAsUser)、自定义可执行文件路径或高级启动参数。',
    descriptionEn: 'Allow configuring OS user identity (runAsUser), custom executablePath, or privileged CLI flags.',
    privileged: true,
  }),
])

/** Duck-typed view of CordisX Host's `EvaluatedPermissionPolicy`. */
export interface BrowserPolicyLike {
  readonly isAdmin: boolean
  readonly roleId?: string | undefined
  can(scope: string): boolean
}

/** Duck-typed view of CordisX Host's `ManagerPrincipal`. */
export interface BrowserPrincipalLike {
  readonly accountId: string
  readonly role: string
  readonly displayName?: string | undefined
}

export interface BrowserAccessDecision {
  readonly allowed: boolean
  readonly requiredScope?: string | undefined
  readonly reason?: string | undefined
}

function canAny(policy: BrowserPolicyLike, scopes: readonly string[]): boolean {
  if (policy.isAdmin) return true
  for (const scope of scopes) {
    if (policy.can(scope)) return true
  }
  return false
}

/**
 * Evaluate whether `policy` permits the requested browser capability.
 * Non-privileged scopes accept either `browser.<x>` or plugin-scoped `plugin:browser-cdp:custom:<x>`.
 * Privileged launch options (`runAsUser`, custom `executablePath`, dangerous flags) strictly require
 * admin OR `host.browser.launch-privileged` OR `host.settings.platform` OR `browser.launch-privileged`.
 */
export function authorizeBrowserCapability(
  policy: BrowserPolicyLike,
  capability: 'view' | 'comment' | 'interact' | 'manage-profiles' | 'launch-privileged' | 'manage-platform',
): BrowserAccessDecision {
  if (policy.isAdmin) return { allowed: true }

  switch (capability) {
    case 'view': {
      const ok = canAny(policy, [
        BROWSER_RBAC_SCOPES.view,
        'plugin:browser-cdp:custom:view',
        'plugin:browser-cdp:access',
      ])
      return ok
        ? { allowed: true }
        : { allowed: false, requiredScope: BROWSER_RBAC_SCOPES.view, reason: 'MISSING_BROWSER_VIEW_SCOPE' }
    }
    case 'comment': {
      const ok = canAny(policy, [
        BROWSER_RBAC_SCOPES.comment,
        'plugin:browser-cdp:custom:comment',
        'plugin:browser-cdp:access',
      ])
      return ok
        ? { allowed: true }
        : { allowed: false, requiredScope: BROWSER_RBAC_SCOPES.comment, reason: 'MISSING_BROWSER_COMMENT_SCOPE' }
    }
    case 'interact': {
      const ok = canAny(policy, [
        BROWSER_RBAC_SCOPES.interact,
        'plugin:browser-cdp:custom:interact',
      ])
      return ok
        ? { allowed: true }
        : { allowed: false, requiredScope: BROWSER_RBAC_SCOPES.interact, reason: 'MISSING_BROWSER_INTERACT_SCOPE' }
    }
    case 'manage-profiles': {
      const ok = canAny(policy, [
        BROWSER_RBAC_SCOPES.manageProfiles,
        'plugin:browser-cdp:custom:manage-profiles',
        BROWSER_RBAC_SCOPES.hostPlatformSettings,
      ])
      return ok
        ? { allowed: true }
        : {
          allowed: false,
          requiredScope: BROWSER_RBAC_SCOPES.manageProfiles,
          reason: 'MISSING_BROWSER_MANAGE_PROFILES_SCOPE',
        }
    }
    case 'launch-privileged': {
      const ok = canAny(policy, [
        BROWSER_RBAC_SCOPES.hostLaunchPrivileged,
        BROWSER_RBAC_SCOPES.hostPlatformSettings,
        BROWSER_RBAC_SCOPES.launchPrivileged,
      ])
      return ok
        ? { allowed: true }
        : {
          allowed: false,
          requiredScope: BROWSER_RBAC_SCOPES.hostLaunchPrivileged,
          reason: 'PRIVILEGED_BROWSER_LAUNCH_FORBIDDEN',
        }
    }
    case 'manage-platform': {
      const ok = canAny(policy, [BROWSER_RBAC_SCOPES.hostPlatformSettings])
      return ok
        ? { allowed: true }
        : {
          allowed: false,
          requiredScope: BROWSER_RBAC_SCOPES.hostPlatformSettings,
          reason: 'MISSING_PLATFORM_SETTINGS_SCOPE',
        }
    }
  }
}

/** Check whether a policy grants privileged browser launch capabilities. */
export function canLaunchPrivilegedBrowser(policy: BrowserPolicyLike): boolean {
  return authorizeBrowserCapability(policy, 'launch-privileged').allowed
}
