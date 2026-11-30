import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const fields = (value: unknown, required: readonly string[]) => {
  const properties = object(object(value).properties)
  return required.every(name => Object.hasOwn(properties, name))
}

/** A missing or different experimental schema never prevents ordinary Channel startup. */
export function headlessDynamicSchemaSupported(start: unknown, call: unknown, response: unknown): boolean {
  const row = object(start), specs = object(object(row.definitions).DynamicToolSpec).oneOf
  const functionSpec = Array.isArray(specs) && specs.some(spec => {
    const item = object(spec), properties = object(item.properties)
    return Array.isArray(object(properties.type).enum)
      && (object(properties.type).enum as unknown[]).includes('function')
      && ['name', 'description', 'inputSchema', 'type'].every(name => Object.hasOwn(properties, name))
  })
  return fields(start, ['dynamicTools']) && functionSpec
    && fields(call, ['threadId', 'turnId', 'tool', 'arguments']) && fields(response, ['success', 'contentItems'])
}

export async function headlessDynamicToolsAvailable(input: {
  executable: string
  cwd: string
  home: string
  environment: NodeJS.ProcessEnv
}): Promise<boolean> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-dynamic-schema-')).catch(() => undefined)
  if (!directory) return false
  try {
    await promisify(execFile)(input.executable, [
      'app-server',
      'generate-json-schema',
      '--experimental',
      '--out',
      directory,
    ], {
      cwd: input.cwd,
      env: {
        HOME: input.home,
        PATH: input.environment.PATH,
        ...(input.environment.SYSTEMROOT ? { SYSTEMROOT: input.environment.SYSTEMROOT } : {}),
      },
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    })
    const names = ['v2/ThreadStartParams.json', 'DynamicToolCallParams.json', 'DynamicToolCallResponse.json']
    const documents = await Promise.all(names.map(async name => {
      const file = path.join(directory, name)
      const info = await lstat(file)
      if (!info.isFile() || info.size > 1024 * 1024) throw new Error('SCHEMA_UNAVAILABLE')
      return JSON.parse(await readFile(file, 'utf8'))
    }))
    return headlessDynamicSchemaSupported(documents[0], documents[1], documents[2])
  } catch {
    return false
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}
