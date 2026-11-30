import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { type AgentCreatePolicy, agentCreatePolicyKey, normalizeAgentCreatePolicy } from '../agent-create-policy.js'

/** Separate ledger keeps older Host versions able to read their existing Home configuration. */
function location(configPath: string, profileId: string): string {
  if (!path.isAbsolute(configPath) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(profileId)) {
    throw new Error('Agent creation policy store is unavailable')
  }
  const key = createHash('sha256').update(configPath).update('\0').update(profileId).digest('hex')
  return path.join(path.dirname(configPath), 'state', 'agent-create-policies', `${key}.json`)
}

export async function readAgentCreatePolicies(
  configPath: string,
  profileId: string,
): Promise<readonly AgentCreatePolicy[]> {
  const file = location(configPath, profileId)
  const raw = await readFile(file, 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (raw === undefined) return []
  if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error('Agent creation policy store is unavailable')
  const value: unknown = JSON.parse(raw)
  if (!Array.isArray(value) || value.length > 4096) throw new Error('Agent creation policy store is unavailable')
  const records = value.map(item => normalizeAgentCreatePolicy(item))
  if (
    records.some(item => item.key.profileId !== profileId)
    || new Set(records.map(agentCreatePolicyKey)).size !== records.length
  ) {
    throw new Error('Agent creation policy store is unavailable')
  }
  return records
}

/** Call only while holding the associated Home configuration write lock. */
export async function writeAgentCreatePolicies(
  configPath: string,
  profileId: string,
  input: readonly AgentCreatePolicy[],
): Promise<void> {
  const file = location(configPath, profileId)
  const records = input.map(item => normalizeAgentCreatePolicy(item))
  if (
    records.some(item => item.key.profileId !== profileId)
    || new Set(records.map(agentCreatePolicyKey)).size !== records.length
  ) {
    throw new Error('Agent creation policy store is unavailable')
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`
  let renamed = false
  try {
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(records))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
    renamed = true
    const directory = await open(path.dirname(file), 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  } finally {
    if (!renamed) await unlink(temp).catch(() => undefined)
  }
}
