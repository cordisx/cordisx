import { link, lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { processIdentityStatus, processStartIdentity } from '../cli/supervisor-state.js'
import { lockChatExecutionThread } from './chat-execution-store-lock.js'
import type { ChatExecutionRecord } from './chat-execution-preferences.js'

interface DispatchIntent {
  schema: 'cordisx.chat-execution-dispatch/v1'
  captureId: string
  threadId: string
  ownerPid: number
  ownerStart?: string
  invalid?: true
}

interface CreationIntent {
  schema: 'cordisx.chat-execution-creation/v1'
  captureId: string
  ownerPid: number
  ownerStart?: string
  state: 'pending' | 'uncertain'
}

/** Publish without replacing another intent, even on filesystems without hard links. */
async function publishIntent(temporary: string, filename: string) {
  try {
    await link(temporary, filename)
  } catch (error) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    const contents = await readFile(temporary)
    const handle = await open(filename, 'wx', 0o600)
    try {
      await handle.writeFile(contents)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}

/** Preserve all saved choices while recording that a native effect may have happened. */
export function markRecoveredExecution(records: Record<string, ChatExecutionRecord>, threadId: string) {
  const id = JSON.stringify(['local', threadId])
  const record: ChatExecutionRecord = records[id] ?? {
    hostId: 'local',
    threadId,
    revision: 0,
    defaultsRevision: 0,
    capturedDefaults: {},
    application: 'unknown',
  }
  record.application = 'unknown'
  record.code = 'NATIVE_EFFECT_UNCERTAIN'
  records[id] = record
}

/** Persist the recorded outcome before retiring its write-ahead intent. */
export async function syncChatExecutionStore(file: string) {
  const handle = await open(file, 'r')
  try {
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

/** Retry an uncertain write under its short thread lock before retiring the durable intent. */
export async function settleUncertainExecution(input: {
  file: string
  captureId: string
  capture: { method: string; threadId?: string } | undefined
  pinned: boolean
  journal: ChatExecutionDispatchJournal
  onFailure(threadId: string | undefined): void
  persist(): Promise<void>
}) {
  const { capture, captureId, journal } = input
  try {
    if (!capture && journal.owns(captureId)) throw new Error('EXECUTION_CAPTURE_UNAVAILABLE')
    const unlock = capture?.threadId && !input.pinned
      ? await lockChatExecutionThread(input.file, 'local', capture.threadId)
      : undefined
    try {
      await input.persist()
      if (capture?.method === 'thread/start') {
        await journal.uncertainCreation(captureId)
        await journal.remove(captureId)
      } else {
        if (journal.owns(captureId)) await syncChatExecutionStore(input.file)
        await journal.remove(captureId)
      }
    } finally {
      await unlock?.()
    }
  } catch (error) {
    input.onFailure(capture?.threadId)
    throw error
  }
}

/** Durable, payload-free record of writes whose execution result is not yet known. */
export class ChatExecutionDispatchJournal {
  private readonly directory: string
  private ownerStart: Promise<string | undefined> | undefined
  private readonly own = new Map<string, string>()
  private readonly ownCreations = new Set<string>()
  private readonly failed = new Map<string, string | null>()
  constructor(private readonly filePath: string) {
    this.directory = `${filePath}.dispatch-intents`
  }
  owns(captureId: string) {
    return this.own.has(captureId) || this.ownCreations.has(captureId)
  }
  async settleCompleted(id: string, creation: boolean, accepted: boolean, identifiedThread: boolean) {
    if (creation && accepted && !identifiedThread) {
      await this.uncertainCreation(id)
      return
    }
    if (this.owns(id) && (!creation || accepted)) await syncChatExecutionStore(this.filePath)
    await this.remove(id)
  }
  assertCanSettle(captureId: string, busy: boolean) {
    if (busy || this.failed.has(captureId)) throw new Error('EXECUTION_CAPTURE_BUSY')
  }
  noteUncertain(captureId: string, threadId: string | undefined, unresolved: Set<string>) {
    const affected = threadId ?? this.own.get(captureId)
    if (affected) {
      this.failed.set(captureId, affected)
      unresolved.add(affected)
    } else if (this.ownCreations.has(captureId)) this.failed.set(captureId, null)
  }
  private creationFile(captureId: string) {
    if (!/^[A-Za-z0-9-]{1,128}$/u.test(captureId)) throw new Error('INVALID_EXECUTION_CAPTURE')
    return path.join(this.directory, `creation-${captureId}.intent`)
  }
  private file(captureId: string, threadId: string) {
    if (!/^[A-Za-z0-9-]{1,128}$/u.test(captureId)) throw new Error('INVALID_EXECUTION_CAPTURE')
    if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(threadId)) throw new Error('INVALID_THREAD')
    return path.join(this.directory, `${Buffer.from(threadId).toString('base64url')}.${captureId}.json`)
  }
  private async syncDirectory() {
    const directory = await open(this.directory, 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  }
  private async checkDirectory() {
    const info = await lstat(this.directory)
    if (
      !info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
      || typeof process.getuid === 'function' && info.uid !== process.getuid()
    ) {
      throw new Error('INVALID_EXECUTION_JOURNAL')
    }
  }
  async register(captureId: string, threadId: string) {
    if (this.own.has(captureId)) return
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await this.checkDirectory()
    const filename = this.file(captureId, threadId),
      temporary = path.join(this.directory, `.pending-${process.pid}-${randomUUID()}.tmp`)
    const ownerStart = await (this.ownerStart ??= processStartIdentity(process.pid))
    const intent: DispatchIntent = {
      schema: 'cordisx.chat-execution-dispatch/v1',
      captureId,
      threadId,
      ownerPid: process.pid,
      ...(ownerStart === undefined ? {} : { ownerStart }),
    }
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(intent))
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await publishIntent(temporary, filename)
      await this.syncDirectory()
      this.own.set(captureId, threadId)
    } finally {
      await rm(temporary, { force: true })
    }
  }
  /** A new thread has no identity before native replies. Keep its write separate from every known thread. */
  async registerCreation(captureId: string) {
    if (this.ownCreations.has(captureId)) return
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await this.checkDirectory()
    const ownerStart = await (this.ownerStart ??= processStartIdentity(process.pid))
    const intent: CreationIntent = {
      schema: 'cordisx.chat-execution-creation/v1',
      captureId,
      ownerPid: process.pid,
      ...(ownerStart === undefined ? {} : { ownerStart }),
      state: 'pending',
    }
    const temporary = path.join(this.directory, `.pending-${process.pid}-${randomUUID()}.tmp`)
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(intent))
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await publishIntent(temporary, this.creationFile(captureId))
      await this.syncDirectory()
      this.ownCreations.add(captureId)
    } finally {
      await rm(temporary, { force: true })
    }
  }
  async uncertainCreation(captureId: string) {
    if (!this.ownCreations.has(captureId)) return
    const filename = this.creationFile(captureId)
    const value = JSON.parse(await readFile(filename, 'utf8')) as CreationIntent
    const temporary = path.join(this.directory, `.pending-${process.pid}-${randomUUID()}.tmp`)
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify({ ...value, state: 'uncertain' }))
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(temporary, filename)
      await this.syncDirectory()
      this.ownCreations.delete(captureId)
    } finally {
      await rm(temporary, { force: true })
    }
  }
  /** Do not associate orphaned creations with a guessed thread or block unrelated creations. */
  async unresolvedCreations(): Promise<Array<{ captureId: string; status: 'pending' | 'unknown' }>> {
    let names: string[]
    try {
      await this.checkDirectory()
      names = await readdir(this.directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const result: Array<{ captureId: string; status: 'pending' | 'unknown' }> = []
    for (const name of names) {
      const match = /^creation-([A-Za-z0-9-]{1,128})\.intent$/u.exec(name)
      if (!match) continue
      const captureId = match[1]!, filename = this.creationFile(captureId)
      try {
        const metadata = await lstat(filename)
        if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('INVALID_EXECUTION_JOURNAL')
        const value = JSON.parse(await readFile(filename, 'utf8')) as CreationIntent
        if (
          value.schema !== 'cordisx.chat-execution-creation/v1' || value.captureId !== captureId
          || !Number.isSafeInteger(value.ownerPid) || value.ownerPid < 1
          || value.ownerStart !== undefined && typeof value.ownerStart !== 'string'
          || !['pending', 'uncertain'].includes(value.state)
        ) throw new Error('INVALID_EXECUTION_JOURNAL')
        const owner = await this.ownerStatus({
          schema: 'cordisx.chat-execution-dispatch/v1',
          captureId,
          threadId: 'creation',
          ownerPid: value.ownerPid,
          ...(value.ownerStart === undefined ? {} : { ownerStart: value.ownerStart }),
        })
        result.push({ captureId, status: value.state === 'pending' && owner === 'alive' ? 'pending' : 'unknown' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.push({ captureId, status: 'unknown' })
      }
    }
    return result
  }
  async remove(captureId: string, threadId = this.own.get(captureId)) {
    if (this.ownCreations.has(captureId)) {
      await this.checkDirectory()
      await rm(this.creationFile(captureId), { force: true })
      await this.syncDirectory()
      this.ownCreations.delete(captureId)
      this.failed.delete(captureId)
      return
    }
    if (threadId === undefined) {
      this.failed.delete(captureId)
      return
    }
    try {
      await this.checkDirectory()
      await rm(this.file(captureId, threadId))
      await this.syncDirectory()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.own.delete(captureId)
    this.failed.delete(captureId)
  }
  async entries(onlyThread?: string): Promise<DispatchIntent[]> {
    let names: string[]
    try {
      await this.checkDirectory()
      names = await readdir(this.directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const entries: DispatchIntent[] = []
    for (const name of names) {
      const temporary = /^\.pending-([1-9][0-9]*)-[A-Za-z0-9-]+\.tmp$/u.exec(name)
      if (temporary) {
        try {
          process.kill(Number(temporary[1]), 0)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
            await rm(path.join(this.directory, name), { force: true })
          }
        }
        continue
      }
      const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9-]{1,128})\.json$/u.exec(name)
      if (!match) continue
      const threadId = Buffer.from(match[1]!, 'base64url').toString('utf8'), captureId = match[2]!
      if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(threadId) || Buffer.from(threadId).toString('base64url') !== match[1]) {
        continue
      }
      if (onlyThread !== undefined && onlyThread !== threadId) continue
      const file = this.file(captureId, threadId)
      try {
        const metadata = await lstat(file)
        if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('INVALID_EXECUTION_JOURNAL')
        const value = JSON.parse(await readFile(file, 'utf8')) as DispatchIntent
        if (
          value.schema !== 'cordisx.chat-execution-dispatch/v1' || value.captureId !== captureId
          || value.threadId !== threadId
          || !Number.isSafeInteger(value.ownerPid) || value.ownerPid < 1
          || value.ownerStart !== undefined && typeof value.ownerStart !== 'string'
        ) {
          throw new Error('INVALID_EXECUTION_JOURNAL')
        }
        entries.push(value)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        entries.push({ schema: 'cordisx.chat-execution-dispatch/v1', captureId, threadId, ownerPid: 0, invalid: true })
      }
    }
    return entries
  }
  async ownerStatus(intent: DispatchIntent): Promise<'alive' | 'dead' | 'unknown'> {
    if (intent.invalid) return 'unknown'
    if (intent.ownerStart !== undefined) return await processIdentityStatus(intent.ownerPid, intent.ownerStart)
    try {
      process.kill(intent.ownerPid, 0)
      return 'unknown'
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown'
    }
  }
  /** Called while holding the thread lock. A dead owner's write is never assumed absent. */
  async recover(threadId: string, markUncertain: () => Promise<void>): Promise<boolean> {
    let known = ![...this.failed.values()].includes(threadId)
    for (const intent of await this.entries(threadId)) {
      const status = await this.ownerStatus(intent)
      if (status === 'unknown') known = false
      if (status !== 'dead') continue
      await markUncertain()
      await this.remove(intent.captureId, threadId)
    }
    return known
  }
  async recoverDead(markUncertain: (threadId: string) => Promise<void>) {
    for (const intent of await this.entries()) {
      if (!intent.invalid && await this.ownerStatus(intent) !== 'dead') continue
      const unlock = await lockChatExecutionThread(this.filePath, 'local', intent.threadId)
      try {
        // The first scan may have seen an O_EXCL fallback while it was being
        // written. Only classify corruption after the publisher's lock ends.
        const current = (await this.entries(intent.threadId)).find(entry => entry.captureId === intent.captureId)
        if (current?.invalid) await markUncertain(intent.threadId)
        else if (current) await this.recover(intent.threadId, () => markUncertain(intent.threadId))
      } finally {
        await unlock()
      }
    }
  }
  async unresolvedThreads(): Promise<Set<string>> {
    const threads = new Set([...this.failed.values()].filter((id): id is string => id !== null))
    for (const intent of await this.entries()) {
      if (!this.own.has(intent.captureId) && await this.ownerStatus(intent) === 'unknown') threads.add(intent.threadId)
    }
    return threads
  }
}
