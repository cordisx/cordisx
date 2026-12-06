import { createPackage, getRawHeader } from '@electron/asar'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { checkNativeReleaseIntegrity } from '../packages/cli/scripts/check-native-release-integrity.mjs'

it.skipIf(process.platform !== 'darwin')(
  'verifies signed split archive declarations as well as the bundle signature',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-signed-archive-'))
    try {
      const app = path.join(root, 'Fixture.app')
      const contents = path.join(app, 'Contents')
      const resources = path.join(contents, 'Resources')
      const executable = path.join(contents, 'MacOS')
      const source = path.join(root, 'source')
      await Promise.all([resources, executable, source].map(dir => mkdir(dir, { recursive: true })))
      await copyFile('/usr/bin/true', path.join(executable, 'fixture'))
      await writeFile(path.join(source, 'fixture.txt'), 'static fixture')
      const archive = path.join(resources, 'app.asar')
      await createPackage(source, archive)
      await copyFile(archive, path.join(resources, 'webview.asar'))
      const hash = createHash('sha256').update(getRawHeader(archive).headerString).digest('hex')
      const sign = async (webviewHash: string) => {
        const values = {
          CFBundleIdentifier: 'org.example.cordisx-test.release',
          CFBundleExecutable: 'fixture',
          CFBundleName: 'Fixture',
          CFBundlePackageType: 'APPL',
          CFBundleVersion: '1',
          CFBundleShortVersionString: '1',
          ElectronAsarIntegrity: {
            'Resources/app.asar': { algorithm: 'SHA256', hash },
            'Resources/webview.asar': { algorithm: 'SHA256', hash: webviewHash },
          },
        }
        // Write a valid plist so codesign can recognize the synthetic App directory.
        const plist = path.join(contents, 'Info.plist')
        await writeFile(plist, JSON.stringify(values))
        execFileSync('/usr/bin/plutil', ['-convert', 'xml1', plist])
        execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', app], { stdio: 'ignore' })
      }
      await sign(hash)
      expect(checkNativeReleaseIntegrity(app).archives).toEqual([
        { name: 'Resources/app.asar', sha256: hash },
        { name: 'Resources/webview.asar', sha256: hash },
      ])
      await sign('0'.repeat(64))
      expect(() => checkNativeReleaseIntegrity(app)).toThrow('differs from its signed declaration')
      await writeFile(path.join(resources, 'app.asar'), 'changed after signing')
      expect(() => checkNativeReleaseIntegrity(app)).toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
