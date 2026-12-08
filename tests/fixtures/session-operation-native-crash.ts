import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { startHeadlessCodexBackend } from '../../packages/cli/src/launcher/headless-codex-backend.js'
import { SessionOperationStore } from '../../packages/cli/src/launcher/session-operation-store.js'

const [root, executable] = process.argv.slice(2)
if (!root || !executable) throw new Error('INVALID_FIXTURE')
const codexHome = path.join(root, 'native')
await mkdir(codexHome)
await writeFile(
  path.join(codexHome, 'config.toml'),
  [
    'model_provider="fixture"',
    'model="fixture-model"',
    '[model_providers.fixture]',
    'name="fixture"',
    'base_url="http://127.0.0.1:9/v1"',
    'env_key="FIXTURE_KEY"',
    'wire_api="responses"',
  ].join('\n'),
)
const backend = await startHeadlessCodexBackend({
  codexExecutable: executable,
  codexHome,
  home: root,
  environment: { PATH: process.env.PATH, HOME: root, FIXTURE_KEY: 'synthetic' },
  onRequest: () => ({ decision: 'decline' }),
})
const store = new SessionOperationStore(root, 'desktop')
void store.once('create', { operationId: 'native-crash', params: { cwd: root } }, 'synthetic-source', async () => {
  const result = await backend.nativeRequest('thread/start', {
    cwd: root,
    modelProvider: 'fixture',
    model: 'fixture-model',
    approvalPolicy: 'never',
    sandbox: 'read-only',
  }) as { thread?: { id?: string } }
  if (!result.thread?.id) throw new Error('NATIVE_START_NOT_ACCEPTED')
  process.send?.({ nativeStartAccepted: true })
  await new Promise<void>(() => undefined)
  return { status: 'accepted' }
})
process.stdin.resume()
