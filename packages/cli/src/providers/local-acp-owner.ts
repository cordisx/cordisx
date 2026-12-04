import { createHash } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { createDefaultHomeConfig } from '../config/home-config.js'
import { ChannelAcpSessions } from '../launcher/channel-acp-sessions.js'
import { agyNativeEnvironment } from '../launcher/channel-agy-native.js'
import { ChannelConversationStore } from '../launcher/channel-conversation-store.js'
import { acquireKernelOperationLock } from '../launcher/kernel-operation-lock.js'

async function openOwner(directory: string, env: NodeJS.ProcessEnv) {
  const unlock = await acquireKernelOperationLock(path.join(directory, 'provider.mutex'))
  try {
    const store = await ChannelConversationStore.open(path.join(directory, 'sessions.json'), true)
    const runtime = new ChannelAcpSessions({
      store,
      env,
      config: async () => createDefaultHomeConfig(),
      onDispatch: () => {},
      platformToolPolicy: 'deny-requests',
    })
    return {
      store,
      runtime,
      close: async () => {
        try {
          await runtime.close()
        } finally {
          try {
            await store.close()
          } finally {
            await unlock()
          }
        }
      },
    }
  } catch (error) {
    await unlock()
    throw error
  }
}
type Lease = { fingerprint: string; references: number; owner: ReturnType<typeof openOwner>; closing?: Promise<void> }
const owners = new Map<string, Lease>()
/** Staging another Fleet generation must not lock out its predecessor or create a second writer. */
export async function acquireAcpOwner(root: string, env: NodeJS.ProcessEnv) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const directory = await realpath(root)
  const fingerprint = createHash('sha256').update(
    JSON.stringify(Object.entries(agyNativeEnvironment(env)).sort(([a], [b]) => a.localeCompare(b))),
  ).digest('hex')
  let entry = owners.get(directory)
  if (entry?.closing) {
    await entry.closing
    return await acquireAcpOwner(directory, env)
  }
  if (entry && entry.fingerprint !== fingerprint) {
    throw Error('Runtime identity changed while the previous owner is active')
  }
  if (!entry) {
    entry = { fingerprint, references: 0, owner: openOwner(directory, env) }
    owners.set(directory, entry)
  }
  const lease = entry
  lease.references++
  let released = false
  const release = async () => {
    if (released) return
    released = true
    if (--lease.references) return
    lease.closing = lease.owner.then(o => o.close(), () => {}).finally(() => {
      if (owners.get(directory) === lease) owners.delete(directory)
    })
    await lease.closing
  }
  try {
    const owner = await lease.owner
    return { store: owner.store, runtime: owner.runtime, release }
  } catch (error) {
    await release()
    throw error
  }
}
