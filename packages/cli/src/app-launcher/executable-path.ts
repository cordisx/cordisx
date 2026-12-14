import path from 'node:path'

/** Retain only absolute executable search directories, never shell code or other environment values. */
export function capturedAppExecutablePath(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (value.length > 32768 || /[\0\r\n]/u.test(value)) throw new Error('Invalid CordisX App executable PATH')
  const directories = [...new Set(value.split(path.delimiter).filter(item => item !== '' && path.isAbsolute(item)))]
  return directories.length ? directories.join(path.delimiter) : undefined
}

export function appExecutablePath(node: string, saved: string | undefined, inherited: string | undefined): string {
  const search = capturedAppExecutablePath(saved ?? inherited)
  return [
    ...new Set([
      path.dirname(node),
      ...(search?.split(path.delimiter) ?? []),
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ]),
  ].join(path.delimiter)
}

/** An unattended updater must not discard command directories captured by an earlier install. */
export function mergedCapturedAppExecutablePath(
  current: string | undefined,
  saved: string | undefined,
): string | undefined {
  const directories = [current, saved].flatMap(value => capturedAppExecutablePath(value)?.split(path.delimiter) ?? [])
  return capturedAppExecutablePath([...new Set(directories)].join(path.delimiter))
}
