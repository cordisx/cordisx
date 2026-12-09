import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export interface RuntimeDefaultExecutionPolicy {
  readonly scope: 'read-only' | 'workspace-write' | 'full-access' | 'custom'
  readonly approval: 'untrusted' | 'on-request' | 'on-failure' | 'never' | 'custom'
  readonly reviewer?: 'user' | 'auto-review' | 'guardian'
  readonly networkAccess?: boolean
}

export const PLATFORM_DEFAULT_EXECUTION_POLICY: RuntimeDefaultExecutionPolicy = Object.freeze({
  scope: 'workspace-write',
  approval: 'on-request',
  reviewer: 'user',
})

const VALID_SCOPES = new Set<string>(['read-only', 'workspace-write', 'full-access', 'custom'])
const VALID_APPROVALS = new Set<string>(['untrusted', 'on-request', 'on-failure', 'never', 'custom'])
const VALID_REVIEWERS = new Set<string>(['user', 'auto-review', 'guardian'])

export function isValidRuntimeDefaultExecutionPolicy(value: unknown): value is RuntimeDefaultExecutionPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (!Object.keys(record).every(key => ['scope', 'approval', 'reviewer', 'networkAccess'].includes(key))) {
    return false
  }
  if (typeof record.scope !== 'string' || !VALID_SCOPES.has(record.scope)) return false
  if (typeof record.approval !== 'string' || !VALID_APPROVALS.has(record.approval)) return false
  if (record.reviewer !== undefined && (typeof record.reviewer !== 'string' || !VALID_REVIEWERS.has(record.reviewer))) {
    return false
  }
  if (record.networkAccess !== undefined && typeof record.networkAccess !== 'boolean') return false
  return true
}

export function normalizeExecutionRuntimeKey(runtimeOrProviderId: string | undefined): string {
  const normalized = (runtimeOrProviderId ?? '').trim().toLowerCase()
  if (normalized === '' || normalized === 'codex' || normalized === 'codex-ssh' || normalized === 'openai') {
    return 'codex'
  }
  if (normalized === 'claude' || normalized === 'claude-code' || normalized.startsWith('claude-code')) {
    return 'claude-code'
  }
  if (normalized === 'agy' || normalized === 'antigravity' || normalized.startsWith('agy-')) {
    return 'agy'
  }
  if (normalized === 'aiden' || normalized === 'acp-aiden') {
    return 'aiden'
  }
  if (normalized === 'dsh' || normalized.startsWith('acp-dsh')) {
    return 'dsh'
  }
  return normalized
}

function stripTomlComment(line: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let index = 0; index < line.length; index++) {
    const ch = line[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && inDouble) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, index)
  }
  return line
}

function parseTomlStringValue(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length < 2) return undefined
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      return typeof parsed === 'string' ? parsed : undefined
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  return undefined
}

/** Parse Codex `~/.codex/config.toml` top-level execution defaults without mutating disk. */
export function parseCodexConfigTomlPolicy(source: string): RuntimeDefaultExecutionPolicy | undefined {
  let section = ''
  let sandboxMode: string | undefined
  let approvalPolicy: string | undefined
  let reviewer: string | undefined
  let workspaceNetworkAccess: boolean | undefined

  for (const rawLine of source.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim()
    if (!line) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim()
      continue
    }
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    const rawValue = line.slice(eqIndex + 1).trim()
    if (section === '') {
      if (key === 'sandbox_mode') sandboxMode = parseTomlStringValue(rawValue)
      else if (key === 'approval_policy') approvalPolicy = parseTomlStringValue(rawValue)
      else if (key === 'approvals_reviewer') reviewer = parseTomlStringValue(rawValue)
    } else if (section === 'sandbox_workspace_write' && key === 'network_access') {
      if (rawValue === 'true') workspaceNetworkAccess = true
      else if (rawValue === 'false') workspaceNetworkAccess = false
    }
  }

  if (sandboxMode === undefined && approvalPolicy === undefined && reviewer === undefined) {
    return undefined
  }
  const scope: RuntimeDefaultExecutionPolicy['scope'] = sandboxMode === 'read-only'
    ? 'read-only'
    : sandboxMode === 'danger-full-access'
    ? 'full-access'
    : 'workspace-write'
  const approval: RuntimeDefaultExecutionPolicy['approval'] = approvalPolicy === 'untrusted'
      || approvalPolicy === 'on-request'
      || approvalPolicy === 'on-failure'
      || approvalPolicy === 'never'
    ? approvalPolicy
    : scope === 'full-access'
    ? 'never'
    : 'on-request'
  const normalizedReviewer: RuntimeDefaultExecutionPolicy['reviewer'] = reviewer === 'auto_review'
    ? 'auto-review'
    : reviewer === 'guardian_subagent'
    ? 'guardian'
    : 'user'
  return {
    scope,
    approval,
    reviewer: normalizedReviewer,
    ...(scope === 'workspace-write' && workspaceNetworkAccess !== undefined
      ? { networkAccess: workspaceNetworkAccess }
      : {}),
  }
}

/** Map Claude Code `permissions.defaultMode` onto unified Codex execution policy fields. */
export function mapClaudeDefaultModeToExecutionPolicy(mode: unknown): RuntimeDefaultExecutionPolicy | undefined {
  if (typeof mode !== 'string') return undefined
  switch (mode.trim()) {
    case 'plan':
      return { scope: 'read-only', approval: 'on-request', reviewer: 'user' }
    case 'default':
      return { scope: 'workspace-write', approval: 'on-request', reviewer: 'user' }
    case 'acceptEdits':
    case 'auto':
      return { scope: 'workspace-write', approval: 'on-request', reviewer: 'auto-review' }
    case 'bypassPermissions':
    case 'dontAsk':
      return { scope: 'full-access', approval: 'never', reviewer: 'user' }
    default:
      return undefined
  }
}

/** Map Antigravity (AGY) settings JSON onto unified Codex execution policy fields. */
export function mapAgySettingsToExecutionPolicy(
  settings: Readonly<Record<string, unknown>>,
): RuntimeDefaultExecutionPolicy | undefined {
  const mode = [
    settings.permissionMode,
    settings.approvalPolicy,
    settings.terminalExecutionPolicy,
    settings.sandboxMode,
  ].find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim().toLowerCase()
  if (!mode) return undefined
  if (mode === 'off' || mode === 'read-only' || mode === 'readonly' || mode === 'plan') {
    return { scope: 'read-only', approval: 'on-request', reviewer: 'user' }
  }
  if (mode === 'auto' || mode === 'auto-review' || mode === 'acceptedits') {
    return { scope: 'workspace-write', approval: 'on-request', reviewer: 'auto-review' }
  }
  if (
    mode === 'turbo'
    || mode === 'always'
    || mode === 'eager'
    || mode === 'never'
    || mode === 'full-access'
    || mode === 'danger-full-access'
    || mode === 'bypasspermissions'
  ) {
    return { scope: 'full-access', approval: 'never', reviewer: 'user' }
  }
  if (mode === 'on-request' || mode === 'ask' || mode === 'workspace-write' || mode === 'default') {
    return { scope: 'workspace-write', approval: 'on-request', reviewer: 'user' }
  }
  return undefined
}

async function readTextBestEffort(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return undefined
  }
}

async function readJsonObjectBestEffort(filePath: string): Promise<Record<string, unknown> | undefined> {
  const raw = await readTextBestEffort(filePath)
  if (raw === undefined) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim()
  return envHome && envHome.length > 0 ? envHome : os.homedir()
}

export async function readCodexConfigDefaultPolicy(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeDefaultExecutionPolicy | undefined> {
  const codexHome = env.CODEX_HOME?.trim() || path.join(resolveHomeDir(env), '.codex')
  const raw = await readTextBestEffort(path.join(codexHome, 'config.toml'))
  return raw === undefined ? undefined : parseCodexConfigTomlPolicy(raw)
}

export async function readClaudeConfigDefaultPolicy(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeDefaultExecutionPolicy | undefined> {
  const home = resolveHomeDir(env)
  const candidates = [
    ...(env.CLAUDE_CODE_MANAGED_SETTINGS_PATH?.trim()
      ? [path.join(env.CLAUDE_CODE_MANAGED_SETTINGS_PATH.trim(), 'managed-settings.json')]
      : []),
    path.join(home, '.claude', 'settings.local.json'),
    path.join(home, '.claude', 'settings.json'),
  ]
  for (const candidate of candidates) {
    const parsed = await readJsonObjectBestEffort(candidate)
    const permissions = parsed?.permissions
    if (permissions && typeof permissions === 'object' && !Array.isArray(permissions)) {
      const mapped = mapClaudeDefaultModeToExecutionPolicy((permissions as Record<string, unknown>).defaultMode)
      if (mapped) return mapped
    }
  }
  return undefined
}

export async function readAgyConfigDefaultPolicy(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeDefaultExecutionPolicy | undefined> {
  const home = resolveHomeDir(env)
  const candidates = [
    path.join(home, '.gemini', 'antigravity', 'settings.json'),
    path.join(home, '.antigravity', 'settings.json'),
  ]
  for (const candidate of candidates) {
    const parsed = await readJsonObjectBestEffort(candidate)
    if (parsed) {
      const mapped = mapAgySettingsToExecutionPolicy(parsed)
      if (mapped) return mapped
    }
  }
  return undefined
}

/**
 * Read a runtime's real configured default execution policy (read-only),
 * always falling back to CordisX's concrete platform default (`workspace-write` + `on-request`).
 */
export async function readRuntimeDefaultExecutionPolicy(
  runtimeOrProviderId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeDefaultExecutionPolicy> {
  const runtimeKey = normalizeExecutionRuntimeKey(runtimeOrProviderId)
  if (runtimeKey === 'codex') {
    return (await readCodexConfigDefaultPolicy(env)) ?? PLATFORM_DEFAULT_EXECUTION_POLICY
  }
  if (runtimeKey === 'claude-code') {
    return (await readClaudeConfigDefaultPolicy(env)) ?? PLATFORM_DEFAULT_EXECUTION_POLICY
  }
  if (runtimeKey === 'agy') {
    return (await readAgyConfigDefaultPolicy(env)) ?? PLATFORM_DEFAULT_EXECUTION_POLICY
  }
  return PLATFORM_DEFAULT_EXECUTION_POLICY
}

export async function readAllRuntimeDefaultExecutionPolicies(
  runtimeIds: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Readonly<Record<string, RuntimeDefaultExecutionPolicy>>> {
  const keys = [
    ...new Set(['codex', 'claude-code', 'agy', 'aiden', 'dsh', ...runtimeIds.map(normalizeExecutionRuntimeKey)]),
  ]
  const entries = await Promise.all(
    keys.map(async key => [key, await readRuntimeDefaultExecutionPolicy(key, env)] as const),
  )
  return Object.fromEntries(entries)
}
