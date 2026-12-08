import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { c as createTar } from 'tar'
import { afterEach, describe, expect, it } from 'vitest'
import { runCordisXCli } from '../packages/cli/src/cli/run.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { removeStagedPluginPackage } from '../packages/cli/src/launcher/plugin-package.js'
import { acquireProfileRuntimeOwner } from '../packages/cli/src/launcher/profile-runtime-owner.js'
import { openPluginManagementService } from '../packages/cli/src/management/service.js'

const fixtures: Array<{ root: string; home: string }> = []
const source = 'https://github.com/example/fixture'
const id = 'archive-fixture'
const sha = (bytes: Buffer | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-cli-archive-'))
  const home = path.join(root, 'home')
  fixtures.push({ root, home })
  await mkdir(home, { mode: 0o700 })
  const config = createDefaultHomeConfig()
  const configPath = path.join(home, 'config.json')
  await writeFile(
    configPath,
    JSON.stringify({
      ...config,
      apps: {
        codex: {
          ...config.apps.codex,
          profiles: {
            ...config.apps.codex!.profiles,
            other: { displayName: 'Other', dataMode: 'host-isolated' },
          },
        },
      },
    }),
    { mode: 0o600 },
  )
  async function pack(version: string, canonicalSource = source, required = false) {
    const pkg = await mkdtemp(path.join(root, 'contents-'))
    const schema =
      'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v13.schema.json'
    const runtime = JSON.stringify({
      $schema: schema,
      schemaVersion: 13,
      id,
      name: 'Fixture',
      capabilities: [{ name: 'models.read', required, scope: {} }],
      services: [],
    })
    await mkdir(path.join(pkg, 'dist'))
    await writeFile(path.join(pkg, 'dist/index.js'), 'export function apply() {}')
    await writeFile(path.join(pkg, 'runtime.json'), runtime)
    await writeFile(
      path.join(pkg, 'cordisx-package.json'),
      JSON.stringify({
        $schema: schema.replace('plugin-manifest', 'plugin-package'),
        schemaVersion: 13,
        id,
        version,
        canonicalSource,
        entry: './dist/index.js',
        dependencies: [],
        distribution: { mode: 'explicit-local-v1', signature: 'unsupported' },
        compatibility: { runtimeAbi: 1, protocolSchemas: [schema] },
        runtimeManifest: { schema, path: './runtime.json', digest: sha(runtime) },
      }),
    )
    const archive = pkg + '.tgz'
    await createTar({ cwd: pkg, gzip: true, file: archive }, ['dist', 'runtime.json', 'cordisx-package.json'])
    return [
      '--archive',
      archive,
      '--integrity',
      sha(await readFile(archive)),
      '--canonical-source',
      canonicalSource,
      '--version',
      version,
    ]
  }
  async function command(args: string[], confirm?: () => Promise<boolean>) {
    const output: string[] = []
    try {
      await runCordisXCli(['plugin', ...args, '--json'], {
        env: { CORDISX_HOME: home },
        stdout: line => output.push(line),
        ...(confirm ? { internalManagementConfirm: confirm } : {}),
      })
    } catch (error) {
      if (output.length === 0) throw error
    }
    return JSON.parse(output.at(-1)!)
  }
  return { root, home, configPath, pack, command }
}

afterEach(async () => {
  for (const { home, root } of fixtures.splice(0)) {
    for (const digest of await readdir(path.join(home, 'packages', 'sha256')).catch(() => [])) {
      await removeStagedPluginPackage(home, `sha256:${digest}`)
    }
    await rm(root, { recursive: true, force: true })
  }
})

describe.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')(
  'offline CLI archive installation',
  () => {
    it('plans without activating, installs in one profile, and preserves version and grant boundaries on update', async () => {
      const f = await fixture()
      const config = await readFile(f.configPath, 'utf8')
      const v1 = await f.pack('1.0.0')
      const v2 = await f.pack('1.1.0-preview.2')
      const v3 = await f.pack('1.1.0-preview.10')
      const run = (action: string, args: string[], flag = '--yes') =>
        f.command([action, id, ...args, '--profile', 'default', flag])
      const plan = await run('install', v1, '--dry-run')
      expect(plan).toMatchObject({
        status: 'planned',
        request: { pluginId: id, canonicalSource: source, integrity: v1[3] },
      })
      expect((await f.command(['list', '--profile', 'default'])).plugins).toEqual([])
      const applied = await run('install', v1)
      expect(applied).toMatchObject({
        status: 'applied',
        pendingActivation: true,
        snapshot: { plugins: [{ id, digest: plan.request.digest, canonicalSource: source, version: '1.0.0' }] },
      })
      expect(await run('install', v1)).toMatchObject({
        alreadyInstalled: true,
        snapshot: { activationRevision: applied.snapshot.activationRevision },
      })
      expect(await run('install', v2)).toMatchObject({ status: 'error' })
      expect(await run('update', v2)).toMatchObject({ status: 'applied' })
      expect(await run('update', v3)).toMatchObject({ status: 'applied' })
      expect(await run('update', v2)).toMatchObject({ status: 'error' })
      expect(await run('update', await f.pack('2.0.0', source + '-other'))).toMatchObject({ status: 'error' })
      expect((await f.command(['list', '--profile', 'default'])).plugins).toMatchObject([{
        version: '1.1.0-preview.10',
      }])
      expect((await f.command(['list', '--profile', 'other'])).plugins).toEqual([])
      expect(await readFile(f.configPath, 'utf8')).toBe(config)
    })
    it('rejects a wrong digest, source, version, symlink or unconfigured profile without creating grants or entries', async () => {
      const f = await fixture()
      const config = await readFile(f.configPath, 'utf8')
      const args = await f.pack('1.0.0')
      const link = path.join(f.root, 'linked.tgz')
      await symlink(args[1]!, link)
      for (
        const [index, value] of [[1, link], [3, 'sha256:' + 'a'.repeat(64)], [5, source + '-changed'], [
          7,
          '1.0.1',
        ]] as const
      ) {
        const changed = [...args]
        changed[index] = value
        const result = await f.command(['install', id, ...changed, '--profile', 'default', '--yes'])
        expect(result.status).toBe('error')
      }
      expect(await f.command(['install', id, ...args, '--profile', 'missing', '--yes'])).toMatchObject({
        status: 'error',
      })
      expect((await f.command(['list', '--profile', 'default'])).plugins).toEqual([])
      expect(await readFile(f.configPath, 'utf8')).toBe(config)
    })
    it('keeps a required capability pending explicit review, including with --yes and a configured Marketplace source', async () => {
      const f = await fixture()
      const config = await readFile(f.configPath, 'utf8')
      const args = await f.pack('1.0.0', source, true)
      const result = await f.command(['install', id, ...args, '--profile', 'default', '--yes'])
      expect(result).toMatchObject({
        status: 'permission-review-required',
        permissionPlan: { declarations: [{ capability: 'models.read', decisionRequired: true, policy: 'ask' }] },
      })
      expect((await f.command(['list', '--profile', 'default'])).plugins).toEqual([])
      expect(await readFile(f.configPath, 'utf8')).toBe(config)
    })
    it('rejects archive metadata on an ordinary management service and protects launcher-owned ids', async () => {
      const f = await fixture()
      const args = await f.pack('1.0.0')
      const plan = await f.command(['install', id, ...args, '--profile', 'default', '--dry-run'])
      const management = await openPluginManagementService({
        homeDir: f.home,
        configPath: f.configPath,
        profileId: 'default',
        watch: false,
      })
      try {
        expect(await management.plan(plan.request)).toMatchObject({
          status: 'rejected',
          error: { code: 'operation-unavailable' },
        })
      } finally {
        management.close()
      }
      const config = JSON.parse(await readFile(f.configPath, 'utf8'))
      config.plugins = [{ id, entry: args[1], enabled: false }]
      await writeFile(f.configPath, JSON.stringify(config))
      expect(await f.command(['install', id, ...args, '--profile', 'default', '--yes'])).toMatchObject({
        status: 'error',
        error: { message: expect.stringContaining('launcher-configured') },
      })
      expect((await f.command(['list', '--profile', 'default'])).plugins).toEqual([])
      expect(JSON.parse(await readFile(f.configPath, 'utf8'))).toEqual(config)
    })
    it('rejects a running owner before staging and rechecks the lock and bytes after confirmation', async () => {
      const f = await fixture()
      const config = await readFile(f.configPath, 'utf8')
      const args = await f.pack('1.0.0')
      const install = ['install', id, ...args, '--profile', 'default']
      let release = await acquireProfileRuntimeOwner(f.home, 'default')
      try {
        expect(await f.command([...install, '--dry-run'])).toMatchObject({
          status: 'error',
          error: { code: 'operation-unavailable' },
        })
        expect(await f.command([...install, '--yes'])).toMatchObject({ status: 'error' })
        await expect(readdir(path.join(f.home, 'packages', 'sha256'))).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        await release()
      }
      try {
        expect(
          await f.command(install, async () => {
            release = await acquireProfileRuntimeOwner(f.home, 'default')
            return true
          }),
        ).toMatchObject({ status: 'error', error: { code: 'operation-unavailable' } })
      } finally {
        await release()
      }
      expect(
        await f.command(install, async () => {
          await writeFile(args[1]!, 'changed after confirmation')
          return true
        }),
      ).toMatchObject({ status: 'error' })
      expect((await f.command(['list', '--profile', 'default'])).plugins).toEqual([])
      expect(await readFile(f.configPath, 'utf8')).toBe(config)
    })
  },
)
