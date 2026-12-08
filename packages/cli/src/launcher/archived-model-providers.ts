import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parse } from 'smol-toml'

export interface ModelHubCandidate {
  readonly providerId: string
  readonly title?: string | undefined
  readonly baseUrl?: string | undefined
}

/**
 * Matches only the retired ByteDance ModelHub (Native Direct) endpoint
 * (`https://aidp.bytedance.net/api/modelhub/*`) or its exact legacy preset
 * title, leaving generic `modelhub` test fixtures on other hosts untouched.
 */
export function isDeprecatedModelHubNativeDirect(input: ModelHubCandidate): boolean {
  const id = input.providerId.trim().toLowerCase()
  if (input.baseUrl !== undefined) {
    try {
      const url = new URL(input.baseUrl)
      if (url.hostname.toLowerCase() === 'aidp.bytedance.net' && url.pathname.startsWith('/api/modelhub')) {
        return true
      }
    } catch { /* fall through to title check */ }
  }
  return id === 'modelhub'
    && input.title?.trim() === 'ModelHub (Native Direct)'
    && (input.baseUrl === undefined || input.baseUrl.toLowerCase().includes('aidp.bytedance.net'))
}

function tablePathOfHeader(line: string): readonly string[] | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return undefined
  const close = trimmed.indexOf(']')
  if (close < 0) return undefined
  const after = trimmed.slice(close + 1).trim()
  if (after !== '' && !after.startsWith('#')) return undefined
  const inner = trimmed.slice(1, close).trim()
  if (inner === '') return undefined
  const parts: string[] = []
  let index = 0
  while (index < inner.length) {
    while (index < inner.length && /\s/u.test(inner[index]!)) index++
    if (index >= inner.length) break
    if (inner[index] === '"' || inner[index] === "'") {
      const quote = inner[index]!
      index++
      let segment = ''
      while (index < inner.length && inner[index] !== quote) {
        if (quote === '"' && inner[index] === '\\' && index + 1 < inner.length) {
          index++
          segment += inner[index]!
        } else {
          segment += inner[index]!
        }
        index++
      }
      index++
      parts.push(segment)
    } else {
      const start = index
      while (index < inner.length && inner[index] !== '.' && !/\s/u.test(inner[index]!)) index++
      parts.push(inner.slice(start, index))
    }
    while (index < inner.length && /\s/u.test(inner[index]!)) index++
    if (inner[index] === '.') index++
  }
  return parts.length > 0 ? parts : undefined
}

/**
 * Removes `[model_providers.<providerId>]` (and any nested sub-tables) from
 * `config.toml` only when `model_provider` does not actively select it.
 */
export function stripCodexProviderTable(rawToml: string, providerId: string): {
  readonly changed: boolean
  readonly content: string
} {
  try {
    const parsed = parse(rawToml) as Record<string, unknown>
    if (parsed.model_provider === providerId) return { changed: false, content: rawToml }
  } catch {
    return { changed: false, content: rawToml }
  }
  const lines = rawToml.split(/(?<=\n)/u)
  const kept: string[] = []
  let skipping = false
  let changed = false
  for (const line of lines) {
    const tablePath = tablePathOfHeader(line)
    if (tablePath !== undefined) {
      skipping = tablePath[0] === 'model_providers' && tablePath[1] === providerId
      if (skipping) changed = true
    }
    if (!skipping) kept.push(line)
  }
  if (!changed) return { changed: false, content: rawToml }
  return { changed: true, content: kept.join('').replace(/\n{3,}/gu, '\n\n') }
}

export async function archiveDeprecatedModelHubRecord(input: {
  readonly cordisxHome: string
  readonly providerId: string
  readonly title?: string | undefined
  readonly baseUrl?: string | undefined
  readonly wireApi?: string | undefined
  readonly envKey?: string | undefined
  readonly catalogPath?: string | undefined
  readonly codexHome?: string | undefined
  readonly archiveCodexToml?: boolean | undefined
}): Promise<{ readonly backupPath: string; readonly tomlUpdated: boolean }> {
  const backupDir = path.join(input.cordisxHome, 'backups', 'archived-model-providers')
  await mkdir(backupDir, { recursive: true, mode: 0o700 })
  const safeId = input.providerId.replace(/[^a-zA-Z0-9._-]/gu, '_')
  const backupPath = path.join(backupDir, `${safeId}.json`)
  const exists = await stat(backupPath).then(() => true, () => false)
  if (!exists) {
    const record = {
      schemaVersion: 1,
      archivedAt: new Date().toISOString(),
      reason: 'deprecated-modelhub-native-direct',
      providerId: input.providerId,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
      ...(input.wireApi === undefined ? {} : { wireApi: input.wireApi }),
      ...(input.envKey === undefined ? {} : { envKey: input.envKey }),
      ...(input.catalogPath === undefined ? {} : { catalogPath: input.catalogPath }),
    }
    await writeFile(backupPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  }
  let tomlUpdated = false
  if (input.archiveCodexToml && input.codexHome) {
    const tomlPath = path.join(input.codexHome, 'config.toml')
    try {
      const raw = await readFile(tomlPath, 'utf8')
      const stripped = stripCodexProviderTable(raw, input.providerId)
      if (stripped.changed) {
        await writeFile(tomlPath, stripped.content, { mode: 0o600 })
        tomlUpdated = true
      }
    } catch { /* non-fatal if config.toml is read-only or absent */ }
  }
  return { backupPath, tomlUpdated }
}
