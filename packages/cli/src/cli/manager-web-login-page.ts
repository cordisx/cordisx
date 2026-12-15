import type { ServerResponse } from 'node:http'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const SHARED_PAGE_STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --surface: #ffffff;
  --border: rgba(15, 23, 42, 0.1);
  --text: #0f172a;
  --muted: #526071;
  --accent: #2563eb;
  --accent-hover: #1d4ed8;
  --accent-text: #ffffff;
  --warn-bg: rgba(245, 158, 11, 0.12);
  --warn-border: rgba(245, 158, 11, 0.35);
  --warn-text: #92400e;
  --err-bg: rgba(239, 68, 68, 0.1);
  --err-border: rgba(239, 68, 68, 0.32);
  --err-text: #b91c1c;
  --shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1115;
    --surface: #171a21;
    --border: rgba(255, 255, 255, 0.1);
    --text: #f1f5f9;
    --muted: #94a3b8;
    --accent: #3b82f6;
    --accent-hover: #2563eb;
    --accent-text: #ffffff;
    --warn-bg: rgba(245, 158, 11, 0.14);
    --warn-border: rgba(245, 158, 11, 0.38);
    --warn-text: #fbbf24;
    --err-bg: rgba(239, 68, 68, 0.14);
    --err-border: rgba(239, 68, 68, 0.38);
    --err-text: #fca5a5;
    --shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  background: var(--bg);
  color: var(--text);
}
.card {
  width: 100%;
  max-width: 400px;
  padding: 32px 28px;
  border-radius: 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}
.brand-mark {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: linear-gradient(135deg, #2563eb, #06b6d4);
  display: grid;
  place-items: center;
  color: #fff;
  font-weight: 700;
  font-size: 16px;
  letter-spacing: -0.02em;
}
.brand-title {
  font-size: 18px;
  font-weight: 600;
  margin: 0;
  letter-spacing: -0.01em;
}
.subtitle {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--muted);
}
.notice {
  padding: 12px 14px;
  border-radius: 10px;
  font-size: 13px;
  line-height: 1.5;
  border: 1px solid var(--border);
}
.notice-warn {
  background: var(--warn-bg);
  border-color: var(--warn-border);
  color: var(--warn-text);
}
.notice-err {
  background: var(--err-bg);
  border-color: var(--err-border);
  color: var(--err-text);
}
.provider-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.btn-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  padding: 11px 16px;
  border-radius: 10px;
  border: none;
  background: var(--accent);
  color: var(--accent-text);
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  transition: background 140ms ease;
}
.btn-primary:hover {
  background: var(--accent-hover);
}
.provider-icon-wrap {
  width: 20px;
  height: 20px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.94);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  overflow: hidden;
}
.provider-icon {
  width: 15px;
  height: 15px;
  display: block;
  object-fit: contain;
}
.btn-secondary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  padding: 9px 16px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text);
  font-size: 13.5px;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
}
.btn-secondary:hover {
  background: rgba(128, 128, 128, 0.08);
}
.footnote {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  text-align: center;
}
`

export interface LoginPageProviderItem {
  readonly id: string
  readonly label: string
  readonly kind: string
  readonly icon?: string
  readonly badgeColor?: string
}

function sanitizeBadgeColor(color: string | undefined): string | undefined {
  if (typeof color !== 'string') return undefined
  const trimmed = color.trim()
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/u.test(trimmed) ? trimmed : undefined
}

function sanitizeProviderIconUrl(icon: string | undefined): string | undefined {
  if (typeof icon !== 'string') return undefined
  const trimmed = icon.trim()
  if (
    /^data:image\/(?:svg\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/u.test(trimmed)
    || /^https:\/\/[^\s"'<>]+$/u.test(trimmed)
    || /^\/(?!\/)[^\s"'<>]+$/u.test(trimmed)
  ) {
    return trimmed
  }
  return undefined
}

export function renderLoginPageHtml(input: {
  readonly providers: readonly LoginPageProviderItem[]
  readonly mode?: 'login' | 'add'
  readonly next?: string
  readonly status?: string
  readonly error?: string
  readonly loginDisabled?: boolean
  readonly registrationDisabled?: boolean
}): string {
  const isAddMode = input.mode === 'add'
  const statusBanner = input.loginDisabled
    ? `<div class="notice notice-warn" role="status" data-login-status="login-disabled">管理员已暂停外部账号登录，请稍后再试或联系管理员。</div>`
    : input.status === 'pending'
    ? `<div class="notice notice-warn" role="status" data-login-status="pending">已提交注册申请，请管理员在「账号管理」中审批通过。</div>`
    : input.status === 'disabled'
    ? `<div class="notice notice-err" role="alert" data-login-status="disabled">该账号已被管理员停用，请联系管理员恢复访问权限。</div>`
    : input.status === 'login-disabled'
    ? `<div class="notice notice-warn" role="status" data-login-status="login-disabled">管理员已暂停外部账号登录，请联系管理员。</div>`
    : input.status === 'logged-out'
    ? `<div class="notice" role="status" data-login-status="logged-out">已安全退出登录。</div>`
    : input.registrationDisabled
    ? `<div class="notice" role="status" data-login-status="registration-disabled">当前仅限已有账号登录，暂未开放新用户注册。</div>`
    : ''
  const errorBanner = input.error
    ? `<div class="notice notice-err" role="alert" data-login-error="${escapeHtml(input.error)}">${
      input.error === 'invalid_state'
        ? '登录状态校验失败，请重新发起登录。'
        : input.error === 'LOGIN_DISABLED'
        ? '该登录方式已被管理员禁用，当前无法登录。'
        : input.error === 'login_disabled'
        ? '管理员已暂停外部账号登录，请稍后再试或联系管理员。'
        : input.error === 'REGISTRATION_DISABLED'
        ? '该登录方式已关闭新用户注册，仅限已有账号登录。'
        : input.error === 'registration_disabled' || input.error === 'invite_only'
        ? '当前已关闭新用户注册，仅限已有账号登录。'
        : input.error === 'provider_not_configured' || input.error === 'provider_not_found'
        ? '管理员尚未完成该登录方式的配置。'
        : input.error === 'org_not_allowed'
        ? '当前账号不在允许登录的组织列表中，请联系管理员。'
        : input.error === 'domain_not_allowed'
        ? '当前账号邮箱域名不在允许登录的范围内，请联系管理员。'
        : input.error === 'oauth_failed'
        ? '外部认证失败，请重试或检查回调地址配置。'
        : '登录失败，请稍后重试。'
    }</div>`
    : ''
  const startParams = new URLSearchParams()
  if (isAddMode) startParams.set('mode', 'add')
  if (input.next && input.next !== '/') startParams.set('next', input.next)
  const startQuery = startParams.size > 0 ? `?${startParams.toString()}` : ''
  const providerSection = input.loginDisabled
    ? ''
    : input.providers.length > 0
    ? `<div class="provider-list" data-auth-provider-list="true">${
      input.providers
        .map(provider => {
          const safeColor = sanitizeBadgeColor(provider.badgeColor)
          const safeIcon = sanitizeProviderIconUrl(provider.icon)
          const colorAttr = safeColor ? ` data-auth-provider-color="${escapeHtml(safeColor)}"` : ''
          const iconHtml = safeIcon
            ? `<span class="provider-icon-wrap" aria-hidden="true"><img class="provider-icon" src="${
              escapeHtml(safeIcon)
            }" alt="" width="15" height="15" /></span>`
            : ''
          return `<a class="btn-primary" href="/api/auth/providers/${
            encodeURIComponent(provider.id)
          }/start${startQuery}" data-auth-provider-button="${
            escapeHtml(provider.id)
          }"${colorAttr}>${iconHtml}<span>使用 ${escapeHtml(provider.label)} ${
            isAddMode ? '添加账号' : input.registrationDisabled ? '登录' : '登录 / 注册'
          }</span></a>`
        })
        .join('')
    }</div>`
    : `<div class="notice" role="status" data-auth-providers-empty="true">当前未启用外部账号登录方式，仅支持本机回环或有效匿名只读分享链接访问。</div>`

  const backAction = isAddMode
    ? `<a class="btn-secondary" href="/" data-auth-add-back="true">返回管理台</a>`
    : ''

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${isAddMode ? '添加账号' : '登录'} · CordisX</title>
  <style>${SHARED_PAGE_STYLES}</style>
</head>
<body>
  <main class="card" data-cordisx-login-page="true" data-login-mode="${isAddMode ? 'add' : 'login'}">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">C</div>
      <h1 class="brand-title">CordisX</h1>
    </div>
    <p class="subtitle">${
    isAddMode
      ? '选择已启用的登录方式添加新账号；完成后将自动保留现有会话并切换至新账号。'
      : '请选择已启用的登录方式进入管理台；如需查看单条只读分享对话，请直接打开分享链接。'
  }</p>
    ${statusBanner}
    ${errorBanner}
    ${providerSection}
    ${backAction}
    <p class="footnote">受保护的 CordisX Web 访问入口</p>
  </main>
</body>
</html>`
}

export function renderShareErrorPageHtml(input: {
  readonly status: number
  readonly title: string
  readonly message: string
}): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(input.title)} · CordisX</title>
  <style>${SHARED_PAGE_STYLES}</style>
</head>
<body>
  <main class="card" data-cordisx-share-error="${input.status}">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">C</div>
      <h1 class="brand-title">CordisX</h1>
    </div>
    <div class="notice notice-err" role="alert">${escapeHtml(input.message)}</div>
    <p class="footnote">如需继续查看，请联系分享者重新生成链接。</p>
  </main>
</body>
</html>`
}

export function sendHtmlPage(response: ServerResponse, status: number, html: string): void {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  response.end(html)
}
