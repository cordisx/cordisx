import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'vitest'
import { artifactDigest } from './plugin-package-artifact.js'
import { collectPluginPackageSkillFiles, readStoredPluginSkillFiles } from './plugin-package-skills.js'
import { loadStagedPluginPackage, removeStagedPluginPackage, stageResolvedPluginPackage } from './plugin-package.js'
import { reconcilePluginSkills } from './plugin-skills.js'

const RUNTIME_MANIFEST_SCHEMA_V13 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v13.schema.json'

function sha256(text: string | Uint8Array): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

async function createSamplePluginDir(root: string, withSkill: boolean) {
  const distDir = path.join(root, 'dist')
  await mkdir(distDir, { recursive: true })
  await writeFile(path.join(distDir, 'module.js'), 'export const name = "demo"\n', 'utf8')
  const runtimeManifest = {
    $schema: RUNTIME_MANIFEST_SCHEMA_V13,
    schemaVersion: 13 as const,
    id: 'demo-skill-plugin',
    name: 'Demo Skill Plugin',
    capabilities: [] as const,
    services: [] as const,
  }
  await writeFile(path.join(root, 'runtime-manifest.json'), `${JSON.stringify(runtimeManifest, null, 2)}\n`, 'utf8')
  if (withSkill) {
    const skillDir = path.join(root, 'skills', 'demo-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill packaged without managed backend.\n---\n# Demo\n',
      'utf8',
    )
  }
  return runtimeManifest
}

describe('plugin package generic skills staging', () => {
  it('stages skills/ for plugins without managed-backend services, detects tampering, and installs via reconcilePluginSkills', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-pkg-skills-'))
    const homeDir = path.join(tempRoot, 'home')
    const userHome = path.join(tempRoot, 'user-home')
    const sourceDir = path.join(tempRoot, 'source')
    let stagedDigest: `sha256:${string}` | undefined
    try {
      const runtimeManifest = await createSamplePluginDir(sourceDir, true)
      const runtimeBytes = await readFile(path.join(sourceDir, 'runtime-manifest.json'))
      const staged = await stageResolvedPluginPackage(homeDir, sourceDir, {
        packageManifest: {
          pluginId: 'demo-skill-plugin',
          version: '1.0.0',
          entry: './dist/module.js',
          dependencies: [],
          compatibility: { runtimeAbi: 1, protocolSchemas: [RUNTIME_MANIFEST_SCHEMA_V13] },
          distribution: { mode: 'explicit-local-v1', signature: 'unsupported' },
          canonicalSource: 'https://github.com/cordisx/demo-skill-plugin',
          runtimeManifest: {
            path: './runtime-manifest.json',
            schema: RUNTIME_MANIFEST_SCHEMA_V13,
            digest: sha256(runtimeBytes),
          },
          permissionFingerprint: '0'.repeat(64),
        },
        runtimeManifest,
      })

      const hex = staged.digest.slice('sha256:'.length)
      stagedDigest = staged.digest
      const stagedDir = path.join(homeDir, 'packages', 'sha256', hex)
      const skillMd = await readFile(path.join(stagedDir, 'skills', 'demo-skill', 'SKILL.md'), 'utf8')
      assert.match(skillMd, /name: demo-skill/u)

      // Feed directly into reconcilePluginSkills
      const activeDir = path.join(homeDir, 'state', 'profiles', 'default', 'plugins')
      await mkdir(activeDir, { recursive: true })
      await writeFile(
        path.join(activeDir, 'active.json'),
        JSON.stringify({
          $schema:
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-activation.v1.schema.json',
          schemaVersion: 1,
          recordKind: 'active',
          profileId: 'default',
          revision: 1,
          lastGoodRevision: 1,
          runtimeGeneration: 'gen-1',
          plugins: [{
            id: 'demo-skill-plugin',
            version: '1.0.0',
            digest: staged.digest,
            moduleGeneration: 'demo-skill-plugin-gen-1',
            enabled: true,
            dependencies: [],
          }],
        }),
        'utf8',
      )
      const reconciled = await reconcilePluginSkills({ homeDir, profileId: 'default', userHomeDir: userHome })
      assert.equal(reconciled.length, 1)
      assert.equal(reconciled[0]!.key, 'demo-skill-plugin:demo-skill')
      assert.equal(reconciled[0]!.status, 'installed')
      const installedMd = await readFile(path.join(userHome, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8')
      assert.equal(installedMd, skillMd)

      // Tampering with staged SKILL.md must fail integrity readback
      const stagedSkillFile = path.join(stagedDir, 'skills', 'demo-skill', 'SKILL.md')
      if (process.platform !== 'win32') {
        await chmod(stagedDir, 0o700)
        await chmod(path.join(stagedDir, 'skills'), 0o700)
        await chmod(path.join(stagedDir, 'skills', 'demo-skill'), 0o700)
        await chmod(stagedSkillFile, 0o600)
      }
      await writeFile(stagedSkillFile, 'tampered', 'utf8')
      await assert.rejects(() => loadStagedPluginPackage(homeDir, staged.digest), /integrity readback/u)
    } finally {
      if (stagedDigest) await removeStagedPluginPackage(homeDir, stagedDigest)
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('keeps digest unchanged without skills/ and excludes managed-service skill paths', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-pkg-skills-exclude-'))
    try {
      await createSamplePluginDir(tempRoot, true)
      const baseline = artifactDigest('manifest', 'module', 'artifact')
      const withEmpty = artifactDigest(
        'manifest',
        'module',
        'artifact',
        [],
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        [],
      )
      assert.equal(baseline, withEmpty)

      const collected = await collectPluginPackageSkillFiles(tempRoot)
      assert.deepEqual(collected.map(f => f.path), ['./skills/demo-skill/SKILL.md'])

      const excluded = await readStoredPluginSkillFiles(tempRoot, [{
        path: './skills/demo-skill/SKILL.md',
        mode: 'data',
        digest: sha256(collected[0]!.contents),
        byteLength: collected[0]!.contents.byteLength,
        contents: collected[0]!.contents,
      }])
      assert.equal(excluded.length, 0)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})
