import { ChatExecutionPreferences } from '../../packages/cli/src/launcher/chat-execution-preferences.js'
import { nativeExecutionControl } from '../../packages/cli/src/launcher/native-execution-control.js'

const [file, configPath] = process.argv.slice(2)
if (!file || !configPath || !process.send) throw new Error('missing synthetic owner input')
const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
process.send({ ready: true })
process.on('message', async (value: any) => {
  try {
    const result = value.operation === 'set'
      ? await preferences.set('local', value.threadId, value.settings, value.revision)
      : value.operation === 'set-defaults'
      ? await preferences.setDefaults(value.settings, value.revision)
      : value.operation === 'control'
      ? await nativeExecutionControl(value.value, preferences)
      : value.operation === 'read'
      ? (await preferences.refresh(), preferences.read('local', value.threadId))
      : undefined
    process.send?.({ id: value.id, result })
  } catch (error) {
    process.send?.({ id: value.id, error: error instanceof Error ? error.message : 'unknown' })
  }
})
process.on('disconnect', () => void preferences.close().finally(() => process.exit(0)))
