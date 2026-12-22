import { constants } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const fs = require('node:fs/promises') as typeof import('node:fs/promises')
const actualOpen = fs.open
;(fs as any).link = async () => {
  throw Object.assign(new Error('synthetic unsupported link'), { code: 'ENOTSUP' })
}
;(fs as any).open = async (name: string, flags: string | number, mode?: number) => {
  const handle = await actualOpen(name, flags, mode)
  const isExclusiveCreate = flags === 'wx'
    || (typeof flags === 'number'
      && (flags & (constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL))
        === (constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL))
  if (!isExclusiveCreate || name.includes('.pending-') || !name.includes('.dispatch-intents/')) return handle
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'writeFile') {
        return async (input: string | Uint8Array) => {
          const bytes = Buffer.from(input)
          await target.write(bytes, 0, Math.floor(bytes.length / 2), 0)
          process.send?.({ partial: true })
          await new Promise(() => {})
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
syncBuiltinESMExports()
const { ChatExecutionPreferences } = await import('../../packages/cli/src/launcher/chat-execution-preferences.js')
const root = process.argv[2]!
const prefs = await ChatExecutionPreferences.open({
  file: path.join(root, 'execution.json'),
  configPath: path.join(root, 'config.json'),
  appId: 'codex',
  profileId: 'default',
})
const capture = await prefs.prepare('turn/start', { threadId: 'synthetic-thread' })
await prefs.pinQueueDispatch(capture.captureId!)
