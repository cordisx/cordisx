import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const names = ['cordisx', 'cordisx-docs', 'cordisx-qa', 'cordisx-plugin-development', 'cordisx-feedback']
export const channelSkillTool = {
  name: 'cordisx_skill_read',
  description:
    'Read a bundled CordisX Skill or one of its Markdown references. Use the smallest relevant guide; no installation or configuration change is made.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      skill: { enum: names },
      path: { type: 'string', description: 'Relative Markdown path within the selected Skill; defaults to SKILL.md.' },
    },
    required: ['skill'],
  },
}

/** Read only release-owned Markdown files, not arbitrary files or symlink targets. */
export async function readChannelSkill(input) {
  if (
    !input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['skill', 'path'].includes(key)) || !names.includes(input.skill)
  ) {
    throw new Error('SKILL_UNAVAILABLE')
  }
  const relative = input.path ?? 'SKILL.md'
  if (
    typeof relative !== 'string' || !relative.endsWith('.md')
    || !/^[a-zA-Z0-9._/-]{1,256}$/u.test(relative) || relative.startsWith('/')
    || relative.split('/').some(part => !part || part === '.' || part === '..')
  ) throw new Error('SKILL_UNAVAILABLE')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [path.resolve(here, '../../skills'), path.resolve(here, '../../../../skills')]
  for (const root of candidates) {
    try {
      const bundleRoot = await realpath(root)
      const skillRoot = await realpath(path.join(bundleRoot, input.skill))
      const file = await realpath(path.join(skillRoot, relative))
      const info = await stat(file)
      if (
        !skillRoot.startsWith(bundleRoot + path.sep) || !file.startsWith(skillRoot + path.sep)
        || !info.isFile() || info.size > 262_144
      ) {
        throw new Error('SKILL_UNAVAILABLE')
      }
      return await readFile(file, 'utf8')
    } catch {
      // Development and installed packages use different release-owned roots.
    }
  }
  throw new Error('SKILL_UNAVAILABLE')
}
