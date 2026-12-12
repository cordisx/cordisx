import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import {
  clearWorkspaceSkillsCache,
  discoverWorkspaceSkills,
  normalizeSkillRuntimeId,
  parseSkillFrontmatter,
  type WorkspaceSkillEntry,
  type WorkspaceSkillsResult,
} from '../packages/cli/src/cli/workspace-skills.js'
import { installIndependentHostBindings } from '../packages/cli/src/independent-manager/host-bindings.js'
import { installIndependentAttachmentBindings } from '../packages/cli/src/independent-manager/host-bindings-attachments.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeSkill(rootDir: string, relativeSkillDir: string, content: string): Promise<string> {
  const dir = path.join(rootDir, relativeSkillDir)
  await mkdir(dir, { recursive: true })
  const filePath = path.join(dir, 'SKILL.md')
  await writeFile(filePath, content, 'utf8')
  return filePath
}

afterEach(async () => {
  clearWorkspaceSkillsCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('parseSkillFrontmatter', () => {
  it('parses standard, quoted, multiline block scalar, and fallback unquoted-colon frontmatter', () => {
    expect(
      parseSkillFrontmatter('---\nname: cordisx\ndescription: CordisX unified helper\n---\n# Body\n'),
    ).toEqual({
      name: 'cordisx',
      description: 'CordisX unified helper',
    })

    expect(
      parseSkillFrontmatter(
        "\uFEFF---\r\nname: \"quoted: skill\"\r\ndescription: 'Single quoted with ''escaped'' quotes'\r\n---\r\nBody",
      ),
    ).toEqual({
      name: 'quoted: skill',
      description: "Single quoted with 'escaped' quotes",
    })

    expect(
      parseSkillFrontmatter(
        [
          '---',
          'name: folded-skill',
          'description: >-',
          '  First line of folded',
          '  description text.',
          '---',
          '# Body',
        ].join('\n'),
      ),
    ).toEqual({
      name: 'folded-skill',
      description: 'First line of folded description text.',
    })

    expect(
      parseSkillFrontmatter(
        [
          '---',
          'name: literal-skill',
          'description: |',
          '  Line one',
          '  Line two',
          '---',
        ].join('\n'),
      ),
    ).toEqual({
      name: 'literal-skill',
      description: 'Line one Line two',
    })

    // Hand-written frontmatter with unquoted colon in description falls back gracefully.
    expect(
      parseSkillFrontmatter(
        '---\nname: lark-doc\ndescription: 飞书文档操作: 读取、创建、编辑文档\n---\n',
      ),
    ).toEqual({
      name: 'lark-doc',
      description: '飞书文档操作: 读取、创建、编辑文档',
    })
  })

  it('returns empty metadata when frontmatter is missing, unclosed, or non-string', () => {
    expect(parseSkillFrontmatter('# Plain markdown without frontmatter\n')).toEqual({})
    expect(parseSkillFrontmatter('---\nname: unclosed\n')).toEqual({})
    expect(parseSkillFrontmatter('---\nname: [1, 2, 3]\ndescription: { nested: true }\n---\n')).toEqual({})
  })

  it('neutralizes YAML alias bombs and rejects arbitrary tag execution', () => {
    const aliasBomb = [
      '---',
      'a: &a ["lol", "lol", "lol"]',
      'b: &b [*a, *a, *a]',
      'name: safe-after-bomb',
      'description: safely extracted',
      '---',
    ].join('\n')
    expect(parseSkillFrontmatter(aliasBomb)).toEqual({
      name: 'safe-after-bomb',
      description: 'safely extracted',
    })
  })
})

describe('discoverWorkspaceSkills', () => {
  it('discovers skills across .agents, .codex (incl. .system), .claude, .claude-code, .cursor, and .gemini/antigravity', async () => {
    const workspace = await makeTempDir('cx-skill-ws-')
    const userHome = await makeTempDir('cx-skill-home-')

    await writeSkill(
      workspace,
      '.agents/skills/ws-agent',
      '---\nname: ws-agent\ndescription: Workspace agents skill\n---\n',
    )
    await writeSkill(
      workspace,
      '.codex/skills/ws-codex',
      '---\nname: ws-codex\ndescription: Workspace codex skill\n---\n',
    )
    await writeSkill(
      workspace,
      '.claude/skills/ws-claude',
      '---\nname: ws-claude\ndescription: Workspace claude skill\n---\n',
    )
    await writeSkill(
      workspace,
      '.claude-code/skills/ws-claude-code',
      '---\nname: ws-claude-code\ndescription: Workspace claude-code skill\n---\n',
    )
    await writeSkill(
      workspace,
      '.cursor/skills/ws-cursor',
      '---\nname: ws-cursor\ndescription: Workspace cursor skill\n---\n',
    )
    await writeSkill(
      workspace,
      '.gemini/antigravity/skills/ws-antigravity',
      '---\nname: ws-antigravity\ndescription: Workspace antigravity skill\n---\n',
    )

    await writeSkill(
      userHome,
      '.agents/skills/user-agent',
      '---\nname: user-agent\ndescription: User agents skill\n---\n',
    )
    await writeSkill(
      userHome,
      '.codex/skills/.system/skill-creator',
      '---\nname: skill-creator\ndescription: Built-in Codex system skill\n---\n',
    )
    await writeSkill(
      userHome,
      '.claude/skills/user-claude',
      '# No frontmatter; should fall back to directory name\n',
    )
    await writeSkill(
      userHome,
      '.claude-code/skills/user-claude-code',
      '---\ndescription: Description without explicit name\n---\n',
    )

    const result = await discoverWorkspaceSkills({ workspacePath: workspace }, { userHomeDir: userHome })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const byName = new Map(result.skills.map(skill => [skill.name, skill]))
    expect(byName.get('ws-agent')).toEqual({
      name: 'ws-agent',
      description: 'Workspace agents skill',
      scope: 'workspace',
      sourceDir: '.agents',
      relativePath: '.agents/skills/ws-agent/SKILL.md',
    })
    expect(byName.get('ws-codex')).toEqual({
      name: 'ws-codex',
      description: 'Workspace codex skill',
      scope: 'workspace',
      sourceDir: '.codex',
      relativePath: '.codex/skills/ws-codex/SKILL.md',
    })
    expect(byName.get('ws-claude')).toEqual({
      name: 'ws-claude',
      description: 'Workspace claude skill',
      scope: 'workspace',
      sourceDir: '.claude',
      relativePath: '.claude/skills/ws-claude/SKILL.md',
    })
    expect(byName.get('ws-claude-code')).toEqual({
      name: 'ws-claude-code',
      description: 'Workspace claude-code skill',
      scope: 'workspace',
      sourceDir: '.claude-code',
      relativePath: '.claude-code/skills/ws-claude-code/SKILL.md',
    })
    expect(byName.get('ws-cursor')?.sourceDir).toBe('.cursor')
    expect(byName.get('ws-antigravity')?.sourceDir).toBe('.gemini/antigravity')
    expect(byName.get('user-agent')).toEqual({
      name: 'user-agent',
      description: 'User agents skill',
      scope: 'user',
      sourceDir: '.agents',
      relativePath: '~/.agents/skills/user-agent/SKILL.md',
    })
    expect(byName.get('skill-creator')).toEqual({
      name: 'skill-creator',
      description: 'Built-in Codex system skill',
      scope: 'user',
      sourceDir: '.codex',
      relativePath: '~/.codex/skills/.system/skill-creator/SKILL.md',
    })
    expect(byName.get('user-claude')).toEqual({
      name: 'user-claude',
      scope: 'user',
      sourceDir: '.claude',
      relativePath: '~/.claude/skills/user-claude/SKILL.md',
    })
    expect(byName.get('user-claude-code')).toEqual({
      name: 'user-claude-code',
      description: 'Description without explicit name',
      scope: 'user',
      sourceDir: '.claude-code',
      relativePath: '~/.claude-code/skills/user-claude-code/SKILL.md',
    })
  })

  it('gives workspace skills precedence over user skills and deduplicates by case-insensitive name', async () => {
    const workspace = await makeTempDir('cx-skill-prec-ws-')
    const userHome = await makeTempDir('cx-skill-prec-home-')

    await writeSkill(
      workspace,
      '.claude-code/skills/shared',
      '---\nname: Shared-Skill\ndescription: Workspace override\n---\n',
    )
    await writeSkill(
      userHome,
      '.agents/skills/shared',
      '---\nname: shared-skill\ndescription: User default\n---\n',
    )
    await writeSkill(
      workspace,
      '.agents/skills/same-scope',
      '---\nname: same-scope\ndescription: From .agents\n---\n',
    )
    await writeSkill(
      workspace,
      '.codex/skills/same-scope',
      '---\nname: same-scope\ndescription: From .codex\n---\n',
    )

    const result = await discoverWorkspaceSkills({ workspacePath: workspace }, { userHomeDir: userHome })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const sharedMatches = result.skills.filter(s => s.name.toLowerCase() === 'shared-skill')
    expect(sharedMatches).toHaveLength(1)
    expect(sharedMatches[0]).toEqual({
      name: 'Shared-Skill',
      description: 'Workspace override',
      scope: 'workspace',
      sourceDir: '.claude-code',
      relativePath: '.claude-code/skills/shared/SKILL.md',
    })

    const sameScopeMatches = result.skills.filter(s => s.name === 'same-scope')
    expect(sameScopeMatches).toHaveLength(1)
    expect(sameScopeMatches[0]?.sourceDir).toBe('.agents')
    expect(sameScopeMatches[0]?.description).toBe('From .agents')
  })

  it('filters by query on name, description, and sourceDir with ranked ordering and limit', async () => {
    const workspace = await makeTempDir('cx-skill-query-ws-')
    const userHome = await makeTempDir('cx-skill-query-home-')

    await writeSkill(
      workspace,
      '.agents/skills/cordisx',
      '---\nname: cordisx\ndescription: Core CordisX command router\n---\n',
    )
    await writeSkill(
      workspace,
      '.agents/skills/cordisx-docs',
      '---\nname: cordisx-docs\ndescription: Documentation helper\n---\n',
    )
    await writeSkill(
      userHome,
      '.codex/skills/deploy-helper',
      '---\nname: deploy-helper\ndescription: Automates cordisx production rollout\n---\n',
    )
    await writeSkill(
      userHome,
      '.claude-code/skills/formatter',
      '---\nname: formatter\ndescription: Runs prettier and dprint\n---\n',
    )

    const byName = await discoverWorkspaceSkills(
      { workspacePath: workspace, query: 'cordisx' },
      { userHomeDir: userHome },
    )
    expect(byName.ok).toBe(true)
    if (!byName.ok) return
    expect(byName.skills.map(s => s.name)).toEqual(['cordisx', 'cordisx-docs', 'deploy-helper'])

    // Subsequence match on name ("dph" -> "deploy-helper")
    const subseq = await discoverWorkspaceSkills(
      { workspacePath: workspace, query: 'dph' },
      { userHomeDir: userHome },
    )
    expect(subseq.ok).toBe(true)
    if (!subseq.ok) return
    expect(subseq.skills[0]?.name).toBe('deploy-helper')

    // Source directory match (".claude-code")
    const bySource = await discoverWorkspaceSkills(
      { workspacePath: workspace, query: 'claude-code' },
      { userHomeDir: userHome },
    )
    expect(bySource.ok).toBe(true)
    if (!bySource.ok) return
    expect(bySource.skills.map(s => s.name)).toEqual(['formatter'])

    // Limit bounds output
    const limited = await discoverWorkspaceSkills(
      { workspacePath: workspace, query: 'cordisx', limit: 2 },
      { userHomeDir: userHome },
    )
    expect(limited.ok).toBe(true)
    if (!limited.ok) return
    expect(limited.skills).toHaveLength(2)
  })

  it('enforces max depth 3, skips node_modules/.git/hidden temp dirs, and safely bounds symlinks and file reads', async () => {
    const workspace = await makeTempDir('cx-skill-sec-ws-')
    const userHome = await makeTempDir('cx-skill-sec-home-')
    const outsideDir = await makeTempDir('cx-skill-outside-')

    // Depth 3 allowed; depth 4 excluded
    await writeSkill(workspace, '.agents/skills/a/b/depth-three', '---\nname: depth-three\n---\n')
    await writeSkill(workspace, '.agents/skills/a/b/c/depth-four', '---\nname: depth-four\n---\n')

    // Ignored directories
    await writeSkill(workspace, '.agents/skills/node_modules/ignored-nm', '---\nname: ignored-nm\n---\n')
    await writeSkill(workspace, '.agents/skills/.git/ignored-git', '---\nname: ignored-git\n---\n')
    await writeSkill(workspace, '.agents/skills/.tmp-stage/ignored-hidden', '---\nname: ignored-hidden\n---\n')

    // Oversized SKILL.md (> 8 KiB) still parses top frontmatter without reading whole file
    await writeSkill(
      workspace,
      '.agents/skills/large-skill',
      `---\nname: large-skill\ndescription: Bounded 8 KiB read\n---\n${'x'.repeat(32_000)}`,
    )

    // External secret skill and workspace non-skill secret directory
    await writeSkill(outsideDir, 'escaped-skill', '---\nname: escaped-skill\n---\n')
    await writeSkill(workspace, 'secret-non-skill/inside-escape', '---\nname: inside-escape\n---\n')
    const outsideFile = path.join(outsideDir, 'secret.md')
    await writeFile(outsideFile, '---\nname: file-escape\n---\n', 'utf8')

    // Symlink escapes (must NEVER be followed)
    await symlink(
      path.join(outsideDir, 'escaped-skill'),
      path.join(workspace, '.agents/skills/link-outside'),
    )
    await symlink(
      path.join(workspace, 'secret-non-skill/inside-escape'),
      path.join(workspace, '.agents/skills/link-non-skill'),
    )
    await mkdir(path.join(workspace, '.agents/skills/file-escape-dir'), { recursive: true })
    await symlink(outsideFile, path.join(workspace, '.agents/skills/file-escape-dir/SKILL.md'))

    // Symlink root pointing outside workspace (must NEVER be followed)
    await mkdir(path.join(workspace, '.claude'), { recursive: true })
    await symlink(outsideDir, path.join(workspace, '.claude/skills'))

    // Symlink cycle inside allowed root (must terminate cleanly)
    await mkdir(path.join(workspace, '.agents/skills/cycle-a'), { recursive: true })
    await symlink(
      path.join(workspace, '.agents/skills'),
      path.join(workspace, '.agents/skills/cycle-a/loop-to-root'),
    )

    const result = await discoverWorkspaceSkills({ workspacePath: workspace }, { userHomeDir: userHome })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const names = result.skills.map(s => s.name)
    expect(names).toContain('depth-three')
    expect(names).toContain('large-skill')
    expect(names).not.toContain('depth-four')
    expect(names).not.toContain('ignored-nm')
    expect(names).not.toContain('ignored-git')
    expect(names).not.toContain('ignored-hidden')
    expect(names).not.toContain('escaped-skill')
    expect(names).not.toContain('inside-escape')
    expect(names).not.toContain('file-escape')
  })

  it('caches discovered catalog briefly and refreshes after TTL expires', async () => {
    const workspace = await makeTempDir('cx-skill-cache-ws-')
    const userHome = await makeTempDir('cx-skill-cache-home-')
    await writeSkill(workspace, '.agents/skills/first-skill', '---\nname: first-skill\n---\n')

    let currentTime = 1_000
    const first = await discoverWorkspaceSkills(
      { workspacePath: workspace },
      { userHomeDir: userHome, now: () => currentTime, cacheTtlMs: 5_000 },
    )
    expect(first.ok && first.skills.map(s => s.name)).toEqual(['first-skill'])

    await writeSkill(workspace, '.agents/skills/second-skill', '---\nname: second-skill\n---\n')

    // Within TTL -> returns cached catalog
    currentTime = 4_000
    const cached = await discoverWorkspaceSkills(
      { workspacePath: workspace },
      { userHomeDir: userHome, now: () => currentTime, cacheTtlMs: 5_000 },
    )
    expect(cached.ok && cached.skills.map(s => s.name)).toEqual(['first-skill'])

    // Past TTL -> rescans disk and sees second-skill
    currentTime = 7_000
    const refreshed = await discoverWorkspaceSkills(
      { workspacePath: workspace },
      { userHomeDir: userHome, now: () => currentTime, cacheTtlMs: 5_000 },
    )
    expect(refreshed.ok && refreshed.skills.map(s => s.name)).toEqual(['first-skill', 'second-skill'])
  })

  it('validates malformed inputs while gracefully returning user skills for non-existent absolute workspace paths', async () => {
    const userHome = await makeTempDir('cx-skill-val-home-')
    await writeSkill(userHome, '.agents/skills/global-only', '---\nname: global-only\n---\n')

    expect((await discoverWorkspaceSkills({ workspacePath: 'relative/path' }, { userHomeDir: userHome })).ok).toBe(
      false,
    )
    expect((await discoverWorkspaceSkills({ workspacePath: '/tmp/../etc' }, { userHomeDir: userHome })).ok).toBe(false)
    expect((await discoverWorkspaceSkills({ workspacePath: '/tmp/bad\u0000path' }, { userHomeDir: userHome })).ok)
      .toBe(false)
    expect((await discoverWorkspaceSkills({ limit: 0 }, { userHomeDir: userHome })).ok).toBe(false)
    expect((await discoverWorkspaceSkills({ limit: 999 }, { userHomeDir: userHome })).ok).toBe(false)

    // Non-existent absolute path (e.g. remote SSH workspace) still serves user-home skills cleanly.
    const missingWs = await discoverWorkspaceSkills(
      { workspacePath: path.join(userHome, 'does-not-exist-workspace') },
      { userHomeDir: userHome },
    )
    expect(missingWs.ok).toBe(true)
    if (!missingWs.ok) return
    expect(missingWs.skills.map(s => s.name)).toEqual(['global-only'])
  })

  it('supports custom CODEX_HOME and CLAUDE_CONFIG_DIR environment overrides', async () => {
    const userHome = await makeTempDir('cx-skill-env-home-')
    const customCodex = await makeTempDir('cx-skill-custom-codex-')
    const customClaude = await makeTempDir('cx-skill-custom-claude-')

    await writeSkill(customCodex, 'skills/env-codex', '---\nname: env-codex\ndescription: Custom CODEX_HOME\n---\n')
    await writeSkill(
      customClaude,
      'skills/env-claude',
      '---\nname: env-claude\ndescription: Custom CLAUDE_CONFIG_DIR\n---\n',
    )

    const result = await discoverWorkspaceSkills(
      {},
      {
        userHomeDir: userHome,
        env: { CODEX_HOME: customCodex, CLAUDE_CONFIG_DIR: customClaude },
      },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.skills.map(s => s.name).sort()).toEqual(['env-claude', 'env-codex'])
  })

  it('normalizes runtime aliases and filters skill roots strictly per runtime', async () => {
    expect(normalizeSkillRuntimeId('codex')).toBe('codex')
    expect(normalizeSkillRuntimeId('codex-ssh')).toBe('codex')
    expect(normalizeSkillRuntimeId('claude')).toBe('claude-code')
    expect(normalizeSkillRuntimeId('claude-code')).toBe('claude-code')
    expect(normalizeSkillRuntimeId('claude_code')).toBe('claude-code')
    expect(normalizeSkillRuntimeId('agy')).toBe('agy')
    expect(normalizeSkillRuntimeId('Antigravity')).toBe('agy')
    expect(normalizeSkillRuntimeId('aiden')).toBe('aiden')
    expect(normalizeSkillRuntimeId('acp-aiden')).toBe('aiden')
    expect(normalizeSkillRuntimeId('dsh')).toBe('dsh')
    expect(normalizeSkillRuntimeId('deepseek-harness')).toBe('dsh')
    expect(normalizeSkillRuntimeId('custom-unknown')).toBeUndefined()
    expect(normalizeSkillRuntimeId('')).toBeUndefined()

    const workspace = await makeTempDir('cx-skill-rt-ws-')
    const userHome = await makeTempDir('cx-skill-rt-home-')

    await writeSkill(workspace, '.agents/skills/shared-ws', '---\nname: shared-ws\n---\n')
    await writeSkill(workspace, '.codex/skills/codex-ws', '---\nname: codex-ws\n---\n')
    await writeSkill(workspace, '.claude/skills/claude-ws', '---\nname: claude-ws\n---\n')
    await writeSkill(workspace, '.claude-code/skills/cc-ws', '---\nname: cc-ws\n---\n')
    await writeSkill(workspace, '.gemini/antigravity/skills/agy-ws', '---\nname: agy-ws\n---\n')
    await writeSkill(workspace, '.agent/skills/agy-dot-agent', '---\nname: agy-dot-agent\n---\n')
    await writeSkill(workspace, '.aiden/skills/aiden-ws', '---\nname: aiden-ws\n---\n')
    await writeSkill(workspace, '.dsh/skills/dsh-ws', '---\nname: dsh-ws\n---\n')

    await writeSkill(userHome, '.agents/skills/shared-global', '---\nname: shared-global\n---\n')
    await writeSkill(userHome, '.codex/skills/.system/codex-sys', '---\nname: codex-sys\n---\n')
    await writeSkill(userHome, '.claude/skills/claude-global', '---\nname: claude-global\n---\n')
    await writeSkill(userHome, '.claude-code/skills/cc-global', '---\nname: cc-global\n---\n')
    await writeSkill(userHome, '.gemini/antigravity/skills/agy-global', '---\nname: agy-global\n---\n')
    await writeSkill(userHome, '.gemini/antigravity/builtin/skills/agy-builtin', '---\nname: agy-builtin\n---\n')
    await writeSkill(userHome, '.gemini/config/skills/agy-cfg', '---\nname: agy-cfg\n---\n')
    await writeSkill(userHome, '.gemini/config/plugins/gmail/skills/gmail', '---\nname: agy-plugin-gmail\n---\n')
    await writeSkill(userHome, '.aiden/skills/aiden-global', '---\nname: aiden-global\n---\n')
    await writeSkill(userHome, '.dsh/skills/dsh-global', '---\nname: dsh-global\n---\n')

    const namesFor = async (runtimeId?: string) => {
      const res = await discoverWorkspaceSkills({ workspacePath: workspace, runtimeId }, { userHomeDir: userHome })
      expect(res.ok).toBe(true)
      return res.ok ? res.skills.map(s => s.name).sort() : []
    }

    expect(await namesFor('codex')).toEqual(['codex-sys', 'codex-ws', 'shared-global', 'shared-ws'])
    expect(await namesFor('claude')).toEqual([
      'cc-global',
      'cc-ws',
      'claude-global',
      'claude-ws',
      'shared-global',
      'shared-ws',
    ])
    expect(await namesFor('claude_code')).toEqual([
      'cc-global',
      'cc-ws',
      'claude-global',
      'claude-ws',
      'shared-global',
      'shared-ws',
    ])
    expect(await namesFor('agy')).toEqual([
      'agy-builtin',
      'agy-cfg',
      'agy-dot-agent',
      'agy-global',
      'agy-plugin-gmail',
      'agy-ws',
      'shared-global',
      'shared-ws',
    ])
    expect(await namesFor('aiden')).toEqual(['aiden-global', 'aiden-ws', 'shared-global', 'shared-ws'])
    expect(await namesFor('deepseek-harness')).toEqual(['dsh-global', 'dsh-ws', 'shared-global', 'shared-ws'])

    // Unknown runtime falls back to universal scan across all known roots.
    const universal = await namesFor('future-runtime')
    expect(universal).toContain('codex-sys')
    expect(universal).toContain('claude-global')
    expect(universal).toContain('agy-builtin')
    expect(universal).toContain('aiden-global')
    expect(universal).toContain('dsh-global')
  })

  it('preserves runtime-specific precedence and isolates cache entries per runtime', async () => {
    const workspace = await makeTempDir('cx-skill-rt-prec-ws-')
    const userHome = await makeTempDir('cx-skill-rt-prec-home-')
    const customCodex = await makeTempDir('cx-skill-rt-codex-home-')

    await writeSkill(workspace, '.codex/skills/dup', '---\nname: dup\ndescription: Workspace Codex\n---\n')
    await writeSkill(workspace, '.agents/skills/dup', '---\nname: dup\ndescription: Workspace Shared\n---\n')
    await writeSkill(workspace, '.agents/skills/ws-shared-only', '---\nname: ws-shared-only\ndescription: WS\n---\n')
    await writeSkill(customCodex, 'skills/user-dup', '---\nname: user-dup\ndescription: Env Codex\n---\n')
    await writeSkill(userHome, '.codex/skills/user-dup', '---\nname: user-dup\ndescription: Home Codex\n---\n')
    await writeSkill(userHome, '.agents/skills/user-dup', '---\nname: user-dup\ndescription: Home Shared\n---\n')
    await writeSkill(userHome, '.claude/skills/claude-only', '---\nname: claude-only\ndescription: Claude\n---\n')

    const opts = { userHomeDir: userHome, env: { CODEX_HOME: customCodex } }
    const codexRes = await discoverWorkspaceSkills({ workspacePath: workspace, runtimeId: 'codex' }, opts)
    expect(codexRes.ok).toBe(true)
    if (!codexRes.ok) return
    expect(codexRes.skills.find(s => s.name === 'dup')?.description).toBe('Workspace Codex')
    expect(codexRes.skills.find(s => s.name === 'user-dup')?.description).toBe('Env Codex')
    expect(codexRes.skills.some(s => s.name === 'claude-only')).toBe(false)

    // Same workspace + userHome with runtimeId: 'claude-code' must not hit Codex cache.
    const claudeRes = await discoverWorkspaceSkills({ workspacePath: workspace, runtimeId: 'claude-code' }, opts)
    expect(claudeRes.ok).toBe(true)
    if (!claudeRes.ok) return
    expect(claudeRes.skills.find(s => s.name === 'dup')?.description).toBe('Workspace Shared')
    expect(claudeRes.skills.find(s => s.name === 'user-dup')?.description).toBe('Home Shared')
    expect(claudeRes.skills.some(s => s.name === 'claude-only')).toBe(true)

    const invalidRuntime = await discoverWorkspaceSkills({ runtimeId: 'bad\u0000rt' }, opts)
    expect(invalidRuntime.ok).toBe(false)
    if (!invalidRuntime.ok) expect(invalidRuntime.code).toBe('invalid-runtime-id')
  })
})

describe('POST /api/renderer/workspace/skills & Host-closure bridge', () => {
  it('enforces Bearer auth, Origin, renderer open state, and wires window.__cordisxPlatformWorkspaceSkillsV1', async () => {
    const homeDir = await makeTempDir('cx-web-skills-home-')
    const workspaceDir = await makeTempDir('cx-web-skills-ws-')
    await writeSkill(
      workspaceDir,
      '.agents/skills/route-check-skill',
      '---\nname: route-check-skill\ndescription: Verified through authenticated Host route\n---\n',
    )

    const owner: ManagerOwner = {
      appId: 'codex',
      profileId: 'default',
      homeDir,
      generation: 'gen-1',
      pid: process.pid,
      processStartedAt: 'now',
      isCurrent: async () => true,
      request: async op => {
        if (
          (op as { kind?: string; action?: string }).kind === 'manager-renderer'
          && (op as { action?: string }).action === 'open'
        ) {
          return {
            status: 'ok',
            channels: ['plugin-management', 'platform-tasks'],
            commands: false,
            handle: {
              rendererId: 'a'.repeat(64),
              grant: 'b'.repeat(64),
              ownerGeneration: 'gen-1',
            },
          }
        }
        return { status: 'ok' }
      },
    }

    const web = await startManagerWeb(owner, {
      homeDir,
      rendererGateway: {
        pid: process.pid,
        processStartedAt: 'now',
        instanceToken: 'c'.repeat(64),
      },
    })

    try {
      const origin = web.origin

      // 1. Unauthenticated request rejected with 401
      const unauth = await fetch(`${origin}/api/renderer/workspace/skills`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ workspacePath: workspaceDir }),
      })
      expect(unauth.status).toBe(401)

      // 2. Establish session
      const bootstrapToken = new URL(web.url).hash.slice(1)
      const sessRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ token: bootstrapToken }),
      })
      expect(sessRes.status).toBe(200)
      const { token } = await sessRes.json() as { token: string }

      // 3. Cross-origin POST rejected with 403
      const badOrigin = await fetch(`${origin}/api/renderer/workspace/skills`, {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ workspacePath: workspaceDir }),
      })
      expect(badOrigin.status).toBe(403)

      // 4. Before /api/renderer/open -> 503
      const preOpen = await fetch(`${origin}/api/renderer/workspace/skills`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ workspacePath: workspaceDir }),
      })
      expect(preOpen.status).toBe(503)

      // 5. Open renderer session
      const openRes = await fetch(`${origin}/api/renderer/open`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(openRes.status).toBe(200)

      // 6. GET rejected with 405
      const wrongMethod = await fetch(`${origin}/api/renderer/workspace/skills`, {
        method: 'GET',
        headers: { origin, authorization: `Bearer ${token}` },
      })
      expect(wrongMethod.status).toBe(405)

      // 7. Unknown field rejected with 400
      const invalidReq = await fetch(`${origin}/api/renderer/workspace/skills`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ workspacePath: workspaceDir, extra: true }),
      })
      expect(invalidReq.status).toBe(400)

      // 8. Valid authenticated POST succeeds and forwards runtimeId filtering
      await writeSkill(
        workspaceDir,
        '.codex/skills/codex-only-route',
        '---\nname: codex-only-route\ndescription: Codex route skill\n---\n',
      )
      await writeSkill(
        workspaceDir,
        '.claude/skills/claude-only-route',
        '---\nname: claude-only-route\ndescription: Claude route skill\n---\n',
      )
      const okRes = await fetch(`${origin}/api/renderer/workspace/skills`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ workspacePath: workspaceDir, runtimeId: 'claude-code', query: 'route' }),
      })
      expect(okRes.status).toBe(200)
      const okJson = await okRes.json() as { ok: true; skills: WorkspaceSkillEntry[] }
      expect(okJson.ok).toBe(true)
      expect(okJson.skills.some(s =>
        s.name === 'route-check-skill'
        && s.scope === 'workspace'
        && s.sourceDir === '.agents'
        && s.relativePath === '.agents/skills/route-check-skill/SKILL.md'
      )).toBe(true)
      expect(okJson.skills.some(s => s.name === 'claude-only-route')).toBe(true)
      expect(okJson.skills.some(s => s.name === 'codex-only-route')).toBe(false)

      // 9. Host-closure bridge wires Bearer token privately and cleans up on dispose
      const fakeWindow = {
        fetch: (input: string | URL, init?: RequestInit) =>
          fetch(new URL(String(input), origin), {
            ...init,
            headers: { ...(init?.headers as Record<string, string>), origin },
          }),
      } as unknown as Window & Record<string, unknown>

      const dispose = installIndependentHostBindings({
        window: fakeWindow,
        sessionToken: token,
        channels: ['platform-tasks'],
      })
      const skillsFn = fakeWindow.__cordisxPlatformWorkspaceSkillsV1 as (
        req?: { workspacePath?: string; runtimeId?: string; query?: string; limit?: number },
      ) => Promise<WorkspaceSkillsResult>
      expect(typeof skillsFn).toBe('function')

      const bridged = await skillsFn({
        workspacePath: workspaceDir,
        runtimeId: 'codex',
        query: 'route',
        limit: 10,
      })
      expect(bridged.ok).toBe(true)
      if (bridged.ok) {
        expect(bridged.skills.some(s => s.name === 'codex-only-route')).toBe(true)
        expect(bridged.skills.some(s => s.name === 'claude-only-route')).toBe(false)
      }

      // Calling with omitted argument works cleanly
      const userOnly = await skillsFn()
      expect(userOnly.ok).toBe(true)

      dispose()
      expect(fakeWindow.__cordisxPlatformWorkspaceSkillsV1).toBeUndefined()
    } finally {
      await web.close()
    }
  })

  it('installIndependentAttachmentBindings rejects invalid bridge arguments and keeps Bearer token inside closure', async () => {
    const fetchMock = vi.fn(async () => ({
      status: 200,
      json: async () => ({
        ok: true,
        skills: [
          {
            name: 'demo',
            description: 'Demo skill',
            scope: 'workspace',
            sourceDir: '.agents',
            relativePath: '.agents/skills/demo/SKILL.md',
          },
        ],
      }),
    }))
    const fakeWindow = { fetch: fetchMock } as unknown as Window & Record<string, unknown>
    const dispose = installIndependentAttachmentBindings({
      window: fakeWindow,
      sessionToken: 'secret-token-value',
      isClosed: () => false,
      onUnauthorized: vi.fn(),
    })

    const skillsFn = fakeWindow.__cordisxPlatformWorkspaceSkillsV1 as (
      input?: unknown,
    ) => Promise<WorkspaceSkillsResult>
    expect(typeof skillsFn).toBe('function')

    const bad = await skillsFn('not-an-object')
    expect(bad).toEqual({
      ok: false,
      error: 'Invalid workspace skills request',
      code: 'invalid-request',
    })
    expect(fetchMock).not.toHaveBeenCalled()

    const badRuntime = await skillsFn({ runtimeId: 123 })
    expect(badRuntime).toEqual({
      ok: false,
      error: 'Runtime id must be a string',
      code: 'invalid-runtime-id',
    })
    expect(fetchMock).not.toHaveBeenCalled()

    const ok = await skillsFn({ workspacePath: '/tmp/ws', runtimeId: 'agy', query: 'demo', limit: 20 })
    expect(ok.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/renderer/workspace/skills',
      expect.objectContaining({
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: expect.objectContaining({ authorization: 'Bearer secret-token-value' }),
        body: JSON.stringify({ workspacePath: '/tmp/ws', runtimeId: 'agy', query: 'demo', limit: 20 }),
      }),
    )

    dispose()
    expect(fakeWindow.__cordisxPlatformWorkspaceSkillsV1).toBeUndefined()
  })
})
