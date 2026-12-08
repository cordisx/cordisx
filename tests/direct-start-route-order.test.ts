import { PassThrough, Writable } from 'node:stream'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { createNativeProviderTransport } from '../packages/cli/assets/launcher/native-provider-transport.mjs'

it.each(['bound', ...(process.env.CORDISX_TEST_INSTALLED_ROOT ? ['installed'] : [])])(
  'checks queued frame ownership at the %s transport boundary',
  async kind => {
    const base = kind === 'bound'
      ? path.resolve('packages/cli/assets/launcher')
      : path.join(process.env.CORDISX_TEST_INSTALLED_ROOT!, 'node_modules/cordisx/dist/assets/launcher')
    const { createNativeProviderTransport } = await import(pathToFileURL(`${base}/native-provider-transport.mjs`).href)
    const direct = `${base}/native-direct-steer.mjs`
    const prepareDirectDesktopSteer = existsSync(direct)
      ? (await import(pathToFileURL(direct).href)).prepareDirectDesktopSteer
      : undefined
    let release: (() => void) | undefined
    const sent: string[] = []
    const stdin = new Writable({
      write(chunk, _encoding, done) {
        const line = String(chunk)
        sent.push(line)
        if (JSON.parse(line).id === 'blocker') release = done
        else done()
      },
    })
    const stdout = new PassThrough()
    const primary = { stdin, stdout, on() {}, once() {}, kill() {} }
    const transport = createNativeProviderTransport(primary, {
      executable: process.execPath,
      args: [path.resolve('tests/fixtures/native-provider-process.mjs'), 'app-server'],
      env: process.env,
    })
    const lines = createInterface({ input: transport.stdout })
    let remoteThread = ''
    lines.on('line', line => {
      const reply = JSON.parse(line)
      if (reply.id === 'first') remoteThread = reply.result?.thread?.id ?? ''
    })
    const write = (value: unknown) =>
      new Promise<void>((resolve, reject) =>
        transport.stdin.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve())
      )
    try {
      await write({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'fixture', version: '1' } } })
      await write({
        id: 'first',
        method: 'thread/start',
        params: {
          modelProvider: 'fixture-provider',
          config: { 'model_providers.fixture-provider': { wire_api: 'responses' } },
        },
      })
      await viWait(() => !!remoteThread)
      const generation = transport.remoteThreadGeneration(remoteThread, 'fixture-provider')
      expect(generation).toBeTruthy()
      await write({ id: 'next', method: 'thread/resume', params: { threadId: remoteThread, modelProvider: 'openai' } })
      const before = sent.length
      const blocked = write({ id: 'blocker', method: 'config/read' })
      await viWait(() => !!release)
      // A different queued frame with the same JSON-RPC id must never consume this
      // operation's private route binding.
      const collision = kind === 'bound'
        ? write({ id: 'turn', method: 'config/read', params: { tag: 'prior' } })
        : undefined
      const message = {
        id: 'turn',
        method: 'turn/steer',
        params: {
          threadId: remoteThread,
          expectedTurnId: 'active',
          input: [{ type: 'text', text: 'synthetic' }],
        },
      }
      let beforeWrite: (() => Promise<boolean>) | undefined
      if (prepareDirectDesktopSteer) {
        beforeWrite = await prepareDirectDesktopSteer(message, {
          nativeCall: async (method: string) =>
            method === 'thread/read'
              ? { thread: { id: remoteThread, modelProvider: 'fixture-provider', status: { type: 'active' } } }
              : { data: [{ id: 'active', status: 'inProgress' }] },
          remoteThreadGeneration: (thread: string, provider: string) =>
            transport.remoteThreadGeneration(thread, provider),
          controlCall: async () => 'a'.repeat(64),
        })
      }
      let passed = false
      const verify = async () => {
        const result = beforeWrite ? await beforeWrite() : true
        passed = result
        return result
      }
      let pending: Promise<unknown>
      let issued = 0
      let fenceCompleted = 0
      if (kind === 'bound') {
        const { createNativeIntermediaryWriter } = await import(
          pathToFileURL(`${base}/native-intermediary-writer.mjs`).href
        )
        const writer = createNativeIntermediaryWriter({
          nativeStream: () => transport.stdin,
          captureNativeRoute: (thread: string) => transport.captureThreadRoute(thread),
          writeBoundNative: (
            frame: string,
            route: unknown,
            current: (() => boolean) | undefined,
            atDispatch: (() => Promise<boolean>) | undefined,
            issued: () => void,
            callback: (error?: Error) => void,
          ) => transport.writeBound(frame, route, current, atDispatch, issued, callback),
          fence: {
            enter() {},
            complete() {
              fenceCompleted++
            },
          },
          handoffEnabled: () => false,
          issued() {
            issued++
          },
        })
        pending = writer(transport.stdin, message, undefined, undefined, verify)
      } else {
        expect(await verify()).toBe(true)
        pending = write(message)
      }
      await viWait(() => passed)
      stdout.write(
        JSON.stringify({ id: 'next', result: { thread: { id: remoteThread, modelProvider: 'openai' } } }) + '\n',
      )
      expect(transport.remoteThreadGeneration(remoteThread, 'fixture-provider')).toBeUndefined()
      release?.()
      if (kind === 'bound') {
        await blocked
        await expect(pending).rejects.toMatchObject({ code: 'NATIVE_ROUTE_CHANGED', nativeNotWritten: true })
        await collision
        expect(issued).toBe(0)
        expect(fenceCompleted).toBe(1)
      } else await Promise.all([blocked, pending])
      expect(sent.slice(before).map(line => JSON.parse(line).id)).toEqual(['blocker', 'turn'])
      if (kind === 'installed') expect(JSON.parse(sent.at(-1)!).params.threadId).toBe(remoteThread)
      else expect(JSON.parse(sent.at(-1)!).params.tag).toBe('prior')
    } finally {
      lines.close()
      transport.close()
    }
  },
)

async function viWait(check: () => boolean) {
  for (let attempt = 0; attempt < 100 && !check(); attempt++) await new Promise(resolve => setTimeout(resolve, 1))
  expect(check()).toBe(true)
}

it('allows the same remote owner after an ordinary thread read completes during preparation', async () => {
  const primary = { stdin: new PassThrough(), stdout: new PassThrough(), on() {}, once() {}, kill() {} }
  const transport = createNativeProviderTransport(primary, {
    executable: process.execPath,
    args: [path.resolve('tests/fixtures/native-provider-process.mjs'), 'app-server'],
    env: process.env,
  })
  const replies: any[] = []
  const lines = createInterface({ input: transport.stdout })
  lines.on('line', line => replies.push(JSON.parse(line)))
  const send = (value: unknown) =>
    new Promise<void>((resolve, reject) =>
      transport.stdin.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve())
    )
  try {
    await send({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'fixture', version: '1' } } })
    await send({
      id: 'start',
      method: 'thread/start',
      params: {
        modelProvider: 'fixture-provider',
        config: { 'model_providers.fixture-provider': { wire_api: 'responses' } },
      },
    })
    await viWait(() => replies.some(value => value.id === 'start'))
    const threadId = replies.find(value => value.id === 'start').result.thread.id
    const generation = transport.remoteThreadGeneration(threadId, 'fixture-provider')
    const route = transport.captureThreadRoute(threadId)
    await send({ id: 'read', method: 'thread/read', params: { threadId, includeTurns: false } })
    await viWait(() => replies.some(value => value.id === 'read'))
    expect(transport.remoteThreadGeneration(threadId, 'fixture-provider')).toBe(generation)
    const frame = JSON.stringify({ id: 'turn', method: 'turn/start', params: { threadId, input: [] } }) + '\n'
    let issued = 0
    await new Promise<void>((resolve, reject) =>
      transport.writeBound(
        frame,
        route,
        undefined,
        undefined,
        () => issued++,
        error => error ? reject(error) : resolve(),
      )
    )
    await viWait(() => replies.some(value => value.id === 'turn'))
    expect(replies.find(value => value.id === 'turn').result.current).toBe('fixture-provider')
    expect(issued).toBe(1)
  } finally {
    lines.close()
    transport.close()
  }
})
