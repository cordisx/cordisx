import path from 'node:path'
import { ChatExecutionPreferences } from '../../packages/cli/src/launcher/chat-execution-preferences.js'

const root = process.argv[2]!
const prefs = await ChatExecutionPreferences.open({
  file: path.join(root, 'execution.json'),
  configPath: path.join(root, 'config.json'),
  appId: 'codex',
  profileId: 'default',
})
const capture = await prefs.prepare('turn/start', { threadId: 'synthetic-thread' })
await prefs.pinQueueDispatch(capture.captureId!)
await prefs.unpinQueueDispatch(capture.captureId!)
;(prefs as any).mutate = async () => {
  throw new Error('synthetic persistence failure')
}
try {
  await prefs.uncertain(capture.captureId!)
  process.send?.({ failed: false })
} catch {
  process.send?.({ failed: true })
}
process.on('message', () => {})
