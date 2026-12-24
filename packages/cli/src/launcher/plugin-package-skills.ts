import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { ManagedServicePackageResource } from './managed-service-package-resources.js'

export interface PluginPackageSkillFile {
  readonly path: `./skills/${string}`
  readonly executable: boolean
  readonly contents: Uint8Array
}

const SKILL_DIR_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const SCRIPT_MJS_PATH = /^\.\/skills\/[^/]+\/scripts\/.+\.mjs$/u
const MAX_SKILL_FILES = 128
const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
}

async function walkSkillDirectory(
  root: string,
  currentDir: string,
  excludePaths: ReadonlySet<string>,
  acc: PluginPackageSkillFile[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const unresolved = path.join(currentDir, entry.name)
    if (!within(root, unresolved)) {
      throw new Error(`plugin skill entry escapes package root: ${entry.name}`)
    }
    const info = await lstat(unresolved)
    if (info.isSymbolicLink()) {
      throw new Error(`plugin skill entry must not be a symbolic link: ${entry.name}`)
    }
    const resolved = await realpath(unresolved)
    if (!within(root, resolved)) {
      throw new Error(`plugin skill entry resolves outside package root: ${entry.name}`)
    }
    if (info.isDirectory()) {
      await walkSkillDirectory(root, resolved, excludePaths, acc)
      continue
    }
    if (!info.isFile()) {
      throw new Error(`plugin skill entry must be a regular file: ${entry.name}`)
    }
    const relative = `./${path.relative(root, resolved).split(path.sep).join('/')}` as `./skills/${string}`
    if (excludePaths.has(relative)) continue
    if (acc.length >= MAX_SKILL_FILES) {
      throw new Error(`plugin skills exceed maximum file count of ${MAX_SKILL_FILES}`)
    }
    if (info.size > MAX_SKILL_FILE_BYTES) {
      throw new Error(`plugin skill file exceeds ${MAX_SKILL_FILE_BYTES} bytes: ${relative}`)
    }
    const contents = await readFile(resolved)
    const executable = (info.mode & 0o111) !== 0 || SCRIPT_MJS_PATH.test(relative)
    acc.push(Object.freeze({ path: relative, executable, contents }))
  }
}

export async function collectPluginPackageSkillFiles(
  root: string,
  excludePaths: ReadonlySet<string> = new Set(),
): Promise<readonly PluginPackageSkillFile[]> {
  const resolvedRoot = await realpath(root)
  const skillsRoot = path.join(resolvedRoot, 'skills')
  let rootInfo
  try {
    rootInfo = await lstat(skillsRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('plugin skills root must be a real directory')
  }
  const entries = await readdir(skillsRoot, { withFileTypes: true })
  const collected: PluginPackageSkillFile[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !SKILL_DIR_NAME.test(entry.name)) continue
    const skillDir = path.join(skillsRoot, entry.name)
    const dirInfo = await lstat(skillDir)
    if (dirInfo.isSymbolicLink()) {
      throw new Error(`plugin skill directory must not be a symbolic link: ${entry.name}`)
    }
    if (!dirInfo.isDirectory()) continue
    const skillMdPath = path.join(skillDir, 'SKILL.md')
    let skillMdInfo
    try {
      skillMdInfo = await lstat(skillMdPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (skillMdInfo.isSymbolicLink() || !skillMdInfo.isFile()) {
      throw new Error(`plugin skill SKILL.md must be a regular non-symlink file: ${entry.name}`)
    }
    await walkSkillDirectory(resolvedRoot, skillDir, excludePaths, collected)
  }
  collected.sort((left, right) => left.path.localeCompare(right.path))
  return collected
}

export async function readStoredPluginSkillFiles(
  directory: string,
  managedServiceResources: readonly ManagedServicePackageResource[] = [],
): Promise<readonly PluginPackageSkillFile[]> {
  const managedPaths = new Set(managedServiceResources.map(resource => resource.path))
  return await collectPluginPackageSkillFiles(directory, managedPaths)
}

export function collectPluginSkillDirectories(
  skillFiles: readonly PluginPackageSkillFile[],
): ReadonlySet<string> {
  const directories = new Set<string>()
  if (skillFiles.length === 0) return directories
  directories.add('skills')
  for (const file of skillFiles) {
    let parent = path.posix.dirname(file.path.slice(2))
    while (parent !== '.' && parent !== '/') {
      directories.add(parent)
      parent = path.posix.dirname(parent)
    }
  }
  return directories
}
