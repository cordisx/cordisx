import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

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
  if (!trimmed.startsWith('[')) return undefined
  const arrayTable = trimmed.startsWith('[[')
  const openLen = arrayTable ? 2 : 1
  const closeToken = arrayTable ? ']]' : ']'
  const close = trimmed.indexOf(closeToken, openLen)
  if (close < 0) return undefined
  const after = trimmed.slice(close + closeToken.length).trim()
  if (after !== '' && !after.startsWith('#')) return undefined
  const inner = trimmed.slice(openLen, close).trim()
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
 * Extracts `[model_providers.<providerId>]` and any nested sub-tables (such as
 * `[model_providers.<providerId>.http_headers]`) verbatim without modifying the
 * source `config.toml`.
 */
export function extractCodexProviderTableRawToml(rawToml: string, providerId: string): string | undefined {
  const lines = rawToml.split(/(?<=\n)/u)
  const captured: string[] = []
  let capturing = false
  for (const line of lines) {
    const tablePath = tablePathOfHeader(line)
    if (tablePath !== undefined) {
      capturing = tablePath[0] === 'model_providers' && tablePath[1] === providerId
    }
    if (capturing) captured.push(line)
  }
  if (captured.length === 0) return undefined
  return captured.join('').trimEnd()
}

/**
 * Writes an atomic `0600` archival record under `<cordisxHome>/backups/archived-model-providers/`.
 * Never writes to or mutates the user's `~/.codex/config.toml`; deprecated ModelHub
 * entries are hidden from projections and selectors via read-only filtering.
 */
export async function archiveDeprecatedModelHubRecord(input: {
  readonly cordisxHome: string
  readonly providerId: string
  readonly title?: string | undefined
  readonly baseUrl?: string | undefined
  readonly wireApi?: string | undefined
  readonly envKey?: string | undefined
  readonly catalogPath?: string | undefined
  readonly rawToml?: string | undefined
}): Promise<{ readonly backupPath: string }> {
  const backupDir = path.join(input.cordisxHome, 'backups', 'archived-model-providers')
  await mkdir(backupDir, { recursive: true, mode: 0o700 })
  const safeId = input.providerId.replace(/[^a-zA-Z0-9._-]/gu, '_')
  const backupPath = path.join(backupDir, `${safeId}.json`)
  const exists = await stat(backupPath).then(() => true, () => false)
  if (!exists) {
    const rawTomlTable = input.rawToml === undefined
      ? undefined
      : extractCodexProviderTableRawToml(input.rawToml, input.providerId)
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
      ...(rawTomlTable === undefined ? {} : { rawTomlTable }),
    }
    const tempPath = path.join(backupDir, `.${safeId}.${process.pid}.${randomUUID()}.tmp`)
    try {
      await writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      await chmod(tempPath, 0o600)
      await rename(tempPath, backupPath)
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }
  }
  return { backupPath }
}
