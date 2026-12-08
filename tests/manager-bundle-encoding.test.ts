import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { sendManagerBundle, useBrotliManagerBundle } from '../packages/cli/src/cli/manager-bundle-encoding.js'

it.each([
  ['gzip, deflate, br', 'br-v1', true],
  ['gzip, BR;q=0.5', 'br-v1', true],
  ['br;q=0', 'br-v1', false],
  ['br;q=0.000', 'br-v1', false],
  ['br;q=1.001', 'br-v1', false],
  ['br, br;q=0', 'br-v1', false],
  ['gzip, deflate', 'br-v1', false],
  ['br', undefined, false],
  ['br', 'unknown', false],
])('negotiates bundle encoding only when both peers support it (%s)', (accept, worker, expected) => {
  expect(useBrotliManagerBundle({ 'accept-encoding': accept, 'x-cordisx-resource-encoding': worker }))
    .toBe(expected)
})

it('serves the exact launch for each GET and the same length without a body for HEAD', async () => {
  const shared = { bytes: Buffer.from('const 文 = "한국어";'), digest: 'fixture' }
  const first = Buffer.from('\n/*初期化一*/')
  const second = Buffer.from('\n/*初期化二*/')
  const server = createServer((request, response) => {
    sendManagerBundle(request, response, {
      shared,
      bundle: request.url === '/one' ? first : second,
      brotli: Buffer.alloc(0),
    })
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('no local listener')
    const base = 'http://127.0.0.1:' + address.port
    const one = await fetch(base + '/one')
    expect(await one.text()).toBe(shared.bytes.toString() + first.toString())
    first.fill(0)
    const headers = { 'accept-encoding': 'br', 'x-cordisx-resource-encoding': 'br-v1' }
    const two = await fetch(base + '/two', { headers })
    expect(two.headers.get('content-encoding')).toBe(null)
    expect(await two.text()).toBe(shared.bytes.toString() + second.toString())
    const head = await fetch(base + '/two', { method: 'HEAD', headers })
    expect(head.headers.get('content-length')).toBe(String(shared.bytes.byteLength + second.byteLength))
    expect(await head.text()).toBe('')
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
