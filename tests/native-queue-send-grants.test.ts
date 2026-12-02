import { spawn } from 'node:child_process'
import { chmod, lstat, mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NativeQueueSendGrants } from '../packages/cli/assets/launcher/native-queue-send-grants.mjs'

let sandbox: string
let directory: string

function binding() {
  return {
    threadId: 'private-thread',
    queueId: 'private-queue-row',
    providerId: 'private-provider',
    model: 'private-model',
    serviceGeneration: 'private-owner-generation',
    payloadDigest: 'a'.repeat(64),
    expiresAt: Date.now() + 60_000,
  }
}

beforeEach(async () => {
  sandbox = await mkdtemp(path.join(tmpdir(), 'cordisx-queue-grants-'))
  directory = path.join(sandbox, 'ledger')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(sandbox, { recursive: true, force: true })
})

describe('native queue send grants', () => {
  it('stores only private digests and permanently claims a row across reopen and reissue', async () => {
    const input = binding()
    const first = new NativeQueueSendGrants(directory)
    const ticket = await first.issue(input)
    const ticketName = (await readdir(path.join(directory, 'tickets')))[0]!
    const record = await readFile(path.join(directory, 'tickets', ticketName), 'utf8')
    for (
      const secret of [ticket, input.threadId, input.queueId, input.providerId, input.model, input.serviceGeneration]
    ) {
      expect(record).not.toContain(secret)
    }
    expect((await lstat(directory)).mode & 0o7777).toBe(0o700)
    expect((await lstat(path.join(directory, 'tickets'))).mode & 0o7777).toBe(0o700)
    expect((await lstat(path.join(directory, 'tickets', ticketName))).mode & 0o7777).toBe(0o600)
    expect(await first.claim({ ...input, ticket })).toBe(true)
    const claimName = (await readdir(path.join(directory, 'claims')))[0]!
    const claimPath = path.join(directory, 'claims', claimName)
    expect((await lstat(claimPath)).mode & 0o7777).toBe(0o600)
    const claim = await readFile(claimPath, 'utf8')
    expect(claim).not.toContain(ticket)
    expect(claim).not.toContain(input.queueId)

    const reopened = new NativeQueueSendGrants(directory)
    expect(await reopened.claim({ ...input, ticket })).toBe(false)
    const newTicket = await reopened.issue(input)
    expect(newTicket).not.toBe(ticket)
    expect(await reopened.claim({ ...input, ticket: newTicket })).toBe(false)
  })

  it('releases only the exact unsent claim and keeps legacy claims spent', async () => {
    const input = binding()
    const ledger = new NativeQueueSendGrants(directory)
    const ticket = await ledger.issue(input)
    const claimId = 'c'.repeat(43)
    expect(await ledger.claim({ ...input, ticket, claimId })).toBe(true)
    const claimPath = path.join(directory, 'claims', (await readdir(path.join(directory, 'claims')))[0]!)
    expect(await readFile(claimPath, 'utf8')).not.toContain(claimId)
    expect(await ledger.releaseUnsent({ ...input, ticket, claimId: 'd'.repeat(43) })).toBe(false)
    expect(await ledger.releaseUnsent({ ...input, ticket, claimId, model: 'different' })).toBe(false)
    expect(await ledger.releaseUnsent({ ...input, ticket, claimId })).toBe(true)
    expect(await ledger.releaseUnsent({ ...input, ticket, claimId })).toBe(false)
    expect(await ledger.claim({ ...input, ticket })).toBe(true)
    expect(await ledger.releaseUnsent({ ...input, ticket, claimId })).toBe(false)
    expect(await ledger.claim({ ...input, ticket, claimId })).toBe(false)
  })

  it.each(['threadId', 'queueId', 'providerId', 'model', 'serviceGeneration', 'payloadDigest'] as const)(
    'rejects a mismatched %s without spending the valid grant',
    async field => {
      const input = binding()
      const ledger = new NativeQueueSendGrants(directory)
      const ticket = await ledger.issue(input)
      const replacement = field === 'payloadDigest' ? 'b'.repeat(64) : 'different'
      expect(await ledger.claim({ ...input, [field]: replacement, ticket })).toBe(false)
      expect(await ledger.claim({ ...input, ticket })).toBe(true)
    },
  )

  it('rejects expired, overlong, malformed and clock-rollback grants', async () => {
    const base = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(base)
    const ledger = new NativeQueueSendGrants(directory)
    const input = { ...binding(), expiresAt: base + 1_000 }
    await expect(ledger.issue({ ...input, expiresAt: base })).rejects.toThrow('expiration')
    await expect(ledger.issue({ ...input, expiresAt: base + 8 * 24 * 60 * 60 * 1_000 })).rejects.toThrow('expiration')
    await expect(ledger.issue({ ...input, payloadDigest: 'not-a-digest' })).rejects.toThrow('digest')
    const ticket = await ledger.issue(input)
    expect(await ledger.claim({ ...input, ticket: 'bad' })).toBe(false)
    now.mockReturnValue(base - 1)
    expect(await ledger.claim({ ...input, ticket })).toBe(false)
    now.mockReturnValue(base + 1_000)
    expect(await ledger.claim({ ...input, ticket })).toBe(false)
  })

  it('requires the original expiration and spends a grant if expiry occurs during durable claim', async () => {
    const base = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(base)
    const ledger = new NativeQueueSendGrants(directory)
    const input = { ...binding(), expiresAt: base + 1_000 }
    const ticket = await ledger.issue(input)
    expect(await ledger.claim({ ...input, expiresAt: base + 2_000, ticket })).toBe(false)
    now.mockReturnValueOnce(base).mockReturnValueOnce(base + 1_000)
    expect(await ledger.claim({ ...input, ticket })).toBe(false)
    now.mockReturnValue(base + 500)
    const anotherTicket = await ledger.issue({ ...input, expiresAt: base + 2_000 })
    expect(await ledger.claim({ ...input, expiresAt: base + 2_000, ticket: anotherTicket })).toBe(false)
  })

  it('snapshots caller inputs before asynchronous storage operations', async () => {
    const ledger = new NativeQueueSendGrants(directory)
    const mutable = binding()
    const expected = { ...mutable }
    const issuing = ledger.issue(mutable)
    mutable.expiresAt += 10_000
    mutable.queueId = 'other-row'
    const ticket = await issuing
    const mutableClaim = { ...expected, ticket }
    const claiming = ledger.claim(mutableClaim)
    mutableClaim.queueId = 'other-row'
    mutableClaim.ticket = 'a'.repeat(43)
    expect(await claiming).toBe(true)
  })

  it('rejects a corrupt ticket and treats even a truncated claim file as permanently spent', async () => {
    const input = binding()
    const ledger = new NativeQueueSendGrants(directory)
    const ticket = await ledger.issue(input)
    const ticketPath = path.join(directory, 'tickets', (await readdir(path.join(directory, 'tickets')))[0]!)
    await writeFile(ticketPath, '{', { mode: 0o600 })
    expect(await ledger.claim({ ...input, ticket })).toBe(false)
    const goodTicket = await ledger.issue(input)
    expect(await ledger.claim({ ...input, ticket: goodTicket })).toBe(true)
    const claimPath = path.join(directory, 'claims', (await readdir(path.join(directory, 'claims')))[0]!)
    await writeFile(claimPath, '', { mode: 0o600 })
    const newestTicket = await ledger.issue(input)
    expect(await new NativeQueueSendGrants(directory).claim({ ...input, ticket: newestTicket })).toBe(false)
  })

  it('fails closed on non-private storage, non-private ticket files and symlinked directories', async () => {
    const input = binding()
    const ledger = new NativeQueueSendGrants(directory)
    const ticket = await ledger.issue(input)
    const ticketPath = path.join(directory, 'tickets', (await readdir(path.join(directory, 'tickets')))[0]!)
    await chmod(ticketPath, 0o644)
    expect(await ledger.claim({ ...input, ticket })).toBe(false)
    await chmod(ticketPath, 0o600)
    await chmod(directory, 0o755)
    await expect(ledger.claim({ ...input, ticket })).rejects.toThrow('not private')
    await chmod(directory, 0o700)
    const link = path.join(sandbox, 'linked-ledger')
    await symlink(directory, link)
    await expect(new NativeQueueSendGrants(link).claim({ ...input, ticket })).rejects.toThrow()
    expect(await ledger.claim({ ...input, ticket })).toBe(true)
  })

  it.each([3, 4])('retains the claim fence if durable sync step %s fails', async failedSync => {
    const input = binding()
    const ledger = new NativeQueueSendGrants(directory)
    const ticket = await ledger.issue(input)
    const handle = await open(path.join(sandbox, 'probe'), 'w', 0o600)
    const prototype = Object.getPrototypeOf(handle) as { sync: () => Promise<void> }
    const actualSync = prototype.sync
    await handle.close()
    let calls = 0
    const failure = vi.spyOn(prototype, 'sync').mockImplementation(function() {
      if (++calls === failedSync) return Promise.reject(new Error('injected sync failure'))
      return actualSync.call(this)
    })
    await expect(ledger.claim({ ...input, ticket })).rejects.toThrow('injected sync failure')
    failure.mockRestore()
    expect(await readdir(path.join(directory, 'claims'))).toHaveLength(1)
    const anotherTicket = await ledger.issue(input)
    expect(await ledger.claim({ ...input, ticket: anotherTicket })).toBe(false)
  })

  it('allows only one of several Host processes to claim the same row with different tickets', async () => {
    const input = binding()
    const ledger = new NativeQueueSendGrants(directory)
    const tickets = await Promise.all(Array.from({ length: 8 }, () => ledger.issue(input)))
    const moduleUrl = pathToFileURL(path.resolve('packages/cli/assets/launcher/native-queue-send-grants.mjs')).href
    const source = `
      import { NativeQueueSendGrants } from process.argv[1];
      let data = '';
      for await (const chunk of process.stdin) data += chunk;
      try {
        const result = await new NativeQueueSendGrants(process.argv[1]).claim(JSON.parse(data));
        process.stdout.write(JSON.stringify({ result }));
      } catch (error) {
        process.stderr.write(String(error));
        process.exitCode = 1;
      }
    `.replace('from process.argv[1]', 'from ' + JSON.stringify(moduleUrl))
    const results = await Promise.all(tickets.map(ticket =>
      new Promise<boolean>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', source, directory], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8').on('data', chunk => {
          stdout += chunk
        })
        child.stderr.setEncoding('utf8').on('data', chunk => {
          stderr += chunk
        })
        child.on('error', reject)
        child.on('close', code => {
          if (code !== 0) return reject(new Error(`Child exited ${code}: ${stderr}`))
          try {
            resolve(JSON.parse(stdout).result)
          } catch (error) {
            reject(error)
          }
        })
        child.stdin.end(JSON.stringify({ ...input, ticket }))
      })
    ))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(results.filter(result => !result)).toHaveLength(7)
  })
})
