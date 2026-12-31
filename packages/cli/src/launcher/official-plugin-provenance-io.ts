import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

const MAX_JSON_BYTES = 16 * 1024 * 1024

export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const metadata = await lstat(directory)
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`Official plugin provenance directory must be a real directory: ${directory}`)
  }
  if (process.platform !== 'win32') await chmod(directory, 0o700)
}

export async function readPrivateJsonFile(filePath: string): Promise<unknown | undefined> {
  let metadata
  try {
    metadata = await lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size > MAX_JSON_BYTES) {
    throw new Error(`Official plugin provenance state is invalid: ${filePath}`)
  }
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  const handle = await open(filePath, constants.O_RDONLY | noFollow)
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino) {
      throw new Error('Official plugin provenance file changed while opening')
    }
    return JSON.parse(await handle.readFile('utf8')) as unknown
  } finally {
    await handle.close()
  }
}

export async function writePrivateJsonFile(filePath: string, value: unknown): Promise<void> {
  const directory = path.dirname(filePath)
  await ensurePrivateDirectory(directory)
  const temporary = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
  let published = false
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    try {
      const target = await lstat(filePath)
      if (target.isSymbolicLink() || !target.isFile()) {
        throw new Error('Refusing to replace non-regular official provenance state file')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await rename(temporary, filePath)
    published = true
    if (process.platform !== 'win32') await chmod(filePath, 0o600)
  } finally {
    await handle.close().catch(() => undefined)
    if (!published) await unlink(temporary).catch(() => undefined)
  }
}
