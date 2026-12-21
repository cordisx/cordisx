import { constants } from 'node:fs'
import { link, open, readFile } from 'node:fs/promises'

export function isHardLinkUnsupportedError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') return true
  // Android SELinux denies link(2) in untrusted_app directories with EACCES/EPERM.
  return platform === 'android' && (code === 'EACCES' || code === 'EPERM')
}

/**
 * Publish a prepared temporary file without replacing an existing target.
 * Falls back to atomic O_CREAT|O_EXCL|O_NOFOLLOW when hard links are unavailable.
 */
export async function publishFileExclusive(
  temporary: string,
  target: string,
  mode = 0o600,
  options: { readonly platform?: NodeJS.Platform; readonly sync?: boolean } = {},
): Promise<void> {
  try {
    await link(temporary, target)
  } catch (error) {
    if (!isHardLinkUnsupportedError(error, options.platform)) throw error
    const contents = await readFile(temporary)
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
    const handle = await open(target, flags, mode)
    try {
      await handle.writeFile(contents)
      if (options.sync) await handle.sync()
    } finally {
      await handle.close()
    }
  }
}
