import { SessionOperationStore } from '../../packages/cli/src/launcher/session-operation-store.js'

const [root, stopAt] = process.argv.slice(2)
if (!root || !['prepared', 'dispatching', 'deferred-dispatching'].includes(stopAt ?? '')) {
  throw new Error('INVALID_FIXTURE')
}
const wait = async () => {
  process.send?.({ ready: true })
  await new Promise<void>(() => undefined)
}
const store = new SessionOperationStore(root, 'desktop', stopAt === 'prepared' ? { afterPrepared: wait } : undefined)
void store.once('create', { operationId: 'crash', params: { cwd: '/synthetic' } }, 'synthetic-source', async mark => {
  if (stopAt === 'deferred-dispatching') await mark()
  await wait()
  return { status: 'accepted' }
}, stopAt === 'deferred-dispatching')
// Keep this fixture alive until its parent simulates a crash.
process.stdin.resume()
