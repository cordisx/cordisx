import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import path from 'node:path'

/** Private owner journal; one file per operation keeps incomplete writes from corrupting other task inputs. */
export class ChannelExternalInputJournal {
  constructor(private readonly directory: string) {}

  private file(operationId: string): string {
    return path.join(this.directory, `${createHash('sha256').update(operationId).digest('hex')}.json`)
  }

  async record(input: {
    readonly operationId: string
    readonly sessionId: string
    readonly message: string
    readonly source: 'web' | 'codex'
  }): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const handle = await open(this.file(input.operationId), 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify({ version: 1, ...input }))
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  async read(operationId: string, sessionId: string): Promise<string | undefined> {
    try {
      const handle = await open(this.file(operationId), constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > 1024 * 1024) return undefined
        const value: unknown = JSON.parse(await handle.readFile('utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
        const item = value as Record<string, unknown>
        if (
          Object.keys(item).length !== 5 || item.version !== 1 || item.operationId !== operationId
          || item.sessionId !== sessionId || item.source !== 'web' && item.source !== 'codex'
          || typeof item.message !== 'string' || item.message.length > 192 * 1024
        ) return undefined
        return item.message
      } finally {
        await handle.close()
      }
    } catch {
      return undefined
    }
  }
}
