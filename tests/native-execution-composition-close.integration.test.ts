import { access, mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { prepareNativeSubmissionBootstrap } from '../packages/cli/src/launcher/native-submission-composition.js'
import { openNativeCodexExecution } from '../packages/cli/src/launcher/native-codex-settings-composition.js'
import { bundle, pluginActivation, writeManagedProfile } from './fixtures/native-app-bundle.js'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => {
    release = resolve
  })
  return { ready, release }
}

it.skipIf(process.platform !== 'darwin').each(['accepted', 'unknown', 'disk-failure'] as const)(
  'retires the real submission composition during %s settlement and preserves its durable outcome',
  async outcome => {
    const f = await bundle(roots), profileId = 'shutdown-fixture'
    const homeDir = path.join(f.contents, 'home')
    await mkdir(homeDir)
    await writeManagedProfile(homeDir, profileId)
    vi.stubEnv('CORDISX_HOME', homeDir)
    vi.stubEnv('CORDISX_MODEL_API_PORT', '0')
    const none = async (): Promise<never> => {
      throw new Error('no fixture secret')
    }
    const bootstrap = await prepareNativeSubmissionBootstrap(f.executable, {
      cacheDirectory: path.join(homeDir, 'cache'),
    })
    const composition = await bootstrap.complete(pluginActivation({}), homeDir, {
      nativeModelDiscovery: false,
      managedCatalog: {
        homeDir,
        profileId,
        keychain: { read: none, status: async () => 'unset', upsert: none, remove: none },
      },
    })
    const prefs = composition.chatExecution!
    const file = path.join(homeDir, 'apps', 'codex', 'profiles', profileId, 'chat-execution.json')
    const paths = [
      'CORDISX_NATIVE_CONTROL_SOCKET',
      'CORDISX_NATIVE_CLI_ENTRY_PATH',
      'CORDISX_NATIVE_AGENT_MODELS_BINDING',
    ].map(name => bootstrap.environment[name]!)
    const threadId = 'synthetic-thread'
    const id = (await prefs.prepare('turn/start', { threadId })).captureId!
    expect(await prefs.pinQueueDispatch(id)).toBe(true)
    await prefs.unpinQueueDispatch(id)
    const entered = gate(), resume = gate(), closing = gate()
    const disk = prefs as unknown as { mutate<T>(update: () => T): Promise<T> }
    const original = disk.mutate.bind(disk)
    const persist = vi.spyOn(disk, 'mutate').mockImplementation(async update => {
      entered.release()
      await resume.ready
      if (outcome === 'disk-failure') throw new Error('synthetic store failure')
      return await original(update)
    })
    const close = prefs.close.bind(prefs)
    vi.spyOn(prefs, 'close').mockImplementation(async () => {
      closing.release()
      return await close()
    })
    try {
      const settling = outcome === 'accepted'
        ? prefs.complete(id, true, { turn: { id: 'synthetic-turn' } })
        : prefs.uncertain(id)
      const settled = settling.then(() => undefined, (error: Error) => error.message)
      await entered.ready
      const retired = composition.close().then(() => undefined, (error: Error) => error.message)
      await closing.ready
      await Promise.all(paths.map(file => access(file)))
      resume.release()
      expect(await settled).toBe(outcome === 'disk-failure' ? 'synthetic store failure' : undefined)
      expect(await retired).toBe(outcome === 'disk-failure' ? 'synthetic store failure' : undefined)
      for (const file of paths) await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' })
      const intents = await readdir(file + '.dispatch-intents')
      if (outcome === 'disk-failure') {
        expect(intents.some(name => name.endsWith('.json'))).toBe(true)
        expect(prefs.read('local', threadId)?.code).toBe('NATIVE_EFFECT_UNCERTAIN')
        persist.mockRestore()
        await close()
      } else {
        expect(intents.filter(name => name.endsWith('.json'))).toEqual([])
      }
      const reopened = await openNativeCodexExecution({ homeDir, profileId })
      try {
        if (outcome === 'accepted') {
          expect(reopened.read('local', threadId)).toMatchObject({ turnId: 'synthetic-turn' })
          expect(reopened.read('local', threadId)?.code).not.toBe('NATIVE_EFFECT_UNCERTAIN')
        } else {
          expect(reopened.read('local', threadId)?.code).toBe('NATIVE_EFFECT_UNCERTAIN')
        }
      } finally {
        await reopened.close()
      }
    } finally {
      resume.release()
      persist.mockRestore()
      await composition.close().catch(error => {
        if (outcome !== 'disk-failure' || error.message !== 'synthetic store failure') throw error
      })
      await close()
    }
  },
  15_000,
)
