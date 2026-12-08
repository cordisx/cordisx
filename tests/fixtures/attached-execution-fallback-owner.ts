import { createAttachedExecutionControl } from '../../packages/cli/src/cli/attached-execution-control.js'

const [homeDir] = process.argv.slice(2)
if (!homeDir || !process.send) throw new Error('Missing synthetic fallback owner')
const control = createAttachedExecutionControl({ homeDir, profileId: 'default', owner: () => undefined })
const prepared = await control({
  type: 'execution-prepare',
  method: 'turn/start',
  params: { threadId: 'synthetic-thread' },
}) as { captureId: string }
if (await control({ type: 'execution-queue-pin', captureId: prepared.captureId }) !== true) {
  throw new Error('Synthetic fallback pin failed')
}
await control({ type: 'execution-queue-unpin', captureId: prepared.captureId })
process.send({ ready: true })
process.on('disconnect', () => process.exit(0))
