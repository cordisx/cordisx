import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** A model service key: the launch environment first, then the CordisX config. */
export async function configuredSecret(
  cordisxHomeDir: string,
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): Promise<string | undefined> {
  if (environment[name]) return environment[name]
  try {
    const config = JSON.parse(await readFile(path.join(cordisxHomeDir, 'config.json'), 'utf8')) as Record<
      string,
      unknown
    >
    const entries = Array.isArray(config?.environmentVariables) ? config.environmentVariables : []
    const entry = entries.find((value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const row = value as Record<string, unknown>
      return row.name === name && row.enabled !== false
    }) as Record<string, unknown> | undefined
    const value = entry?.value
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 16_384 ? value : undefined
  } catch {
    return undefined
  }
}
