import { CordisXCliParseError } from './parse-error.js'

export interface RefreshShortcutInvocation {
  readonly action: 'app'
  readonly subcommand: 'refresh-shortcut'
  readonly app?: string
  readonly profile?: string
  readonly json: boolean
  readonly restorePrevious?: true
}

/** This maintenance command accepts explicit profile selection and no launch options. */
export function parseRefreshShortcut(
  args: readonly string[],
  profileId: RegExp,
): RefreshShortcutInvocation | { readonly action: 'help' } {
  if (args.includes('--help') || args.includes('-h')) return { action: 'help' }
  const flags: readonly string[] = args.filter(arg => arg === '--json' || arg === '--previous')
  const positional = args.filter(arg => !flags.includes(arg))
  const [app, profile] = positional
  if (
    positional.length > 2 || positional.some(value => !profileId.test(value)) || new Set(flags).size !== flags.length
  ) {
    throw new CordisXCliParseError(
      'unexpected-positional',
      'Expected cordisx app refresh-shortcut [app] [profile] [--previous] [--json]',
    )
  }
  return {
    action: 'app',
    subcommand: 'refresh-shortcut',
    ...(app && { app }),
    ...(profile && { profile }),
    json: args.includes('--json'),
    ...(flags.includes('--previous') ? { restorePrevious: true } : {}),
  }
}
