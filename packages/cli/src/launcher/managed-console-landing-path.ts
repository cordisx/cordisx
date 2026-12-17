export const MANAGED_CONSOLE_LANDING_PATH_PATTERN =
  '^/(?:[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*(?:/[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*)*)?$'

const MANAGED_CONSOLE_LANDING_PATH = new RegExp(MANAGED_CONSOLE_LANDING_PATH_PATTERN, 'u')
export const MAX_MANAGED_CONSOLE_LANDING_PATH_LENGTH = 256

export function isValidManagedConsoleLandingPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_MANAGED_CONSOLE_LANDING_PATH_LENGTH
    && MANAGED_CONSOLE_LANDING_PATH.test(value)
}

export function validateManagedConsoleLandingPath(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (!isValidManagedConsoleLandingPath(value)) throw new Error(`${label} is invalid`)
  return value
}
