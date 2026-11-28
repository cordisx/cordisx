import { createHash } from 'node:crypto'
import path from 'node:path'

/** Stable, profile-specific runtime state, distinct even for profiles sharing one HOME. */
export function channelExternalRuntimeHome(home: string, profile: string) {
  if (!path.isAbsolute(home) || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(profile)) {
    throw new Error('CHANNEL_RUNTIME_HOME_INVALID')
  }
  const identity = createHash('sha256').update(JSON.stringify([path.resolve(home), profile])).digest('hex').slice(0, 32)
  return {
    dshHome: path.join(home, 'apps', 'codex', 'profiles', profile, 'channel-external', 'dsh'),
    claudeHome: path.join(home, 'apps', 'codex', 'profiles', profile, 'channel-external', 'claude'),
    agyAppDataDir: `cordisx-channel-${identity}`,
  }
}
