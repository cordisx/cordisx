import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { npmPackItem } from './npm-pack-report.mjs'
import { protocolTarballUrl, protocolVersion, verifyProtocolTarball } from './protocol-release-pin.mjs'
import { run } from './sdk-build-tools.mjs'

export async function fetchPublishedProtocol(output) {
  await mkdir(output, { recursive: true })
  const report = JSON.parse(
    await run('npm', [
      'pack',
      '--ignore-scripts',
      '--json',
      '--registry=https://registry.npmjs.org',
      protocolTarballUrl,
    ], output),
  )
  const artifact = npmPackItem(report, '@cordisx/protocol')
  if (artifact.name !== '@cordisx/protocol' || artifact.version !== protocolVersion) {
    throw new Error('Unexpected Protocol tarball metadata')
  }
  const file = path.join(output, artifact.filename)
  await verifyProtocolTarball(file)
  return file
}
