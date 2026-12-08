import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const protocolVersion = '0.1.0-beta.26'
export const protocolTarballUrl = `https://registry.npmjs.org/@cordisx/protocol/-/protocol-${protocolVersion}.tgz`
export const protocolIntegrity =
  'sha512-XJ5z4QXDOe0k1oe+1PmctOk+Dnqg8jOVoa0crPAzWu2v+cxgke9Ex72FCb2VIEcNSVmuSZe+wVFuxIxWbHIbhQ=='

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
