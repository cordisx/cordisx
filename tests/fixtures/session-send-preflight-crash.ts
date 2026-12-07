import { SessionNativeOperations } from '../../packages/cli/src/launcher/session-native-operations.js'

const [root, method, stopAt] = process.argv.slice(2)
if (!root || !['send', 'sendFresh'].includes(method ?? '') || !['read', 'write'].includes(stopAt ?? '')) {
  throw Error('INVALID_FIXTURE')
}
const wait = async () => {
  process.send?.({ ready: true, phase: stopAt })
  await new Promise<void>(() => undefined)
}
const native = {
  async nativeRequest(name: string, params: Record<string, unknown>) {
    if (name === 'thread/read') {
      if (stopAt === 'read') await wait()
      return { thread: { id: params.threadId, status: { type: 'idle' }, modelProvider: 'openai' } }
    }
    if (name === 'thread/turns/list') return { data: [] }
    if (name === 'turn/start') {
      if (stopAt === 'write') await wait()
      return { turn: { id: 'synthetic-turn' } }
    }
    return {}
  },
}
const suite = new SessionNativeOperations(native as never, {} as never, async () => [], {} as never, undefined, false, {
  root,
  namespace: 'desktop',
})
const args = {
  runtime: 'codex',
  sessionId: 'target',
  operationId: 'crash-send',
  mode: 'start',
  params: { input: [{ type: 'text', text: 'synthetic', text_elements: [] }] },
}
void suite[method as 'send' | 'sendFresh'](args, 'source', async () => true)
setInterval(() => {}, 1_000)
