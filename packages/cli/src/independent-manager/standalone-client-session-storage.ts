const tokenPattern = /^[a-f0-9]{64}$/u
const resumeStorageKey = 'cordisx-manager-resume-id'
const resumeAttemptStorageKey = 'cordisx-manager-resume-attempt'
const entryStorageKey = 'cordisx-manager-entry-attempt'

/** Tab-scoped entry & resume handle storage for standalone Manager recovery. */
export function createStandaloneSessionStorage(browser: Window) {
  const entryAttempt = (): string | undefined => {
    try {
      const existing = browser.sessionStorage.getItem(entryStorageKey)
      if (existing && tokenPattern.test(existing)) return existing
      const bytes = browser.crypto.getRandomValues(new Uint8Array(32))
      const value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
      browser.sessionStorage.setItem(entryStorageKey, value)
      return value
    } catch {
      return undefined
    }
  }
  const forgetEntryAttempt = () => {
    try {
      browser.sessionStorage.removeItem(entryStorageKey)
    } catch { /* storage may be disabled */ }
  }
  const readResumeId = (): string | undefined => {
    try {
      const value = browser.sessionStorage.getItem(resumeStorageKey)
      return value && tokenPattern.test(value) ? value : undefined
    } catch {
      return undefined
    }
  }
  const resumeAttempt = (id: string): string | undefined => {
    try {
      const prefix = `${id}:`
      const existing = browser.sessionStorage.getItem(resumeAttemptStorageKey)
      const attempt = existing?.startsWith(prefix) ? existing.slice(prefix.length) : undefined
      if (attempt && tokenPattern.test(attempt)) return attempt
      const bytes = browser.crypto.getRandomValues(new Uint8Array(32))
      const value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
      browser.sessionStorage.setItem(resumeAttemptStorageKey, `${prefix}${value}`)
      return value
    } catch {
      return undefined
    }
  }
  const forgetResumeAttempt = (id: string | undefined) => {
    if (!id) return
    try {
      if (browser.sessionStorage.getItem(resumeAttemptStorageKey)?.startsWith(`${id}:`)) {
        browser.sessionStorage.removeItem(resumeAttemptStorageKey)
      }
    } catch { /* storage may be disabled */ }
  }
  const saveResumeId = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || !tokenPattern.test(value)) return undefined
    try {
      browser.sessionStorage.setItem(resumeStorageKey, value)
      return value
    } catch {
      return undefined
    }
  }
  const forgetResumeId = (resumeId: string | undefined) => {
    try {
      if (browser.sessionStorage.getItem(resumeStorageKey) === resumeId) {
        browser.sessionStorage.removeItem(resumeStorageKey)
      }
    } catch { /* storage may be disabled */ }
    forgetResumeAttempt(resumeId)
  }
  return {
    entryAttempt,
    forgetEntryAttempt,
    readResumeId,
    resumeAttempt,
    forgetResumeAttempt,
    saveResumeId,
    forgetResumeId,
  }
}
