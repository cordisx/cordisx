import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isGuestBlockedApiPath,
  LOCAL_OWNER_PRINCIPAL,
  type ManagerPrincipal,
} from '../src/cli/manager-auth-principal.js'
import { handlePluginSkillsRoutes } from '../src/cli/manager-web-plugin-skills-routes.js'
import { clearWorkspaceSkillsCache, discoverWorkspaceSkills } from '../src/cli/workspace-skills.js'
import {
  PLUGIN_SKILL_MARKER_CONTRACT,
  PLUGIN_SKILL_MARKER_FILE,
  PluginSkillNotFoundError,
  reconcilePluginSkills,
  setPluginSkillEnabled,
} from '../src/launcher/plugin-skills.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../src/plugin-lifecycle-contracts.js'

const tempDirs: string[] = []

afterEach(async () => {
  clearWorkspaceSkillsCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function digestFor(label: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(label).digest('hex')}`
}

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-plugin-skills-'))
  tempDirs.push(root)
  const homeDir = path.join(root, 'cordisx-home')
  const userHomeDir = path.join(root, 'user-home')
  const profileId = 'default'
  await mkdir(path.join(homeDir, 'state', 'profiles', profileId, 'plugins'), { recursive: true })
  await mkdir(userHomeDir, { recursive: true })
  return { root, homeDir, userHomeDir, profileId }
}

async function stagePlugin(input: {
  readonly homeDir: string
  readonly id: string
  readonly name: string
  readonly version: string
  readonly digest: `sha256:${string}`
  readonly skillName?: string
  readonly description?: string
  readonly skillBody?: string
  readonly scriptContent?: string
}) {
  const pkgDir = path.join(input.homeDir, 'packages', 'sha256', input.digest.slice('sha256:'.length))
  await mkdir(pkgDir, { recursive: true })
  await writeFile(
    path.join(pkgDir, 'runtime-manifest.json'),
    JSON.stringify({ id: input.id, name: input.name }),
    'utf8',
  )
  if (input.skillName) {
    const skillDir = path.join(pkgDir, 'skills', input.skillName)
    await mkdir(path.join(skillDir, 'scripts'), { recursive: true })
    const skillMd = `---\nname: ${input.skillName}\ndescription: ${
      input.description ?? 'Test skill description'
    }\n---\n${input.skillBody ?? '# Test\n'}`
    await writeFile(path.join(skillDir, 'SKILL.md'), skillMd, { encoding: 'utf8', mode: 0o444 })
    const scriptPath = path.join(skillDir, 'scripts', `${input.skillName}-cli.mjs`)
    await writeFile(scriptPath, input.scriptContent ?? '#!/usr/bin/env node\nconsole.log("ok")\n', 'utf8')
    await chmod(scriptPath, 0o555)
  }
  return pkgDir
}

async function writeActive(
  homeDir: string,
  profileId: string,
  plugins: readonly {
    readonly id: string
    readonly version: string
    readonly digest: `sha256:${string}`
    readonly enabled: boolean
  }[],
) {
  const filePath = path.join(homeDir, 'state', 'profiles', profileId, 'plugins', 'active.json')
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(
    filePath,
    JSON.stringify(
      {
        $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
        schemaVersion: 1,
        recordKind: 'active',
        profileId,
        revision: 1,
        lastGoodRevision: 1,
        runtimeGeneration: 'gen-1',
        plugins: plugins.map(p => ({
          id: p.id,
          version: p.version,
          digest: p.digest,
          moduleGeneration: `mod-${p.version}`,
          enabled: p.enabled,
          dependencies: [],
        })),
      },
      null,
      2,
    ),
    'utf8',
  )
}

function createMockRequest(method: string, body?: string): IncomingMessage {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(body, 'utf8')]) as Readable & {
    method: string
    headers: Record<string, string>
  }
  stream.method = method
  stream.headers = body === undefined ? {} : { 'content-type': 'application/json' }
  return stream as unknown as IncomingMessage
}

function createMockResponse() {
  let statusCode = 200
  let headers: Record<string, string> = {}
  const chunks: Buffer[] = []
  const res = {
    writeHead(status: number, h?: Record<string, string>) {
      statusCode = status
      headers = { ...headers, ...(h ?? {}) }
      return res
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      return res
    },
  } as unknown as ServerResponse
  return {
    res,
    result: () => ({
      status: statusCode,
      headers,
      json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
    }),
  }
}

const GUEST_PRINCIPAL: ManagerPrincipal = {
  kind: 'guest',
  shareId: 'share-1',
  role: 'viewer',
  scope: { kind: 'session', providerId: 'codex', remoteSessionId: 's-1', allowLiveStream: false },
}

describe('host plugin-skills reconciler and API routes', () => {
  it('discovers and installs bundled skills by default with 0755 executable preserved and plugin sourceDir badge', async () => {
    const { homeDir, userHomeDir, profileId } = await createFixture()
    const digest = digestFor('agent-plan-0.1.18')
    await stagePlugin({
      homeDir,
      id: 'agent-plan',
      name: 'Agent Plan',
      version: '0.1.18',
      digest,
      skillName: 'agent-plan',
      description: 'Query Agent Plan quota and create payment cards.',
    })
    await writeActive(homeDir, profileId, [
      { id: 'agent-plan', version: '0.1.18', digest, enabled: true },
    ])

    const skills = await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
    expect(skills).toHaveLength(1)
    expect(skills[0]).toMatchObject({
      key: 'agent-plan:agent-plan',
      pluginId: 'agent-plan',
      pluginName: 'Agent Plan',
      pluginVersion: '0.1.18',
      pluginEnabled: true,
      skillName: 'agent-plan',
      description: 'Query Agent Plan quota and create payment cards.',
      enabled: true,
      status: 'installed',
      targetPath: path.join(userHomeDir, '.agents', 'skills', 'agent-plan'),
    })

    const cliPath = path.join(userHomeDir, '.agents', 'skills', 'agent-plan', 'scripts', 'agent-plan-cli.mjs')
    const cliStat = await stat(cliPath)
    expect(cliStat.mode & 0o111).not.toBe(0)

    const marker = JSON.parse(
      await readFile(path.join(userHomeDir, '.agents', 'skills', 'agent-plan', PLUGIN_SKILL_MARKER_FILE), 'utf8'),
    ) as Record<string, unknown>
    expect(marker).toMatchObject({
      contract: PLUGIN_SKILL_MARKER_CONTRACT,
      schemaVersion: 1,
      managedBy: 'cordisx-plugin',
      pluginId: 'agent-plan',
      skillName: 'agent-plan',
    })

    const discovered = await discoverWorkspaceSkills({}, { userHomeDir, env: {}, disableCache: true })
    expect(discovered.ok).toBe(true)
    if (discovered.ok) {
      const entry = discovered.skills.find(item => item.name === 'agent-plan')
      expect(entry?.sourceDir).toBe('plugin:agent-plan')
    }
  })

  it('toggles skill OFF (removes dir, persists 0600 policy) and back ON (restores dir)', async () => {
    const { homeDir, userHomeDir, profileId } = await createFixture()
    const digest = digestFor('agent-plan-toggle')
    await stagePlugin({
      homeDir,
      id: 'agent-plan',
      name: 'Agent Plan',
      version: '0.1.19',
      digest,
      skillName: 'agent-plan',
    })
    await writeActive(homeDir, profileId, [
      { id: 'agent-plan', version: '0.1.19', digest, enabled: true },
    ])

    await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
    const targetDir = path.join(userHomeDir, '.agents', 'skills', 'agent-plan')
    expect((await stat(targetDir)).isDirectory()).toBe(true)

    const off = await setPluginSkillEnabled({
      homeDir,
      profileId,
      userHomeDir,
      pluginId: 'agent-plan',
      skillName: 'agent-plan',
      enabled: false,
    })
    expect(off.skill.enabled).toBe(false)
    expect(off.skill.status).toBe('disabled')
    await expect(stat(targetDir)).rejects.toThrow()

    const policyStat = await stat(path.join(homeDir, 'plugin-skills.json'))
    if (process.platform !== 'win32') {
      expect(policyStat.mode & 0o777).toBe(0o600)
    }

    const on = await setPluginSkillEnabled({
      homeDir,
      profileId,
      userHomeDir,
      pluginId: 'agent-plan',
      skillName: 'agent-plan',
      enabled: true,
    })
    expect(on.skill.enabled).toBe(true)
    expect(on.skill.status).toBe('installed')
    expect((await stat(targetDir)).isDirectory()).toBe(true)
  })

  it('removes managed skill on plugin disable, uninstall, and upgrades atomically on digest change', async () => {
    const { homeDir, userHomeDir, profileId } = await createFixture()
    const d1 = digestFor('v1')
    const d2 = digestFor('v2')
    await stagePlugin({
      homeDir,
      id: 'alpha',
      name: 'Alpha',
      version: '1.0.0',
      digest: d1,
      skillName: 'alpha-skill',
      scriptContent: 'console.log("v1")\n',
    })
    await writeActive(homeDir, profileId, [
      { id: 'alpha', version: '1.0.0', digest: d1, enabled: true },
    ])
    await reconcilePluginSkills({ homeDir, profileId, userHomeDir })

    const targetDir = path.join(userHomeDir, '.agents', 'skills', 'alpha-skill')
    const cliPath = path.join(targetDir, 'scripts', 'alpha-skill-cli.mjs')
    expect(await readFile(cliPath, 'utf8')).toContain('v1')

    await stagePlugin({
      homeDir,
      id: 'alpha',
      name: 'Alpha',
      version: '2.0.0',
      digest: d2,
      skillName: 'alpha-skill',
      scriptContent: 'console.log("v2")\n',
    })
    await writeActive(homeDir, profileId, [
      { id: 'alpha', version: '2.0.0', digest: d2, enabled: true },
    ])
    await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
    expect(await readFile(cliPath, 'utf8')).toContain('v2')
    const leftoverEntries = await readdir(path.join(userHomeDir, '.agents', 'skills'))
    expect(leftoverEntries).toEqual(['alpha-skill'])

    await writeActive(homeDir, profileId, [
      { id: 'alpha', version: '2.0.0', digest: d2, enabled: false },
    ])
    const disabled = await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
    expect(disabled[0]?.status).toBe('plugin-disabled')
    await expect(stat(targetDir)).rejects.toThrow()

    await writeActive(homeDir, profileId, [
      { id: 'alpha', version: '2.0.0', digest: d2, enabled: true },
    ])
    await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
    expect((await stat(targetDir)).isDirectory()).toBe(true)

    await writeActive(homeDir, profileId, [])
    const empty = await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
    expect(empty).toEqual([])
    await expect(stat(targetDir)).rejects.toThrow()
  })

  it('never overwrites or removes user-owned directories on name collision', async () => {
    const { homeDir, userHomeDir, profileId } = await createFixture()
    const digest = digestFor('conflict-plugin')
    await stagePlugin({
      homeDir,
      id: 'beta',
      name: 'Beta',
      version: '1.0.0',
      digest,
      skillName: 'shared-skill',
    })
    await writeActive(homeDir, profileId, [
      { id: 'beta', version: '1.0.0', digest, enabled: true },
    ])

    const userSkillDir = path.join(userHomeDir, '.agents', 'skills', 'shared-skill')
    await mkdir(userSkillDir, { recursive: true })
    await writeFile(path.join(userSkillDir, 'SKILL.md'), '# User Custom Skill\n', 'utf8')

    const skills = await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
    expect(skills[0]?.status).toBe('conflict-user-owned')
    expect(await readFile(path.join(userSkillDir, 'SKILL.md'), 'utf8')).toBe('# User Custom Skill\n')

    await writeActive(homeDir, profileId, [])
    await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
    expect(await readFile(path.join(userSkillDir, 'SKILL.md'), 'utf8')).toBe('# User Custom Skill\n')
  })

  it('enforces guest blocking and validates HTTP route requests', async () => {
    expect(isGuestBlockedApiPath('/api/plugin-skills')).toBe(true)
    expect(isGuestBlockedApiPath('/api/plugin-skills/agent-plan/agent-plan')).toBe(true)

    const { homeDir, userHomeDir, profileId } = await createFixture()
    const digest = digestFor('http-plugin')
    await stagePlugin({
      homeDir,
      id: 'agent-plan',
      name: 'Agent Plan',
      version: '0.1.19',
      digest,
      skillName: 'agent-plan',
    })
    await writeActive(homeDir, profileId, [
      { id: 'agent-plan', version: '0.1.19', digest, enabled: true },
    ])

    const guestMock = createMockResponse()
    expect(
      await handlePluginSkillsRoutes({
        request: createMockRequest('GET'),
        response: guestMock.res,
        url: new URL('http://127.0.0.1/api/plugin-skills'),
        homeDir,
        profileId,
        userHomeDir,
        principal: GUEST_PRINCIPAL,
      }),
    ).toBe(true)
    expect(guestMock.result().status).toBe(403)

    const listMock = createMockResponse()
    await handlePluginSkillsRoutes({
      request: createMockRequest('GET'),
      response: listMock.res,
      url: new URL('http://127.0.0.1/api/plugin-skills'),
      homeDir,
      profileId,
      userHomeDir,
      principal: LOCAL_OWNER_PRINCIPAL,
    })
    expect(listMock.result().status).toBe(200)
    expect((listMock.result().json as { skills: unknown[] }).skills).toHaveLength(1)

    const putBad = createMockResponse()
    await handlePluginSkillsRoutes({
      request: createMockRequest('PUT', JSON.stringify({ enabled: 'yes' })),
      response: putBad.res,
      url: new URL('http://127.0.0.1/api/plugin-skills/agent-plan/agent-plan'),
      homeDir,
      profileId,
      userHomeDir,
      principal: LOCAL_OWNER_PRINCIPAL,
    })
    expect(putBad.result().status).toBe(400)

    const putMissing = createMockResponse()
    await handlePluginSkillsRoutes({
      request: createMockRequest('PUT', JSON.stringify({ enabled: false })),
      response: putMissing.res,
      url: new URL('http://127.0.0.1/api/plugin-skills/ghost/missing'),
      homeDir,
      profileId,
      userHomeDir,
      principal: LOCAL_OWNER_PRINCIPAL,
    })
    expect(putMissing.result().status).toBe(404)

    await expect(setPluginSkillEnabled({
      homeDir,
      profileId,
      userHomeDir,
      pluginId: 'ghost',
      skillName: 'missing',
      enabled: false,
    })).rejects.toBeInstanceOf(PluginSkillNotFoundError)

    const putOk = createMockResponse()
    await handlePluginSkillsRoutes({
      request: createMockRequest('PUT', JSON.stringify({ enabled: false })),
      response: putOk.res,
      url: new URL('http://127.0.0.1/api/plugin-skills/agent-plan/agent-plan'),
      homeDir,
      profileId,
      userHomeDir,
      principal: LOCAL_OWNER_PRINCIPAL,
    })
    expect(putOk.result().status).toBe(200)
    expect((putOk.result().json as { skill: { status: string } }).skill.status).toBe('disabled')
  })
})
