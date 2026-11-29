import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { collectSkillFiles, digestSkillFiles } from './builtin-skill.js'
import { readAgentToolResources } from './plugin-agent-tool-resources.js'

type PackagedAgentTools = {
  readonly contract: 'cordisx.packaged-agent-tools/v1'
  readonly skillId: string
  readonly commandId: string
  readonly command: string
  readonly files: readonly { readonly path: string; readonly content: string }[]
}

const idPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const maxBytes = 6 * 1024 * 1024

function parse(text: string): PackagedAgentTools {
  if (Buffer.byteLength(text) > maxBytes) throw new Error('packaged agent tools exceed the size limit')
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid packaged agent tools')
  const item = value as Record<string, unknown>
  if (
    Object.keys(item).some(key => !['contract', 'skillId', 'commandId', 'command', 'files'].includes(key))
    || item.contract !== 'cordisx.packaged-agent-tools/v1'
    || typeof item.skillId !== 'string' || !idPattern.test(item.skillId)
    || typeof item.commandId !== 'string' || !idPattern.test(item.commandId)
    || typeof item.command !== 'string' || Buffer.byteLength(item.command) > 4 * 1024 * 1024
    || !Array.isArray(item.files) || item.files.length === 0 || item.files.length > 256
  ) throw new Error('invalid packaged agent tools')
  const files = item.files.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid packaged agent tool file')
    const file = value as Record<string, unknown>
    if (
      Object.keys(file).length !== 2 || typeof file.path !== 'string' || file.path.length > 1024
      || /[\\\u0000-\u001f\u007f]/u.test(file.path)
      || file.path.split('/').some(part => part === '' || part === '.' || part === '..')
      || typeof file.content !== 'string'
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(file.content)
    ) throw new Error('invalid packaged agent tool file')
    return { path: file.path, content: file.content }
  })
  if (
    !files.some(file => file.path === 'SKILL.md') || new Set(files.map(file => file.path)).size !== files.length
    || files.reduce((total, file) => total + Buffer.from(file.content, 'base64').length, 0) > 1024 * 1024
  ) throw new Error('invalid packaged agent tool files')
  return {
    contract: 'cordisx.packaged-agent-tools/v1',
    skillId: item.skillId,
    commandId: item.commandId,
    command: item.command,
    files,
  }
}

/** Capture the validated Skill and bundle the declared command into the immutable package. */
export async function buildAgentToolPackage(entry: string): Promise<string | undefined> {
  const resources = await readAgentToolResources(entry)
  if (resources === undefined) return undefined
  const skill = resources.skills[0]!
  const command = resources.commands[0]!
  const files = await collectSkillFiles(path.resolve(resources.root, skill.path), false)
  const clientJs = fileURLToPath(new URL('../agent-tools.js', import.meta.url))
  const client = await lstat(clientJs).then(() => clientJs).catch(() => clientJs.replace(/\.js$/, '.ts'))
  const output = await build({
    entryPoints: [path.resolve(resources.root, command.entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    alias: { 'cordisx/agent-tools': client },
    legalComments: 'none',
    minify: true,
    write: false,
    logLevel: 'silent',
  })
  const source = output.outputFiles?.[0]?.text
  if (source === undefined) throw new Error('agent tool command build failed')
  const result = JSON.stringify({
    contract: 'cordisx.packaged-agent-tools/v1',
    skillId: skill.id,
    commandId: command.id,
    command: source,
    files: files.map(file => ({ path: file.relativePath, content: file.content.toString('base64') })),
  })
  parse(result)
  return result
}

/** Called only on the bytes already authenticated by the staged package digest. */
export async function deployPackagedAgentTools(text: string, commandId: string, destination: string) {
  const item = parse(text)
  if (item.commandId !== commandId) throw new Error('agent tool was not declared')
  const skillRoot = path.join(destination, 'skill')
  await mkdir(skillRoot, { recursive: true, mode: 0o700 })
  const files = item.files.map(file => ({
    relativePath: file.path,
    absolutePath: path.join(skillRoot, file.path),
    content: Buffer.from(file.content, 'base64'),
  }))
  for (const file of files) {
    await mkdir(path.dirname(file.absolutePath), { recursive: true, mode: 0o700 })
    await writeFile(file.absolutePath, file.content, { flag: 'wx', mode: 0o600 })
  }
  const commandPath = path.join(destination, 'command.mjs')
  await writeFile(commandPath, item.command, { flag: 'wx', mode: 0o600 })
  const skillPath = path.join(skillRoot, 'SKILL.md')
  return {
    skill: { id: item.skillId, path: skillPath, content: await readFile(skillPath, 'utf8') },
    commandPath,
    digest: digestSkillFiles(files),
  }
}
