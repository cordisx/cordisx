import type { Server } from 'node:http'
import type { ManagerRecoveryStore } from './manager-recovery-store.js'

/** Keep a service-owned local Web origin stable across owner restarts. */
export async function listenManagerWeb(server: Server, recovery?: ManagerRecoveryStore): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(recovery?.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MANAGER_LISTEN_FAILED')
  try {
    recovery?.setPort(address.port)
  } catch (error) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw error
  }
  return `http://127.0.0.1:${address.port}`
}

/** Bind an optional deployer-configured LAN/public HTTP listener (never allowing direct loopback auth). */
export async function listenManagerWebPublic(
  server: Server,
  host: string,
  port: number,
): Promise<{ readonly host: string; readonly port: number }> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MANAGER_PUBLIC_LISTEN_FAILED')
  return { host: address.address, port: address.port }
}
