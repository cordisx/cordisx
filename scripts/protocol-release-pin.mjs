import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const protocolVersion = '0.1.0-beta.25'
export const protocolTarballUrl = `https://registry.npmjs.org/@cordisx/protocol/-/protocol-${protocolVersion}.tgz`
export const protocolIntegrity =
  'sha512-IN/fjWmMeFmfrZNPamb0dAdwg8LMl+3berjZ0sW8lYA1mwoQonq+R5t09t0vheS1p5e9epAdbiQrNV3787vrFg=='

export function verifyProtocolLock(lock) {
  for (const location of ['', 'packages/cli', 'packages/channel-runtime']) {
    if (lock.packages?.[location]?.dependencies?.['@cordisx/protocol'] !== protocolVersion) {
      throw new Error(`Protocol dependency must pin ${protocolVersion} in ${location || 'root'} lock entry`)
    }
  }
  const entry = lock.packages['node_modules/@cordisx/protocol']
  if (
    entry?.version !== protocolVersion || entry.resolved !== protocolTarballUrl || entry.integrity !== protocolIntegrity
  ) {
    throw new Error('Protocol lock must identify the exact published npm tarball and integrity')
  }
}

export async function verifyProtocolTarball(file) {
  const integrity = `sha512-${createHash('sha512').update(await readFile(file)).digest('base64')}`
  if (integrity !== protocolIntegrity) throw new Error('Protocol tarball differs from the published npm artifact')
}
