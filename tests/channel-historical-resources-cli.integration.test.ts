import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { runConfiguredChannelCommand } from '../packages/cli/src/cli/channel-configured-command.js'
import { configuredChannelManagementToolHandler } from '../packages/cli/src/cli/channel-consumer-composition.js'
import { processStartIdentity } from '../packages/cli/src/cli/supervisor-state.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'
import type { ChannelConversationAccess } from '../packages/cli/src/launcher/channel-conversation-access.js'
import { CHANNEL_CONVERSATION_POLICY_INITIAL } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { ChannelHistoricalResources } from '../packages/cli/src/launcher/channel-historical-resources.js'
import { channelMessageRead } from '../packages/cli/src/launcher/channel-message-read.js'
import { startPluginManagementRpcServer } from '../packages/cli/src/launcher/management-rpc.js'

describe('configured CLI historical resource consumption', () => {
  it('uses the real configured endpoint/parser/dispatcher to prepare and decode scoped media bytes', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'channel-resource-cli-'))
    const configPath = path.join(home, 'config.json')
    const account = { adapterId: 'feishu', accountId: 'fixture', tenantId: 'fixture' }
    const source: ChannelEventRef = {
      ...account,
      conversationId: 'oc_fixture',
      kind: 'group',
      threadId: 'om_media',
      semantics: 'reply-chain',
      eventId: 'incoming',
      messageId: 'om_incoming',
      actor: { ...account, userId: 'ou_fixture' },
    }
    const context = 'a'.repeat(48)
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cBZkAAAAASUVORK5CYII=',
      'base64',
    )
    const download = vi.fn(async () => ({ getReadableStream: () => Readable.from([bytes]) }))
    const get = vi.fn(async ({ path: request }: { path: { message_id: string } }) => ({
      code: 0,
      data: {
        items: [{
          chat_id: request.message_id === 'om_other_media' ? 'oc_other' : source.conversationId,
          message_id: request.message_id,
          ...(request.message_id === source.messageId ? { parent_id: 'om_media' } : {}),
          msg_type: ['om_media', 'om_sibling_media', 'om_other_media'].includes(request.message_id) ? 'image' : 'text',
          body: {
            content: request.message_id === 'om_media'
              ? '{"image_key":"verified_key"}'
              : request.message_id === 'om_sibling_media'
              ? '{"image_key":"sibling_key"}'
              : request.message_id === 'om_other_media'
              ? '{"image_key":"other_chat_key"}'
              : '{"text":"source"}',
          },
        }],
      },
    }))
    const sdk = { rawClient: { im: { v1: { message: { get }, messageResource: { get: download } } } } } as never
    const resources = new ChannelHistoricalResources()
    const access = {
      generation: 'fixture-generation',
      accounts: () => [{ ref: account, state: 'ready' }],
      readMessage: (event, messageId) => channelMessageRead(event, messageId, sdk),
      historicalResource: (event, messageId, index, prepare, caller, authorize, range, signal) =>
        resources.read(event, messageId, index, prepare, caller, sdk, authorize, range, signal),
    } as ChannelConversationAccess
    const consumer = {
      taskSettings: { isBound: () => true },
      agentAccess: {
        hasPreparation: () => false,
        preparation: () => false,
        caller: (metadata: Record<string, unknown>) =>
          metadata['cordisx/channelContext'] === context
            && metadata['openai/threadId'] === 'fixture-session'
            ? { source, threadId: 'fixture-session', turnId: 'fixture-turn' }
            : undefined,
      },
      commandAllowed: () => true,
      policy: () => ({
        policy: {
          ...CHANNEL_CONVERSATION_POLICY_INITIAL,
          enabled: true,
          rules: [{
            id: 'explicit-resource',
            action: 'command',
            effect: 'allow',
            commands: ['resource-read'],
            userIds: ['ou_fixture'],
          }],
        },
      }),
    } as never
    const tools = new ChannelConversationTools(() => access, consumer)
    const handler = configuredChannelManagementToolHandler(tools)
    await ensureHomeConfig(configPath)
    const identity = await processStartIdentity(process.pid)
    const server = await startPluginManagementRpcServer({
      homeDir: home,
      appId: 'codex',
      profileId: 'default',
      configPath,
      generation: 'fixture-launch',
      processStartedAt: identity!,
      service: {} as never,
      channel: handler.channel!,
    })
    const input = { account, conversationId: source.conversationId, kind: source.kind, messageId: 'om_media', index: 0 }
    const command = async (operation: string, request: unknown) => {
      const output: string[] = []
      await runConfiguredChannelCommand([
        operation,
        '--profile',
        'default',
        '--context',
        context,
        '--input',
        JSON.stringify(request),
      ], line => output.push(line))
      return JSON.parse(output[0]!)
    }
    vi.stubEnv('CORDISX_HOME', home)
    vi.stubEnv('CODEX_THREAD_ID', 'fixture-session')
    try {
      expect(await command('resource-status', input)).toMatchObject({ resource: { state: 'not-prepared' } })
      expect(download).not.toHaveBeenCalled()
      const prepared = await command('resource-refetch', input)
      expect(prepared).toMatchObject({
        resource: { state: 'ready', attachment: { mediaType: 'image/png', size: bytes.length } },
      })
      const chunks: Buffer[] = []
      let offset = 0
      while (offset < bytes.length) {
        const result = await command('resource-read', { ...input, offset, length: 16 })
        const chunk = Buffer.from(result.chunk.base64, 'base64')
        chunks.push(chunk)
        expect(result.chunk.nextOffset).toBe(offset + chunk.length)
        expect(result.chunk.hasMore).toBe(result.chunk.nextOffset < bytes.length)
        expect(JSON.stringify(result)).not.toContain(home)
        expect(JSON.stringify(result)).not.toContain('verified_key')
        offset = result.chunk.nextOffset
      }
      expect(Buffer.concat(chunks)).toEqual(bytes)
      expect(download).toHaveBeenCalledTimes(1)
      await expect(command('resource-read', { ...input, fileKey: 'unverified', offset: 0, length: 16 }))
        .rejects.toThrow('CHANNEL_OPERATION_REJECTED')
      expect(download).toHaveBeenCalledTimes(1)
      const siblingInput = { ...input, messageId: 'om_sibling_media' }
      expect(await command('resource-refetch', siblingInput)).toMatchObject({
        resource: { state: 'ready', attachment: { mediaType: 'image/png', size: bytes.length } },
      })
      expect(await command('resource-read', { ...siblingInput, offset: 0, length: bytes.length })).toMatchObject({
        chunk: { base64: bytes.toString('base64'), nextOffset: bytes.length, hasMore: false },
      })
      const otherChatInput = {
        account,
        conversationId: 'oc_other',
        kind: 'direct',
        messageId: 'om_other_media',
        index: 0,
      }
      expect(await command('resource-status', otherChatInput)).toMatchObject({
        resource: { state: 'not-prepared' },
      })
      expect(await command('resource-refetch', otherChatInput)).toMatchObject({
        resource: { state: 'ready', attachment: { mediaType: 'image/png', size: bytes.length } },
      })
      expect(await command('resource-read', { ...otherChatInput, offset: 0, length: bytes.length })).toMatchObject({
        chunk: { base64: bytes.toString('base64'), nextOffset: bytes.length, hasMore: false },
      })
      expect(download).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllEnvs()
      tools.dispose()
      await server.close()
      await resources.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('streams multi-chunk attachments directly to a file with resource-read --out and cleans up on mid-stream revocation', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'channel-resource-cli-out-'))
    const outDir = await mkdtemp(path.join(os.tmpdir(), 'channel-resource-out-dir-'))
    const configPath = path.join(home, 'config.json')
    const account = { adapterId: 'feishu', accountId: 'fixture', tenantId: 'fixture' }
    const source: ChannelEventRef = {
      ...account,
      conversationId: 'oc_fixture',
      kind: 'group',
      threadId: 'om_archive',
      semantics: 'reply-chain',
      eventId: 'incoming',
      messageId: 'om_incoming',
      actor: { ...account, userId: 'ou_fixture' },
    }
    const context = 'b'.repeat(48)
    const archiveBytes = Buffer.alloc(200_000, 0)
    for (let i = 0; i < archiveBytes.length; i += 1) archiveBytes[i] = (i * 17 + 3) & 0xff
    const expectedSha = createHash('sha256').update(archiveBytes).digest('hex')
    const download = vi.fn(async () => ({ getReadableStream: () => Readable.from([archiveBytes]) }))
    const get = vi.fn(async ({ path: request }: { path: { message_id: string } }) => ({
      code: 0,
      data: {
        items: [{
          chat_id: source.conversationId,
          message_id: request.message_id,
          msg_type: 'file',
          body: { content: '{"file_key":"archive_key","file_name":"session.tar.gz"}' },
        }],
      },
    }))
    const sdk = { rawClient: { im: { v1: { message: { get }, messageResource: { get: download } } } } } as never
    const resources = new ChannelHistoricalResources()
    let readCalls = 0
    let revokeOnSecondRead = false
    const access = {
      generation: 'fixture-generation',
      accounts: () => [{ ref: account, state: 'ready' }],
      readMessage: (event, messageId) => channelMessageRead(event, messageId, sdk),
      historicalResource: (event, messageId, index, prepare, caller, authorize, range, signal) => {
        if (range) readCalls += 1
        return resources.read(event, messageId, index, prepare, caller, sdk, authorize, range, signal)
      },
    } as ChannelConversationAccess
    const consumer = {
      taskSettings: { isBound: () => true },
      agentAccess: {
        hasPreparation: () => false,
        preparation: () => false,
        caller: (metadata: Record<string, unknown>) =>
          metadata['cordisx/channelContext'] === context
            && metadata['openai/threadId'] === 'fixture-session'
            ? { source, threadId: 'fixture-session', turnId: 'fixture-turn' }
            : undefined,
      },
      commandAllowed: () => !(revokeOnSecondRead && readCalls >= 1),
      policy: () => ({
        policy: {
          ...CHANNEL_CONVERSATION_POLICY_INITIAL,
          enabled: true,
          rules: [{
            id: 'explicit-resource',
            action: 'command',
            effect: 'allow',
            commands: ['resource-read'],
            userIds: ['ou_fixture'],
          }],
        },
      }),
    } as never
    const tools = new ChannelConversationTools(() => access, consumer)
    const handler = configuredChannelManagementToolHandler(tools)
    await ensureHomeConfig(configPath)
    const identity = await processStartIdentity(process.pid)
    const server = await startPluginManagementRpcServer({
      homeDir: home,
      appId: 'codex',
      profileId: 'default',
      configPath,
      generation: 'fixture-launch',
      processStartedAt: identity!,
      service: {} as never,
      channel: handler.channel!,
    })
    const input = {
      account,
      conversationId: source.conversationId,
      kind: source.kind,
      messageId: 'om_archive',
      index: 0,
    }
    vi.stubEnv('CORDISX_HOME', home)
    vi.stubEnv('CODEX_THREAD_ID', 'fixture-session')
    try {
      const refetchOut: string[] = []
      await runConfiguredChannelCommand([
        'resource-refetch',
        '--profile',
        'default',
        '--context',
        context,
        '--input',
        JSON.stringify(input),
      ], line => refetchOut.push(line))
      expect(JSON.parse(refetchOut[0]!)).toMatchObject({
        resource: { state: 'ready', attachment: { size: archiveBytes.length, name: 'session.tar.gz' } },
      })

      // Single CLI invocation streams all 4 chunks (200 KB) directly to disk.
      const outPath = path.join(outDir, 'session.tar.gz')
      const readOut: string[] = []
      await runConfiguredChannelCommand([
        'resource-read',
        '--profile',
        'default',
        '--context',
        context,
        '--out',
        outPath,
        '--input',
        JSON.stringify(input),
      ], line => readOut.push(line))
      const summary = JSON.parse(readOut[0]!)
      expect(summary).toMatchObject({
        status: 'ok',
        messageId: 'om_archive',
        index: 0,
        bytesWritten: archiveBytes.length,
        outputPath: path.resolve(outPath),
        sha256: expectedSha,
        offset: 0,
        nextOffset: archiveBytes.length,
        hasMore: false,
      })
      expect(readOut[0]).not.toContain('archive_key')
      expect(readOut[0]).not.toContain(home)
      expect(readOut[0]).not.toContain('base64')
      expect(await readFile(outPath)).toEqual(archiveBytes)
      expect(readCalls).toBe(4)

      // Mid-stream authorization revocation cleans up partial temp file and never creates output file.
      readCalls = 0
      revokeOnSecondRead = true
      const revokedPath = path.join(outDir, 'revoked.tar.gz')
      const revokedOut: string[] = []
      await expect(runConfiguredChannelCommand([
        'resource-read',
        '--profile',
        'default',
        '--context',
        context,
        '--out',
        revokedPath,
        '--input',
        JSON.stringify(input),
      ], line => revokedOut.push(line))).rejects.toThrow('CHANNEL_OPERATION_REJECTED')
      expect(JSON.parse(revokedOut[0]!)).toMatchObject({ status: 'rejected', code: 'CHANNEL_POLICY_DENIED' })
      await expect(stat(revokedPath)).rejects.toThrow()
      expect(await readdir(outDir)).toEqual(['session.tar.gz'])

      // --out is rejected for non-resource-read operations.
      await expect(runConfiguredChannelCommand([
        'resource-status',
        '--profile',
        'default',
        '--context',
        context,
        '--out',
        path.join(outDir, 'nope.bin'),
        '--input',
        JSON.stringify(input),
      ], () => {})).rejects.toThrow('INVALID_CHANNEL_OPTIONS')
    } finally {
      vi.unstubAllEnvs()
      tools.dispose()
      await server.close()
      await resources.dispose()
      await rm(home, { recursive: true, force: true })
      await rm(outDir, { recursive: true, force: true })
    }
  })
})
