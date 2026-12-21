import { randomBytes, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { publishFileExclusive } from '../launcher/exclusive-file-publish.js'
import type { RuntimeApprovalAudit, RuntimeApprovalAuditInput } from '../launcher/runtime-approval-audit.js'

const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
const bounded = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value)

function normalize(
  value: unknown,
): RuntimeApprovalAuditInput & { readonly attemptId: string; readonly recordedAt: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('runtime-approval-journal-unavailable')
  }
  const item = value as Record<string, unknown>
  const keys = ['version', 'attemptId', 'id', 'threadId', 'turnId', 'method', 'source', 'decision', 'recordedAt']
  if (
    Object.keys(item).length !== keys.length || Object.keys(item).some(key => !keys.includes(key)) || item.version !== 1
    || typeof item.id !== 'string' || !idPattern.test(item.id)
    || typeof item.attemptId !== 'string' || !idPattern.test(item.attemptId)
    || !bounded(item.threadId) || !bounded(item.turnId)
    || !bounded(item.method) || !/^[A-Za-z0-9/_.-]+$/u.test(item.method)
    || !['web', 'codex', 'channel'].includes(String(item.source))
    || !['accept', 'acceptForSession', 'decline'].includes(String(item.decision))
    || typeof item.recordedAt !== 'string' || !Number.isFinite(Date.parse(item.recordedAt))
    || new Date(item.recordedAt).toISOString() !== item.recordedAt
  ) throw new Error('runtime-approval-journal-unavailable')
  return {
    id: item.id,
    attemptId: item.attemptId,
    threadId: item.threadId,
    turnId: item.turnId,
    method: item.method,
    source: item.source as RuntimeApprovalAuditInput['source'],
    decision: item.decision as RuntimeApprovalAuditInput['decision'],
    recordedAt: item.recordedAt,
  }
}

/** Private, write-ahead provenance without command text, credentials or message content. */
export class RuntimeApprovalJournal implements RuntimeApprovalAudit {
  private readonly directory: string
  constructor(private readonly input: { readonly homeDir: string; readonly profileId: string }) {
    if (!path.isAbsolute(input.homeDir) || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(input.profileId)) {
      throw new Error('runtime-approval-journal-unavailable')
    }
    this.directory = path.join(input.homeDir, 'state', 'profiles', input.profileId, 'runtime-approvals')
  }

  private privateEntry(stat: Stats, directory: boolean): void {
    const uid = typeof process.geteuid === 'function' ? process.geteuid() : undefined
    if (
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) || stat.isSymbolicLink()
      || uid !== undefined && stat.uid !== uid || (stat.mode & 0o077) !== 0
    ) throw new Error('runtime-approval-journal-unavailable')
  }

  private async prepare(): Promise<void> {
    const directories = [
      this.input.homeDir,
      path.join(this.input.homeDir, 'state'),
      path.join(this.input.homeDir, 'state', 'profiles'),
      path.join(this.input.homeDir, 'state', 'profiles', this.input.profileId),
      this.directory,
    ]
    for (const [index, directory] of directories.entries()) {
      let created = false
      if (index > 0) {
        await mkdir(directory, { mode: 0o700 }).then(() => {
          created = true
        }).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        })
      }
      this.privateEntry(await lstat(directory), true)
      if (created) {
        const parent = await open(path.dirname(directory), constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          await parent.sync()
        } finally {
          await parent.close()
        }
      }
    }
  }

  private async write(name: string, value: unknown): Promise<void> {
    await this.prepare()
    const data = JSON.stringify(value)
    if (Buffer.byteLength(data) > 4096) throw new Error('runtime-approval-journal-unavailable')
    const temporary = path.join(this.directory, `.pending-${randomBytes(16).toString('hex')}`)
    const file = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    )
    let closed = false
    try {
      this.privateEntry(await file.stat(), false)
      await file.writeFile(data)
      await file.sync()
      await file.close()
      closed = true
      await publishFileExclusive(temporary, path.join(this.directory, name), 0o600, { sync: true })
    } finally {
      if (!closed) await file.close().catch(() => undefined)
      await unlink(temporary).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
    const directory = await open(this.directory, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  }

  async begin(input: RuntimeApprovalAuditInput) {
    const record = normalize({ version: 1, ...input, attemptId: randomUUID(), recordedAt: new Date().toISOString() })
    await this.write(`${record.attemptId}.json`, { version: 1, ...record })
    return {
      finish: async (outcome: 'submitted' | 'unknown' | 'not-dispatched') =>
        await this.write(`${record.attemptId}.${outcome}.json`, { version: 1, id: record.attemptId, outcome }),
      settle: async (outcome: 'resolved' | 'cancelled') =>
        await this.write(`${record.attemptId}.${outcome}.json`, { version: 1, id: record.attemptId, outcome }),
    }
  }

  private async receipt(id: string, outcome: string, files: Set<string>): Promise<boolean> {
    const name = `${id}.${outcome}.json`
    if (!files.has(name)) return false
    const file = await open(path.join(this.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = await file.stat()
      this.privateEntry(stat, false)
      if (stat.size > 1024) throw new Error('runtime-approval-journal-unavailable')
      const value: unknown = JSON.parse(await file.readFile('utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('runtime-approval-journal-unavailable')
      }
      const record = value as Record<string, unknown>
      if (
        Object.keys(record).length !== 3 || record.version !== 1 || record.id !== id || record.outcome !== outcome
      ) throw new Error('runtime-approval-journal-unavailable')
      return true
    } finally {
      await file.close()
    }
  }

  async recent() {
    await this.prepare()
    const names = await readdir(this.directory), files = new Set(names)
    const results: (RuntimeApprovalAuditInput & { state: 'resolved' | 'cancelled' | 'unknown'; recordedAt: string })[] =
      []
    for (const name of names) {
      const match = /^([a-f0-9-]{36})\.json$/u.exec(name)
      if (!match || !idPattern.test(match[1]!)) continue
      if (await this.receipt(match[1]!, 'not-dispatched', files)) continue
      const file = await open(path.join(this.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
      let record: ReturnType<typeof normalize>
      try {
        const stat = await file.stat()
        this.privateEntry(stat, false)
        if (stat.size > 4096) throw new Error('runtime-approval-journal-unavailable')
        record = normalize(JSON.parse(await file.readFile('utf8')))
      } finally {
        await file.close()
      }
      if (record.attemptId !== match[1]) throw new Error('runtime-approval-journal-unavailable')
      const resolved = await this.receipt(record.attemptId, 'resolved', files)
      const cancelled = await this.receipt(record.attemptId, 'cancelled', files)
      results.push({
        ...record,
        state: resolved ? 'resolved' : cancelled ? 'cancelled' : 'unknown',
      })
    }
    return results.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt)).slice(0, 100)
  }
}
