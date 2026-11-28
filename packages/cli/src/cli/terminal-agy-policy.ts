import { readFile } from 'node:fs/promises'
import path from 'node:path'

type ReadText = (filename: string) => Promise<string>

/**
 * Antigravity merges gateway settings from administrator and user files.
 * Administrator values override the launch environment, while user fields can
 * fill fields the environment does not own. Do not send a selected service's
 * credentials until the existing gateway settings are known not to redirect it.
 */
export async function assertAgyGatewayPolicy(options: {
  readonly platform: NodeJS.Platform
  readonly homeDir: string
  readonly env: NodeJS.ProcessEnv
  readonly surface?: 'cli' | 'acp'
  readonly readText?: ReadText
}): Promise<void> {
  const admin = options.platform === 'darwin'
    ? '/Library/Application Support/Antigravity/admin_settings.json'
    : options.platform === 'linux'
    ? '/etc/antigravity/admin_settings.json'
    : options.platform === 'win32' && options.env.PROGRAMDATA
    ? path.win32.join(options.env.PROGRAMDATA, 'Antigravity', 'admin_settings.json')
    : undefined
  if (!admin) throw new Error('Cannot verify Antigravity gateway policy on this platform')
  const read = options.readText ?? (filename => readFile(filename, 'utf8'))
  const files = options.surface === 'acp'
    ? [admin]
    : [admin, path.join(options.homeDir, '.antigravity', 'settings.json')]
  for (const filename of files) {
    let contents: string
    try {
      contents = await read(filename)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new Error('Cannot read Antigravity gateway policy; selected service was not started')
    }
    let value: unknown
    try {
      value = JSON.parse(contents)
    } catch {
      throw new Error('Cannot interpret Antigravity gateway policy; selected service was not started')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Cannot interpret Antigravity gateway policy; selected service was not started')
    }
    const config = value as Record<string, unknown>
    if (config.gateway !== undefined || config.models !== undefined) {
      throw new Error('Existing Antigravity gateway policy may override the selected service; no session was started')
    }
  }
}
