import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { acquireKernelOperationLock } from './kernel-operation-lock.js'

type Data = Record<string, unknown>
export interface ChannelAgentCodexSession {
  readonly sessionId: string
  readonly owner: string
  readonly projectId: string
  readonly cwd: string
  readonly providerId: string
  readonly model: string
  readonly state: 'preparing' | 'ready' | 'uncertain'
}
type Intent = {
  readonly version: 1
  readonly owner: string
  readonly operationId: string
  readonly fingerprint: string
  readonly result: Data
}
const object = (value: unknown): Data | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined
const identifier = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/u.test(value)
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Profile-local ownership and write-ahead intents; a restart never replays an uncertain effect. */
export class ChannelAgentCodexStore {
  private constructor(private readonly directory: string) {}

  static async open(directory: string) {
    if (!path.isAbsolute(directory)) throw new Error('AGENT_SESSION_STORE_INVALID')
    for (const part of [directory, path.join(directory, 'operations'), path.join(directory, 'sessions')]) {
      await mkdir(part, { recursive: true, mode: 0o700 })
      const stat = await lstat(part)
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
        throw new Error('AGENT_SESSION_STORE_INVALID')
      }
    }
    return new ChannelAgentCodexStore(directory)
  }

  private async read(file: string): Promise<Data | undefined> {
    try {
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > 128 * 1024) throw new Error('AGENT_SESSION_STORE_INVALID')
        const value = object(JSON.parse(await handle.readFile('utf8')))
        if (!value) throw new Error('AGENT_SESSION_STORE_INVALID')
        return value
      } finally {
        await handle.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async replace(file: string, value: unknown) {
    const temporary = `${file}.${randomUUID()}.tmp`
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(value))
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(temporary, file)
      const directory = await open(path.dirname(file), 'r')
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async reserve(owner: string, operationId: string, descriptor: unknown) {
    if (!identifier(owner) || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(operationId)) {
      throw new Error('AGENT_SESSION_OPERATION_INVALID')
    }
    const file = path.join(this.directory, 'operations', `${hash([owner, operationId])}.json`)
    const fingerprint = hash(descriptor)
    const intent: Intent = {
      version: 1,
      owner,
      operationId,
      fingerprint,
      result: { status: 'reconciliation-required', reason: 'native-operation-unconfirmed', operationId },
    }
    try {
      const handle = await open(file, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify(intent))
        await handle.sync()
      } finally {
        await handle.close()
      }
      const directory = await open(path.dirname(file), 'r')
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
      return { claimed: true as const, file, intent }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const prior = await this.read(file)
      if (
        prior?.version !== 1 || prior.owner !== owner || prior.operationId !== operationId
        || !object(prior.result) || typeof prior.fingerprint !== 'string'
      ) throw new Error('AGENT_SESSION_STORE_INVALID')
      return {
        claimed: false as const,
        result: prior.fingerprint === fingerprint
          ? { ...object(prior.result), repeated: true }
          : { status: 'rejected', reason: 'operation-id-conflict' },
      }
    }
  }

  async settle(ticket: { file: string; intent: Intent }, result: Data) {
    if (typeof result.status !== 'string') throw new Error('AGENT_SESSION_RESULT_INVALID')
    await this.replace(ticket.file, { ...ticket.intent, result: { ...result, operationId: ticket.intent.operationId } })
  }

  async saveSession(session: ChannelAgentCodexSession) {
    if (
      !identifier(session.sessionId) || !identifier(session.owner) || !identifier(session.projectId)
      || !identifier(session.providerId, 128) || !identifier(session.model) || !path.isAbsolute(session.cwd)
      || !['preparing', 'ready', 'uncertain'].includes(session.state)
    ) throw new Error('AGENT_SESSION_STORE_INVALID')
    const file = path.join(this.directory, 'sessions', `${hash(session.sessionId)}.json`)
    const handle = await open(file, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify({ version: 1, ...session }))
      await handle.sync()
    } finally {
      await handle.close()
    }
    const directory = await open(path.dirname(file), 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  }

  async session(sessionId: string): Promise<ChannelAgentCodexSession | undefined> {
    if (!identifier(sessionId)) return undefined
    const row = await this.read(path.join(this.directory, 'sessions', `${hash(sessionId)}.json`))
    if (!row) return undefined
    if (
      row.version !== 1 || row.sessionId !== sessionId || !identifier(row.owner) || !identifier(row.projectId)
      || !identifier(row.providerId, 128) || !identifier(row.model) || typeof row.cwd !== 'string'
      || !path.isAbsolute(row.cwd) || !['preparing', 'ready', 'uncertain'].includes(String(row.state))
    ) throw new Error('AGENT_SESSION_STORE_INVALID')
    return {
      sessionId,
      owner: row.owner,
      projectId: row.projectId,
      cwd: row.cwd,
      providerId: row.providerId,
      model: row.model,
      state: row.state as 'preparing' | 'ready' | 'uncertain',
    }
  }

  async markReady(session: ChannelAgentCodexSession) {
    return await this.changeState(session, 'ready')
  }

  async changeState(session: ChannelAgentCodexSession, state: ChannelAgentCodexSession['state']) {
    const current = await this.session(session.sessionId)
    if (!current || JSON.stringify(current) !== JSON.stringify(session)) {
      throw new Error('AGENT_SESSION_OWNERSHIP_CHANGED')
    }
    const next = { ...session, state }
    await this.replace(path.join(this.directory, 'sessions', `${hash(session.sessionId)}.json`), {
      version: 1,
      ...next,
    })
    return next
  }

  async lock(sessionId: string) {
    if (!identifier(sessionId)) throw new Error('AGENT_SESSION_STORE_INVALID')
    return await acquireKernelOperationLock(path.join(this.directory, 'sessions', `${hash(sessionId)}.lock`))
  }

  async sessions(owner: string) {
    const directory = path.join(this.directory, 'sessions')
    const files = await readdir(directory)
    if (files.length > 10_000) throw new Error('AGENT_SESSION_STORE_CAPACITY')
    const sessions: ChannelAgentCodexSession[] = []
    for (const file of files) {
      if (!/^[a-f0-9]{64}\.json$/u.test(file)) continue
      const row = await this.read(path.join(directory, file))
      if (!identifier(row?.sessionId) || hash(row.sessionId) + '.json' !== file) {
        throw new Error('AGENT_SESSION_STORE_INVALID')
      }
      const session = await this.session(row.sessionId)
      if (session?.owner === owner) sessions.push(session)
    }
    return sessions
  }
}
