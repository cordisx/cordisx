import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { createNativeProviderTransport } from '../packages/cli/assets/launcher/native-provider-transport.mjs'

it('resumes an unsubscribed same-provider thread on its prior native writer without claiming a remote route', async () => {
  const args = [path.resolve('tests/fixtures/native-provider-process.mjs'), 'app-server']
  const primary = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = once(primary, 'close')
  const transport = createNativeProviderTransport(primary, { executable: process.execPath, args, env: process.env })
  const lines = createInterface({ input: transport.stdout })
  const replies: any[] = []
  const waiting: ((value: any) => void)[] = []
  lines.on('line', line => {
    const reply = JSON.parse(line)
    const receive = waiting.shift()
    if (receive) receive(reply)
    else replies.push(reply)
  })
  const read = () =>
    replies.length ? Promise.resolve(replies.shift()) : new Promise<any>(resolve => waiting.push(resolve))
  const request = async (id: string, method: string, params: unknown) => {
    transport.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    return read()
  }
  const config = (id: string) => ({ [`model_providers.${id}`]: { wire_api: 'responses' } })
  try {
    await request('init', 'initialize', { clientInfo: { name: 'fixture', version: '1' } })
    const loaded = await request('loaded', 'thread/resume', { threadId: 'saved', modelProvider: 'provider-b' })
    expect(loaded.result.current).toBe('openai')
    await request('unsub', 'thread/unsubscribe', { threadId: 'saved' })
    expect(transport.hasRemoteThread('saved', 'provider-b')).toBe(false)
    const resumed = await request('resumed', 'thread/resume', {
      threadId: 'saved',
      modelProvider: 'provider-b',
      config: config('provider-b'),
    })
    expect(resumed.result.current).toBe('openai')
    expect(resumed.result.receivedConfig).toEqual(config('provider-b'))
    expect(transport.workers()).toHaveLength(0)
    await request('unsub-again', 'thread/unsubscribe', { threadId: 'saved' })
    const changed = await request('changed', 'thread/resume', {
      threadId: 'saved',
      modelProvider: 'provider-c',
      config: config('provider-c'),
    })
    expect(changed.result.current).toBe('provider-c')
    expect(transport.hasRemoteThread('saved', 'provider-c')).toBe(true)
  } finally {
    transport.close()
    primary.kill('SIGTERM')
    lines.close()
    await closed
  }
})
