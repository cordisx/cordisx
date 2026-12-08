import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import path from 'node:path'
import { getRawHeader } from '@electron/asar'

/** Read-only macOS release check. The signature seals the plist and bundle resources. */
export function checkNativeReleaseIntegrity(app) {
  if (process.platform !== 'darwin') throw new Error('Installed App signature verification requires macOS')
  const bundle = path.resolve(app)
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', bundle], { stdio: 'ignore' })
  const contents = path.join(bundle, 'Contents')
  const declared = JSON.parse(execFileSync('/usr/bin/plutil', [
    '-extract',
    'ElectronAsarIntegrity',
    'json',
    '-o',
    '-',
    path.join(contents, 'Info.plist'),
  ], { encoding: 'utf8' }))
  const verified = []
  for (const name of ['Resources/app.asar', 'Resources/webview.asar']) {
    const file = path.join(contents, name)
    const entry = lstatSync(file, { throwIfNoEntry: false })
    if (name === 'Resources/webview.asar' && !entry && !Object.hasOwn(declared, name)) continue
    if (!entry?.isFile() || declared[name]?.algorithm !== 'SHA256') {
      throw new Error('Missing or invalid signed application archive declaration')
    }
    const digest = createHash('sha256').update(getRawHeader(file).headerString).digest('hex')
    if (digest !== declared[name].hash) {
      throw new Error('Application archive header differs from its signed declaration')
    }
    verified.push({ name, sha256: digest })
  }
  return { signature: 'verified', archives: verified }
}
