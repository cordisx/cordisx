import { createHash, randomUUID } from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { clearWorkspaceSkillsCache } from '../cli/workspace-skills.js'
import { normalizePluginActivation } from './plugin-activation.js'
import type { CordisXPluginActivationItemV1 } from '../plugin-lifecycle-contracts.js'

export const PLUGIN_SKILL_MARKER_FILE = '.cordisx-managed.json'
export const PLUGIN_SKILL_MARKER_CONTRACT = 'cordisx.plugin-skill-installation/v1'

export type PluginSkillStatus = 'installed' | 'disabled' | 'plugin-disabled' | 'conflict-user-owned'

export interface PluginSkillSnapshotItem {
  readonly key: string
  readonly pluginId: string
  readonly pluginName: string
  readonly pluginVersion: string
  readonly pluginEnabled: boolean
  readonly skillName: string
  readonly description: string
  readonly enabled: boolean
  readonly status: PluginSkillStatus
  readonly targetPath: string
  readonly updatedAt?: number
}

interface PluginSkillMarker {
  readonly contract: typeof PLUGIN_SKILL_MARKER_CONTRACT
  readonly schemaVersion: 1
  readonly managedBy: 'cordisx-plugin'
  readonly pluginId: string
  readonly skillName: string
  readonly contentDigest: `sha256:${string}`
}

interface PluginSkillPolicyEntry {
  readonly enabled: boolean
  readonly updatedAt: number
}

interface PluginSkillPolicyFile {
  readonly version: 1
  readonly skills: Record<string, PluginSkillPolicyEntry>
}

interface SkillSourceFile {
  readonly relativePath: string
  readonly absolutePath: string
  readonly content: Buffer
  readonly executable: boolean
}

interface DiscoveredPluginSkill {
  readonly key: string
  readonly pluginId: string
  readonly pluginName: string
  readonly pluginVersion: string
  readonly pluginEnabled: boolean
  readonly skillName: string
  readonly description: string
  readonly contentDigest: `sha256:${string}`
  readonly files: readonly SkillSourceFile[]
}

export class PluginSkillValidationError extends Error {
  readonly code = 'INVALID_PLUGIN_SKILL'
  constructor(message: string) {
    super(message)
    this.name = 'PluginSkillValidationError'
  }
}

export class PluginSkillNotFoundError extends Error {
  readonly code = 'PLUGIN_SKILL_NOT_FOUND'
  constructor(message: string) {
    super(message)
    this.name = 'PluginSkillNotFoundError'
  }
}

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const DIGEST_RE = /^sha256:([a-f0-9]{64})$/u
const MAX_SKILL_MD_BYTES = 16 * 1024
const MAX_MARKER_BYTES = 16 * 1024
const MAX_DESCRIPTION_LENGTH = 500
const INLINE_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu

const reconcileQueues = new Map<string, Promise<unknown>>()

function withTargetLock<T>(targetRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(targetRoot)
  const previous = reconcileQueues.get(key) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(fn)
  reconcileQueues.set(key, next)
  return next.finally(() => {
    if (reconcileQueues.get(key) === next) reconcileQueues.delete(key)
  })
}

function isValidIdentifier(value: string): boolean {
  return VALID_ID_RE.test(value) && !value.includes('..')
}

function activeActivationPath(homeDir: string, profileId: string): string {
  return path.join(homeDir, 'state', 'profiles', profileId, 'plugins', 'active.json')
}

function policyFilePath(homeDir: string): string {
  return path.join(homeDir, 'plugin-skills.json')
}

function skillsTargetRoot(userHomeDir: string): string {
  return path.join(userHomeDir, '.agents', 'skills')
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\(["\\])/gu, '$1').replace(/\\n/gu, ' ')
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/gu, "'")
    }
  }
  return trimmed
}

function sanitizeInline(raw: string, maxLength: number): string {
  const cleaned = raw.replace(INLINE_CONTROL_CHAR_RE, ' ').replace(/\s+/gu, ' ').trim()
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned
}

function parseFrontmatterDescription(raw: string): string {
  const source = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const openMatch = /^---[ \t]*\r?\n/u.exec(source)
  if (!openMatch) return ''
  const rest = source.slice(openMatch[0].length)
  const closeMatch = /\r?\n---[ \t]*(?:\r?\n|$)/u.exec(rest)
  if (!closeMatch) return ''
  const lines = rest.slice(0, closeMatch.index).split(/\r?\n/u)
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^description\s*:\s*(.*)$/u.exec(lines[i] ?? '')
    if (!match) continue
    const initial = (match[1] ?? '').trim()
    const isBlockScalar = /^[|>][-+]?$/u.test(initial)
    const parts: string[] = isBlockScalar ? [] : (initial ? [stripQuotes(initial)] : [])
    while (i + 1 < lines.length && /^[ \t]+\S/u.test(lines[i + 1] ?? '')) {
      i += 1
      parts.push((lines[i] ?? '').trim())
    }
    return sanitizeInline(parts.join(' '), MAX_DESCRIPTION_LENGTH)
  }
  return ''
}

async function readPluginSkillsPolicy(homeDir: string): Promise<PluginSkillPolicyFile> {
  const filePath = policyFilePath(homeDir)
  try {
    const text = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { version: 1, skills: {} }
    }
    const record = parsed as { version?: unknown; skills?: unknown }
    if (record.skills === null || typeof record.skills !== 'object' || Array.isArray(record.skills)) {
      return { version: 1, skills: {} }
    }
    const skills: Record<string, PluginSkillPolicyEntry> = {}
    for (const [key, value] of Object.entries(record.skills as Record<string, unknown>)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const entry = value as { enabled?: unknown; updatedAt?: unknown }
      if (typeof entry.enabled !== 'boolean') continue
      const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
        ? entry.updatedAt
        : 0
      skills[key] = { enabled: entry.enabled, updatedAt }
    }
    return { version: 1, skills }
  } catch {
    return { version: 1, skills: {} }
  }
}

async function writePluginSkillsPolicy(homeDir: string, policy: PluginSkillPolicyFile): Promise<void> {
  const filePath = policyFilePath(homeDir)
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = path.join(dir, `.plugin-skills.${process.pid}.${randomUUID()}.tmp`)
  const handle = await open(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
  let moved = false
  try {
    await handle.writeFile(`${JSON.stringify(policy, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(tempPath, filePath)
    moved = true
    if (process.platform !== 'win32') await chmod(filePath, 0o600)
  } finally {
    await handle.close().catch(() => undefined)
    if (!moved) await unlink(tempPath).catch(() => undefined)
  }
}

async function readInstalledPlugins(
  homeDir: string,
  profileId: string,
): Promise<{ readonly readable: boolean; readonly plugins: readonly CordisXPluginActivationItemV1[] }> {
  const filePath = activeActivationPath(homeDir, profileId)
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { readable: true, plugins: [] }
    }
    return { readable: false, plugins: [] }
  }
  try {
    const activation = normalizePluginActivation(JSON.parse(text) as unknown)
    return { readable: true, plugins: activation.plugins }
  } catch {
    return { readable: false, plugins: [] }
  }
}

async function readPluginDisplayName(stagedDir: string, fallbackId: string): Promise<string> {
  try {
    const parsed = JSON.parse(await readFile(path.join(stagedDir, 'runtime-manifest.json'), 'utf8')) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const name = (parsed as { name?: unknown }).name
      if (typeof name === 'string') {
        const cleaned = sanitizeInline(name, 120)
        if (cleaned) return cleaned
      }
    }
  } catch {
    // Fallback to plugin id when runtime-manifest.json is absent or unreadable.
  }
  return fallbackId
}

async function collectSkillFiles(rootDir: string, currentDir: string, acc: SkillSourceFile[]): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const absolutePath = path.join(currentDir, entry.name)
    const info = await lstat(absolutePath)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) {
      await collectSkillFiles(rootDir, absolutePath, acc)
    } else if (info.isFile()) {
      const relativePath = path.relative(rootDir, absolutePath).split(path.sep).join('/')
      const content = await readFile(absolutePath)
      const isScriptMjs = /^scripts\/.+\.mjs$/u.test(relativePath)
      acc.push({
        relativePath,
        absolutePath,
        content,
        executable: (info.mode & 0o111) !== 0 || isScriptMjs,
      })
    }
  }
}

async function readSkillSource(sourceDir: string): Promise<
  {
    readonly files: readonly SkillSourceFile[]
    readonly contentDigest: `sha256:${string}`
    readonly description: string
  } | null
> {
  const skillMdPath = path.join(sourceDir, 'SKILL.md')
  let skillMdStat
  try {
    skillMdStat = await lstat(skillMdPath)
  } catch {
    return null
  }
  if (!skillMdStat.isFile() || skillMdStat.isSymbolicLink()) return null
  const skillMdRaw = (await readFile(skillMdPath)).subarray(0, MAX_SKILL_MD_BYTES).toString('utf8')
  const description = parseFrontmatterDescription(skillMdRaw)

  const files: SkillSourceFile[] = []
  await collectSkillFiles(sourceDir, sourceDir, files)
  files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))

  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file.relativePath, 'utf8')
    hash.update('\0')
    hash.update(String(file.content.byteLength), 'utf8')
    hash.update('\0')
    hash.update(file.content)
    hash.update('\0')
  }
  return {
    files,
    contentDigest: `sha256:${hash.digest('hex')}`,
    description,
  }
}

async function discoverInstalledPluginSkills(
  homeDir: string,
  plugins: readonly CordisXPluginActivationItemV1[],
): Promise<readonly DiscoveredPluginSkill[]> {
  const discovered: DiscoveredPluginSkill[] = []
  for (const plugin of plugins) {
    const match = DIGEST_RE.exec(plugin.digest)
    if (!match?.[1]) continue
    const stagedDir = path.join(homeDir, 'packages', 'sha256', match[1])
    const skillsDir = path.join(stagedDir, 'skills')
    let entries
    try {
      const info = await lstat(skillsDir)
      if (!info.isDirectory() || info.isSymbolicLink()) continue
      entries = await readdir(skillsDir, { withFileTypes: true })
    } catch {
      continue
    }
    const pluginName = await readPluginDisplayName(stagedDir, plugin.id)
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !isValidIdentifier(entry.name)) continue
      const sourceDir = path.join(skillsDir, entry.name)
      let dirStat
      try {
        dirStat = await lstat(sourceDir)
      } catch {
        continue
      }
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue
      const source = await readSkillSource(sourceDir)
      if (!source) continue
      discovered.push({
        key: `${plugin.id}:${entry.name}`,
        pluginId: plugin.id,
        pluginName,
        pluginVersion: plugin.version,
        pluginEnabled: plugin.enabled,
        skillName: entry.name,
        description: source.description,
        contentDigest: source.contentDigest,
        files: source.files,
      })
    }
  }
  discovered.sort((a, b) =>
    a.pluginName.localeCompare(b.pluginName, 'en')
    || a.skillName.localeCompare(b.skillName, 'en')
    || a.key.localeCompare(b.key, 'en')
  )
  return discovered
}

async function readManagedMarker(targetDir: string): Promise<Partial<PluginSkillMarker> | null> {
  const markerPath = path.join(targetDir, PLUGIN_SKILL_MARKER_FILE)
  let info
  try {
    info = await lstat(markerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    return null
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_MARKER_BYTES) return null
  try {
    const parsed = JSON.parse(await readFile(markerPath, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Partial<PluginSkillMarker>
  } catch {
    return null
  }
}

function markerMatchesPluginSkill(
  marker: Partial<PluginSkillMarker> | null,
  pluginId: string,
  skillName: string,
): marker is PluginSkillMarker {
  return Boolean(
    marker
      && marker.managedBy === 'cordisx-plugin'
      && marker.pluginId === pluginId
      && marker.skillName === skillName,
  )
}

async function stageSkillDirectory(
  targetRoot: string,
  skill: DiscoveredPluginSkill,
): Promise<string> {
  await mkdir(targetRoot, { recursive: true })
  const stageDir = await mkdtemp(path.join(targetRoot, `.cordisx-stage-${skill.skillName}-`))
  try {
    for (const file of skill.files) {
      const destPath = path.join(stageDir, file.relativePath)
      await mkdir(path.dirname(destPath), { recursive: true })
      await copyFile(file.absolutePath, destPath)
      await chmod(destPath, file.executable ? 0o755 : 0o644)
    }
    const marker: PluginSkillMarker = {
      contract: PLUGIN_SKILL_MARKER_CONTRACT,
      schemaVersion: 1,
      managedBy: 'cordisx-plugin',
      pluginId: skill.pluginId,
      skillName: skill.skillName,
      contentDigest: skill.contentDigest,
    }
    await writeFile(
      path.join(stageDir, PLUGIN_SKILL_MARKER_FILE),
      `${JSON.stringify(marker, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o644 },
    )
    return stageDir
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function swapDirectoryAtomic(targetRoot: string, stageDir: string, targetPath: string): Promise<void> {
  const backupPath = path.join(targetRoot, `.cordisx-backup-${randomUUID()}`)
  await rename(targetPath, backupPath)
  try {
    await rename(stageDir, targetPath)
  } catch (error) {
    await rename(backupPath, targetPath).catch(() => undefined)
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  await rm(backupPath, { recursive: true, force: true }).catch(() => undefined)
}

async function targetEntryKind(targetPath: string): Promise<'missing' | 'dir' | 'other'> {
  try {
    const info = await lstat(targetPath)
    if (info.isSymbolicLink() || !info.isDirectory()) return 'other'
    return 'dir'
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing'
    return 'other'
  }
}

export async function reconcilePluginSkills(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly userHomeDir: string
}): Promise<readonly PluginSkillSnapshotItem[]> {
  const targetRoot = skillsTargetRoot(input.userHomeDir)
  return await withTargetLock(targetRoot, async () => {
    const [{ readable, plugins }, policy] = await Promise.all([
      readInstalledPlugins(input.homeDir, input.profileId),
      readPluginSkillsPolicy(input.homeDir),
    ])
    const discovered = await discoverInstalledPluginSkills(input.homeDir, plugins)
    const discoveredKeys = new Set(discovered.map(item => item.key))
    const items: PluginSkillSnapshotItem[] = []
    let mutated = false

    for (const skill of discovered) {
      const pref = policy.skills[skill.key]
      const prefEnabled = pref?.enabled ?? true
      const targetPath = path.join(targetRoot, skill.skillName)
      const entryKind = await targetEntryKind(targetPath)
      const existingMarker = entryKind === 'dir' ? await readManagedMarker(targetPath) : null
      const ownedByUs = entryKind === 'dir' && markerMatchesPluginSkill(existingMarker, skill.pluginId, skill.skillName)

      let status: PluginSkillStatus
      if (skill.pluginEnabled && prefEnabled) {
        if (entryKind === 'missing') {
          const stageDir = await stageSkillDirectory(targetRoot, skill)
          try {
            await rename(stageDir, targetPath)
          } catch (error) {
            await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
            throw error
          }
          mutated = true
          status = 'installed'
        } else if (ownedByUs) {
          if (existingMarker.contentDigest !== skill.contentDigest) {
            const stageDir = await stageSkillDirectory(targetRoot, skill)
            await swapDirectoryAtomic(targetRoot, stageDir, targetPath)
            mutated = true
          }
          status = 'installed'
        } else {
          status = 'conflict-user-owned'
        }
      } else {
        if (ownedByUs) {
          await rm(targetPath, { recursive: true, force: true })
          mutated = true
        }
        status = !skill.pluginEnabled ? 'plugin-disabled' : 'disabled'
      }

      items.push(Object.freeze({
        key: skill.key,
        pluginId: skill.pluginId,
        pluginName: skill.pluginName,
        pluginVersion: skill.pluginVersion,
        pluginEnabled: skill.pluginEnabled,
        skillName: skill.skillName,
        description: skill.description,
        enabled: prefEnabled,
        status,
        targetPath,
        ...(pref && pref.updatedAt > 0 ? { updatedAt: pref.updatedAt } : {}),
      }))
    }

    if (readable) {
      let existingEntries: Dirent[]
      try {
        existingEntries = await readdir(targetRoot, { withFileTypes: true })
      } catch {
        existingEntries = []
      }
      for (const entry of existingEntries) {
        if (entry.name.startsWith('.')) continue
        const candidatePath = path.join(targetRoot, entry.name)
        const kind = await targetEntryKind(candidatePath)
        if (kind !== 'dir') continue
        const marker = await readManagedMarker(candidatePath)
        if (
          marker
          && marker.managedBy === 'cordisx-plugin'
          && typeof marker.pluginId === 'string'
          && typeof marker.skillName === 'string'
          && !discoveredKeys.has(`${marker.pluginId}:${marker.skillName}`)
        ) {
          await rm(candidatePath, { recursive: true, force: true })
          mutated = true
        }
      }
    }

    if (mutated) {
      clearWorkspaceSkillsCache()
    }
    return items
  })
}

export async function setPluginSkillEnabled(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly userHomeDir: string
  readonly pluginId: string
  readonly skillName: string
  readonly enabled: boolean
}): Promise<{ readonly skill: PluginSkillSnapshotItem; readonly skills: readonly PluginSkillSnapshotItem[] }> {
  if (!isValidIdentifier(input.pluginId) || !isValidIdentifier(input.skillName)) {
    throw new PluginSkillValidationError('Invalid pluginId or skillName.')
  }
  if (typeof input.enabled !== 'boolean') {
    throw new PluginSkillValidationError('Field "enabled" must be a boolean.')
  }
  const key = `${input.pluginId}:${input.skillName}`
  const previousPolicy = await readPluginSkillsPolicy(input.homeDir)
  const hadPrevious = Object.prototype.hasOwnProperty.call(previousPolicy.skills, key)
  const previousEntry = previousPolicy.skills[key]

  const nextSkills: Record<string, PluginSkillPolicyEntry> = {
    ...previousPolicy.skills,
    [key]: { enabled: input.enabled, updatedAt: Date.now() },
  }
  await writePluginSkillsPolicy(input.homeDir, { version: 1, skills: nextSkills })

  const skills = await reconcilePluginSkills({
    homeDir: input.homeDir,
    profileId: input.profileId,
    userHomeDir: input.userHomeDir,
  })
  const skill = skills.find(item => item.key === key)
  if (!skill) {
    // Avoid leaving stale policy entries for nonexistent plugin skills.
    const rollbackSkills: Record<string, PluginSkillPolicyEntry> = { ...previousPolicy.skills }
    if (hadPrevious && previousEntry) {
      rollbackSkills[key] = previousEntry
    } else {
      delete rollbackSkills[key]
    }
    await writePluginSkillsPolicy(input.homeDir, { version: 1, skills: rollbackSkills })
    throw new PluginSkillNotFoundError(`Plugin skill not found: ${key}`)
  }
  return { skill, skills }
}

/** Attach a non-blocking plugin-skill reconcile hook after lifecycle commits complete. */
export function createPluginSkillReconcileHook(
  homeDir: string,
  profileId: string,
  userHomeDir: string,
  runtime: { commit: (transactionId: string) => Promise<void> },
): () => void {
  const schedule = (): void => {
    void reconcilePluginSkills({ homeDir, profileId, userHomeDir }).catch(() => undefined)
  }
  const originalCommit = runtime.commit.bind(runtime)
  runtime.commit = async (transactionId: string): Promise<void> => {
    await originalCommit(transactionId)
    schedule()
  }
  return schedule
}
