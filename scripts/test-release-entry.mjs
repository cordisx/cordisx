import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { verifyProtocolLock, verifyProtocolTarball } from './protocol-release-pin.mjs'

describe('release scripts under native Node ESM', () => {
  const cwd = fileURLToPath(new URL('..', import.meta.url))

  it('rejects a substituted Protocol registry, integrity, version, or tarball before use', async () => {
    const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
    verifyProtocolLock(lock)
    const entry = lock.packages['node_modules/@cordisx/protocol']
    for (
      const replacement of [
        { resolved: 'https://example.invalid/protocol.tgz' },
        { resolved: 'git+ssh://git@github.com/cordisx/cordisx-protocol.git#HEAD' },
        { integrity: 'sha512-substituted' },
        { version: '0.1.0-beta.24' },
      ]
    ) {
      const packages = { ...lock.packages, 'node_modules/@cordisx/protocol': { ...entry, ...replacement } }
      assert.throws(() => verifyProtocolLock({ packages }), /exact published npm tarball/)
    }
    const packages = { ...lock.packages, 'packages/cli': { dependencies: { '@cordisx/protocol': '^1' } } }
    assert.throws(() => verifyProtocolLock({ packages }), /packages\/cli lock entry/)
    await assert.rejects(verifyProtocolTarball(fileURLToPath(import.meta.url)), /differs from the published/)
  })

  it('links release modules without the Vitest module transformer', () => {
    const result = spawnSync(process.execPath, [
      '--input-type=module',
      '--eval',
      `
      import assert from 'node:assert/strict'
      import { publishReleasePackages } from './scripts/release-publication.mjs'
      import { releaseRecoveryStages } from './scripts/release-recovery-state.mjs'
      import { RELEASE_PHASES } from './scripts/release-manifest.mjs'
      assert.equal(typeof publishReleasePackages, 'function')
      assert.deepEqual(RELEASE_PHASES, ['PUBLISHED', 'VISIBLE', 'VERIFIED', 'DISTRIBUTED'])
      assert.deepEqual(releaseRecoveryStages('VERIFIED'), ['VERIFIED', 'DISTRIBUTED'])
    `,
    ], { cwd, encoding: 'utf8', timeout: 10_000 })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
  })

  for (const script of ['release.mjs', 'check-registry-release.mjs']) {
    it(`${script} reaches argument validation in Node`, () => {
      // An invalid tag stops before any registry, package or publication operation.
      const result = spawnSync(process.execPath, [`scripts/${script}`, '--tag', 'invalid'], {
        cwd,
        encoding: 'utf8',
        timeout: 10_000,
      })
      assert.ifError(result.error)
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /release tag must be v<semver> without build metadata/)
      assert.doesNotMatch(result.stderr, /does not provide an export/)
    })
  }

  it('release-manifest.mjs reaches argument validation in Node', () => {
    const result = spawnSync(process.execPath, ['scripts/release-manifest.mjs'], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /usage: release-manifest\.mjs/)
  })
})
