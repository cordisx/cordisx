import { ChatExecutionPreferences } from '../../packages/cli/src/launcher/chat-execution-preferences.js'

const [file, configPath, threadId, execution, expected] = process.argv.slice(2)
if (!file || !configPath || !threadId || !execution || !expected) throw new Error('missing synthetic fixture input')
const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
try {
  const result = await preferences.set('local', threadId, { execution, approval: 'never' }, Number(expected))
  process.stdout.write(JSON.stringify({ revision: result.revision }))
} finally {
  await preferences.close()
}
