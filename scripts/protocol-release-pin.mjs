import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const protocolVersion = '1.1.0'
export const protocolRange = `^${protocolVersion}`
export const protocolTarballUrl = `https://registry.npmjs.org/@cordisx/protocol/-/protocol-${protocolVersion}.tgz`
export const protocolIntegrity =
  'sha512-cK6fJAgQ6nSBfze4zOstIGYisuHQtpmCtr9JpchpmWOT1d98MCe86FchDT5naKVAR84E0tv0AmO31VHWhDCwAQ=='

export function verifyProtocolLock(lock) {
  for (const location of ['', 'packages/cli', 'packages/channel-runtime']) {
    if (lock.packages?.[location]?.dependencies?.['@cordisx/protocol'] !== protocolRange) {
      throw new Error(`Protocol dependency must declare ${protocolRange} in ${location || 'root'} lock entry`)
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
