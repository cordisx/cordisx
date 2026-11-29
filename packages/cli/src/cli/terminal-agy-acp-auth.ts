import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** ACP requires its own gateway auth setting. Keep it scoped to this process. */
export async function prepareAgyAcpGatewayAuth(homeDir: string, env: NodeJS.ProcessEnv) {
  const sourceRoot = env.GEMINI_HOME || path.join(homeDir, '.gemini')
  const source = path.join(sourceRoot, 'antigravity-acp', 'settings.json')
  let settings: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(await readFile(source, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid settings')
    settings = parsed as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Cannot read Antigravity ACP settings; selected service was not started')
    }
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-agy-acp-'))
  try {
    const target = path.join(directory, 'antigravity-acp')
    await mkdir(target, { mode: 0o700 })
    await writeFile(path.join(target, 'settings.json'), JSON.stringify({ ...settings, auth: { type: 'gateway' } }), {
      mode: 0o600,
      flag: 'wx',
    })
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  return { directory, close: () => rm(directory, { recursive: true, force: true }) }
}
