import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
interface ModelIndexData {
  readonly version: 1
  readonly sessions: Readonly<Record<string, string>>
}

export class SessionModelIndex {
  private readonly values = new Map<string, string>()
  private loaded = false
  private writeOperation = Promise.resolve()
  private readonly file: string

  constructor(directory: string) {
    this.file = path.join(directory, 'cordisx-session-models.v1.json')
  }

  async get(sessionId: string): Promise<string | undefined> {
    await this.load()
    return this.values.get(sessionId)
  }

  async set(sessionId: string, modelId: string): Promise<void> {
    await this.load()
    this.values.set(sessionId, modelId)
    const write = this.writeOperation.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const temporary = `${this.file}.${randomUUID()}.tmp`
      await writeFile(
        temporary,
        `${
          JSON.stringify(
            { version: 1, sessions: Object.fromEntries([...this.values].sort()) } satisfies ModelIndexData,
            null,
            2,
          )
        }\n`,
        { mode: 0o600 },
      )
      await rename(temporary, this.file)
    })
    this.writeOperation = write.catch(() => undefined)
    await write
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as ModelIndexData
      if (
        parsed.version !== 1 || parsed.sessions === null || typeof parsed.sessions !== 'object'
        || Array.isArray(parsed.sessions)
      ) return
      for (const [sessionId, modelId] of Object.entries(parsed.sessions)) {
        if (sessionId.length > 0 && typeof modelId === 'string' && modelId.length > 0) {
          this.values.set(sessionId, modelId)
        }
      }
    } catch {
      // Missing or malformed host metadata makes model identity unknown; it never changes provider routing.
    }
  }
}
