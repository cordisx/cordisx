import path from 'node:path'
import type { BrowserLaunchConfig, BrowserWindowSize } from './types.js'
import { type BrowserPolicyLike, canLaunchPrivilegedBrowser } from './rbac.js'

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const SHELL_METACHAR_PATTERN = /[;&|`$<>\\!\n\r]/u
const OS_USERNAME_PATTERN = /^[a-z_][a-z0-9._-]{0,31}$/u
const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/u
const PROFILE_DIR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$/u
const PROXY_URL_PATTERN = /^(?:https?|socks4a?|socks5h?):\/\/[^\s"'`;$|<>]+$/iu
const NO_PROXY_PATTERN = /^[A-Za-z0-9.*,:_[\]-]{1,512}$/u

/**
 * Flags that are unconditionally rejected because they weaken isolation, allow
 * arbitrary binary/library execution, or hijack CDP/debugging listeners.
 */
const ALWAYS_FORBIDDEN_FLAG_PREFIXES = [
  '--remote-debugging-port',
  '--remote-debugging-address',
  '--remote-debugging-pipe',
  '--remote-allow-origins',
  '--user-data-dir',
  '--load-extension',
  '--disable-extensions-except',
  '--enable-unsafe-extension-debugging',
  '--allowlisted-extension-id',
  '--utility-cmd-prefix',
  '--renderer-cmd-prefix',
  '--gpu-launcher',
  '--browser-subprocess-path',
  '--js-flags',
  '--disable-web-security',
  '--allow-file-access-from-files',
  '--unsafely-treat-insecure-origin-as-secure',
] as const

/**
 * Safe Chromium CLI flags allowed for standard (non-admin) users.
 */
const SAFE_USER_EXTRA_FLAG_PREFIXES = [
  '--lang=',
  '--force-device-scale-factor=',
  '--force-color-profile=',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-sync',
  '--mute-audio',
  '--incognito',
  '--start-maximized',
  '--high-dpi-support=',
  '--force-dark-mode',
  '--blink-settings=',
] as const

/**
 * Additional flags that require privileged admin permission (`browser.launch-privileged` / `host.settings.platform`).
 */
const PRIVILEGED_ONLY_FLAG_PREFIXES = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--ignore-certificate-errors',
  '--host-resolver-rules=',
  '--host-rules=',
  '--proxy-pac-url=',
  '--user-agent=',
  '--enable-features=',
  '--disable-features=',
  '--autoplay-policy=',
] as const

/** Env keys safe for non-admin users (never LD_PRELOAD, DYLD_*, PATH, etc.). */
const SAFE_USER_ENV_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'LANG',
  'LC_ALL',
  'TZ',
])

const FORBIDDEN_ENV_KEY_PREFIXES = [
  'LD_',
  'DYLD_',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'IFS',
  'PATH',
  'SHELL',
  'PYTHONPATH',
  'ELECTRON_RUN_AS_NODE',
] as const

export interface LaunchValidationIssue {
  readonly field: string
  readonly code:
    | 'INVALID_VALUE'
    | 'PRIVILEGED_OPTION_FORBIDDEN'
    | 'UNSAFE_FLAG'
    | 'UNSAFE_ENV'
    | 'INVALID_PATH'
  readonly message: string
}

export interface SanitizedLaunchConfig {
  readonly executablePath?: string | undefined
  readonly runAsUser?: string | undefined
  readonly userDataDir?: string | undefined
  readonly profileDirectory?: string | undefined
  readonly headless: boolean
  readonly proxyServer?: string | undefined
  readonly noProxy?: string | undefined
  readonly windowSize: BrowserWindowSize
  readonly extraArgs: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly startUrl?: string | undefined
  readonly usesPrivilegedOptions: boolean
}

export type LaunchValidationResult =
  | { readonly ok: true; readonly config: SanitizedLaunchConfig }
  | { readonly ok: false; readonly issues: readonly LaunchValidationIssue[] }

export interface SpawnCommandSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly runAsUser?: string | undefined
}

function isSafeString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && !CONTROL_CHAR_PATTERN.test(value)
}

function matchesPrefix(flag: string, prefixes: readonly string[]): boolean {
  const lower = flag.toLowerCase()
  return prefixes.some(prefix =>
    prefix.endsWith('=') ? lower.startsWith(prefix) : lower === prefix || lower.startsWith(`${prefix}=`)
  )
}

function validateSafeUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'about:'
  } catch {
    return false
  }
}

/**
 * Inspect whether a raw `BrowserLaunchConfig` requests any privileged capability
 * (`runAsUser`, custom `executablePath`, privileged `extraArgs`, or non-allowlisted `env`).
 */
export function inspectPrivilegedLaunchUsage(config: BrowserLaunchConfig | undefined): readonly string[] {
  if (!config) return []
  const fields: string[] = []
  if (typeof config.runAsUser === 'string' && config.runAsUser.trim().length > 0) {
    fields.push('launchConfig.runAsUser')
  }
  if (typeof config.executablePath === 'string' && config.executablePath.trim().length > 0) {
    fields.push('launchConfig.executablePath')
  }
  if (Array.isArray(config.extraArgs)) {
    for (const rawArg of config.extraArgs) {
      if (typeof rawArg !== 'string') continue
      const arg = rawArg.trim()
      if (!arg) continue
      if (!matchesPrefix(arg, SAFE_USER_EXTRA_FLAG_PREFIXES)) {
        fields.push(`launchConfig.extraArgs(${arg})`)
      }
    }
  }
  if (config.env && typeof config.env === 'object') {
    for (const key of Object.keys(config.env)) {
      if (!SAFE_USER_ENV_KEYS.has(key)) {
        fields.push(`launchConfig.env.${key}`)
      }
    }
  }
  return fields
}

/**
 * Validate and sanitize managed browser launch configuration, enforcing RBAC
 * for privileged launch options (`runAsUser`, custom `executablePath`, privileged flags/env).
 */
export function validateAndSanitizeLaunchConfig(
  raw: BrowserLaunchConfig | undefined,
  policy: BrowserPolicyLike,
): LaunchValidationResult {
  const issues: LaunchValidationIssue[] = []
  const allowPrivileged = canLaunchPrivilegedBrowser(policy)
  const input = raw ?? {}
  let usesPrivilegedOptions = false

  let executablePath: string | undefined
  if (input.executablePath !== undefined && input.executablePath.trim() !== '') {
    usesPrivilegedOptions = true
    const trimmed = input.executablePath.trim()
    if (!allowPrivileged) {
      issues.push({
        field: 'launchConfig.executablePath',
        code: 'PRIVILEGED_OPTION_FORBIDDEN',
        message: 'Custom executablePath requires platform-admin or host.browser.launch-privileged permission.',
      })
    } else if (
      !isSafeString(trimmed, 512)
      || !path.isAbsolute(trimmed)
      || SHELL_METACHAR_PATTERN.test(trimmed)
      || trimmed.includes('..')
    ) {
      issues.push({
        field: 'launchConfig.executablePath',
        code: 'INVALID_PATH',
        message: 'executablePath must be a clean absolute file path without shell metacharacters or traversal.',
      })
    } else {
      executablePath = trimmed
    }
  }

  let runAsUser: string | undefined
  if (input.runAsUser !== undefined && input.runAsUser.trim() !== '') {
    usesPrivilegedOptions = true
    const trimmed = input.runAsUser.trim()
    if (!allowPrivileged) {
      issues.push({
        field: 'launchConfig.runAsUser',
        code: 'PRIVILEGED_OPTION_FORBIDDEN',
        message: 'OS user identity (runAsUser) requires platform-admin or host.browser.launch-privileged permission.',
      })
    } else if (!OS_USERNAME_PATTERN.test(trimmed)) {
      issues.push({
        field: 'launchConfig.runAsUser',
        code: 'INVALID_VALUE',
        message: 'runAsUser must be a valid POSIX username matching ^[a-z_][a-z0-9._-]{0,31}$.',
      })
    } else {
      runAsUser = trimmed
    }
  }

  let userDataDir: string | undefined
  if (input.userDataDir !== undefined && input.userDataDir.trim() !== '') {
    const trimmed = input.userDataDir.trim()
    if (
      !isSafeString(trimmed, 512)
      || !path.isAbsolute(trimmed)
      || SHELL_METACHAR_PATTERN.test(trimmed)
      || trimmed.includes('..')
    ) {
      issues.push({
        field: 'launchConfig.userDataDir',
        code: 'INVALID_PATH',
        message: 'userDataDir must be an absolute path without traversal or shell metacharacters.',
      })
    } else {
      userDataDir = trimmed
    }
  }

  let profileDirectory: string | undefined
  if (input.profileDirectory !== undefined && input.profileDirectory.trim() !== '') {
    const trimmed = input.profileDirectory.trim()
    if (
      !PROFILE_DIR_PATTERN.test(trimmed) || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')
    ) {
      issues.push({
        field: 'launchConfig.profileDirectory',
        code: 'INVALID_VALUE',
        message: 'profileDirectory must be a single safe Chrome profile directory name (e.g. Default or Profile 1).',
      })
    } else {
      profileDirectory = trimmed
    }
  }

  const headless = Boolean(input.headless ?? false)

  let proxyServer: string | undefined
  if (input.proxyServer !== undefined && input.proxyServer.trim() !== '') {
    const trimmed = input.proxyServer.trim()
    if (!isSafeString(trimmed, 256) || !PROXY_URL_PATTERN.test(trimmed)) {
      issues.push({
        field: 'launchConfig.proxyServer',
        code: 'INVALID_VALUE',
        message: 'proxyServer must be a valid http/https/socks4/socks5 proxy URL.',
      })
    } else {
      proxyServer = trimmed
    }
  }

  let noProxy: string | undefined
  if (input.noProxy !== undefined && input.noProxy.trim() !== '') {
    const trimmed = input.noProxy.trim()
    if (!NO_PROXY_PATTERN.test(trimmed)) {
      issues.push({
        field: 'launchConfig.noProxy',
        code: 'INVALID_VALUE',
        message: 'noProxy must be a comma-separated list of hostnames/CIDRs.',
      })
    } else {
      noProxy = trimmed
    }
  }

  let windowSize: BrowserWindowSize = { width: 1280, height: 800 }
  if (input.windowSize !== undefined) {
    const { width, height } = input.windowSize
    if (
      !Number.isInteger(width) || !Number.isInteger(height)
      || width < 320 || width > 3840 || height < 240 || height > 2160
    ) {
      issues.push({
        field: 'launchConfig.windowSize',
        code: 'INVALID_VALUE',
        message: 'windowSize must be integer dimensions within 320x240..3840x2160.',
      })
    } else {
      windowSize = { width, height }
    }
  }

  let startUrl: string | undefined
  if (input.startUrl !== undefined && input.startUrl.trim() !== '') {
    const trimmed = input.startUrl.trim()
    if (!isSafeString(trimmed, 2048) || !validateSafeUrl(trimmed)) {
      issues.push({
        field: 'launchConfig.startUrl',
        code: 'INVALID_VALUE',
        message: 'startUrl must use http:, https:, or about: scheme.',
      })
    } else {
      startUrl = trimmed
    }
  }

  const extraArgs: string[] = []
  if (input.extraArgs !== undefined) {
    if (!Array.isArray(input.extraArgs) || input.extraArgs.length > 32) {
      issues.push({
        field: 'launchConfig.extraArgs',
        code: 'INVALID_VALUE',
        message: 'extraArgs must be an array of at most 32 CLI flags.',
      })
    } else {
      for (const rawArg of input.extraArgs) {
        if (!isSafeString(rawArg, 256)) {
          issues.push({
            field: 'launchConfig.extraArgs',
            code: 'UNSAFE_FLAG',
            message: 'Each extraArgs entry must be a printable string <= 256 chars.',
          })
          continue
        }
        const arg = rawArg.trim()
        if (!arg) continue
        if (!arg.startsWith('--') || /\s/u.test(arg) || SHELL_METACHAR_PATTERN.test(arg)) {
          issues.push({
            field: 'launchConfig.extraArgs',
            code: 'UNSAFE_FLAG',
            message: `Flag "${arg}" must start with "--" and contain no whitespace or shell metacharacters.`,
          })
          continue
        }
        if (matchesPrefix(arg, ALWAYS_FORBIDDEN_FLAG_PREFIXES)) {
          issues.push({
            field: 'launchConfig.extraArgs',
            code: 'UNSAFE_FLAG',
            message: `Flag "${arg}" is forbidden for security and session isolation.`,
          })
          continue
        }
        if (matchesPrefix(arg, SAFE_USER_EXTRA_FLAG_PREFIXES)) {
          extraArgs.push(arg)
          continue
        }
        usesPrivilegedOptions = true
        if (!allowPrivileged) {
          issues.push({
            field: 'launchConfig.extraArgs',
            code: 'PRIVILEGED_OPTION_FORBIDDEN',
            message: `Flag "${arg}" requires platform-admin or host.browser.launch-privileged permission.`,
          })
          continue
        }
        if (!matchesPrefix(arg, PRIVILEGED_ONLY_FLAG_PREFIXES)) {
          issues.push({
            field: 'launchConfig.extraArgs',
            code: 'UNSAFE_FLAG',
            message: `Flag "${arg}" is not in the allowlisted Chromium CLI flags.`,
          })
          continue
        }
        extraArgs.push(arg)
      }
    }
  }

  const env: Record<string, string> = {}
  if (input.env !== undefined) {
    const entries = Object.entries(input.env)
    if (entries.length > 24) {
      issues.push({
        field: 'launchConfig.env',
        code: 'INVALID_VALUE',
        message: 'At most 24 environment overrides are allowed.',
      })
    } else {
      for (const [key, value] of entries) {
        if (!ENV_KEY_PATTERN.test(key) || !isSafeString(value, 1024)) {
          issues.push({
            field: `launchConfig.env.${key}`,
            code: 'UNSAFE_ENV',
            message: `Invalid environment variable "${key}".`,
          })
          continue
        }
        if (FORBIDDEN_ENV_KEY_PREFIXES.some(prefix => key === prefix || key.startsWith(prefix))) {
          issues.push({
            field: `launchConfig.env.${key}`,
            code: 'UNSAFE_ENV',
            message: `Environment variable "${key}" is forbidden for process security.`,
          })
          continue
        }
        if (!SAFE_USER_ENV_KEYS.has(key)) {
          usesPrivilegedOptions = true
          if (!allowPrivileged) {
            issues.push({
              field: `launchConfig.env.${key}`,
              code: 'PRIVILEGED_OPTION_FORBIDDEN',
              message: `Environment variable "${key}" requires privileged launch permission.`,
            })
            continue
          }
        }
        env[key] = value
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  return {
    ok: true,
    config: {
      executablePath,
      runAsUser,
      userDataDir,
      profileDirectory,
      headless,
      proxyServer,
      noProxy,
      windowSize,
      extraArgs,
      env,
      startUrl,
      usesPrivilegedOptions,
    },
  }
}

/**
 * Build a shell-free `spawn(command, args)` specification from a sanitized launch config.
 * Never interpolates into a shell string; when `runAsUser` is set, invokes
 * `sudo -n -u <user> -- <executable> <args...>` cleanly via argv array.
 */
export function buildManagedChromeSpawnSpec(input: {
  readonly resolvedExecutable: string
  readonly isolatedUserDataDir: string
  readonly sanitized: SanitizedLaunchConfig
  readonly sudoPath?: string | undefined
  /** Internal-only pinned companion extension ID (never accepted from user launch config). */
  readonly webrtcExtensionId?: string | undefined
}): SpawnCommandSpec {
  const { resolvedExecutable, isolatedUserDataDir, sanitized, sudoPath = 'sudo', webrtcExtensionId } = input

  const chromeArgs: string[] = [
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${isolatedUserDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${sanitized.windowSize.width},${sanitized.windowSize.height}`,
  ]

  if (webrtcExtensionId) {
    chromeArgs.push(
      '--enable-unsafe-extension-debugging',
      `--allowlisted-extension-id=${webrtcExtensionId}`,
    )
  }

  if (sanitized.profileDirectory) {
    chromeArgs.push(`--profile-directory=${sanitized.profileDirectory}`)
  }
  if (sanitized.headless) {
    chromeArgs.push('--headless=new')
  }
  if (sanitized.proxyServer) {
    chromeArgs.push(`--proxy-server=${sanitized.proxyServer}`)
  }
  if (sanitized.noProxy) {
    chromeArgs.push(`--proxy-bypass-list=${sanitized.noProxy}`)
  }
  for (const flag of sanitized.extraArgs) {
    chromeArgs.push(flag)
  }
  chromeArgs.push(sanitized.startUrl ?? 'about:blank')

  const env: Record<string, string> = { ...sanitized.env }
  if (sanitized.noProxy && !env.NO_PROXY) {
    env.NO_PROXY = sanitized.noProxy
  }

  if (sanitized.runAsUser) {
    return {
      command: sudoPath,
      args: ['-n', '-u', sanitized.runAsUser, '--', resolvedExecutable, ...chromeArgs],
      env,
      runAsUser: sanitized.runAsUser,
    }
  }

  return {
    command: resolvedExecutable,
    args: chromeArgs,
    env,
  }
}
