import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  attachChannelToolPresentation,
  buildChannelToolPresentation,
  CORDISX_TOOL_PRESENTATION_CONTRACT,
} from '../packages/cli/src/cli/channel-tool-presentation.js'

const rpc = vi.hoisted(() => vi.fn())
vi.mock('../packages/cli/src/config/home-config.js', () => ({
  resolveHomeConfigPath: () => '/tmp/secret-cordisx-home-path/config.json',
  loadHomeConfig: async () => ({
    defaultApp: 'codex',
    apps: { codex: { defaultProfile: 'default', profiles: { default: {} } } },
  }),
}))
vi.mock('../packages/cli/src/launcher/management-rpc.js', () => ({
  pluginManagementRpcPaths: () => ({ fixture: true }),
  readPluginManagementRpcEndpoint: async () => ({
    appId: 'codex',
    profileId: 'default',
    configPath: '/tmp/secret-cordisx-home-path/config.json',
  }),
  usesNamespacedManagementRpc: async () => true,
  requestNamespacedManagementRpc: rpc,
  requestPluginManagementRpc: rpc,
}))
import { runConfiguredChannelCommand } from '../packages/cli/src/cli/channel-configured-command.js'

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

describe('channel tool presentation ($cordisx cordisx.tool-presentation/v1)', () => {
  it('emits promoted-message $cordisx for channel send (plain text, richtext v3, card, media, queued/pending/failed)', () => {
    const account = { adapterId: 'feishu', accountId: 'cli_bot', tenantId: 'tenant_1' }
    const target = { id: 'oc_chat_1', kind: 'group', replyMode: 'thread', replyTo: 'om_parent' }

    const plain = attachChannelToolPresentation(
      'send',
      { account, target, text: 'Hello team!', operationId: 'op-send-1' },
      {
        status: 'ok',
        generation: 'gen-1',
        operationId: 'op-send-1',
        deliveryState: 'sent',
        receipt: { state: 'sent', externalMessageId: 'om_sent_1', deliveryId: 'delivery:internal-hash' },
      },
    ) as Record<string, unknown>

    // Preserves 100% of existing top-level fields untouched.
    expect(plain.status).toBe('ok')
    expect(plain.generation).toBe('gen-1')
    expect(plain.operationId).toBe('op-send-1')
    expect(plain.deliveryState).toBe('sent')
    expect(plain.receipt).toEqual({
      state: 'sent',
      externalMessageId: 'om_sent_1',
      deliveryId: 'delivery:internal-hash',
    })
    expect(plain.$cordisx).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'promoted-message',
      type: 'channel.send',
      channel: { adapterId: 'feishu', platform: 'feishu' },
      target: {
        id: 'oc_chat_1',
        label: 'oc_chat_1',
        kind: 'group',
        replyMode: 'thread',
        replyTo: 'om_parent',
      },
      body: 'Hello team!',
      status: 'sent',
      meta: {
        operationId: 'op-send-1',
        externalMessageId: 'om_sent_1',
        deliveryState: 'sent',
        contentType: 'text',
      },
    })

    const richtext = buildChannelToolPresentation(
      'send',
      {
        account,
        target: { id: 'oc_dm', kind: 'direct', replyMode: 'conversation' },
        operationId: 'op-rt-1',
        content: {
          type: 'richtext',
          blocks: [
            {
              type: 'paragraph',
              nodes: [
                { type: 'mention', userId: 'ou_alice', name: 'Alice' },
                { type: 'text', text: ' check ' },
                { type: 'link', text: 'docs', url: 'https://example.org' },
                { type: 'image', handle: 'media:img_1' },
              ],
            },
            { type: 'inline-code', text: 'npm test' },
            { type: 'code', language: 'ts', text: 'const ok = true' },
          ],
        },
      },
      { status: 'ok', operationId: 'op-rt-1', deliveryState: 'pending', receipt: { state: 'queued' } },
    )
    expect(richtext).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'promoted-message',
      type: 'channel.send',
      channel: { adapterId: 'feishu', platform: 'feishu' },
      target: { id: 'oc_dm', label: 'oc_dm', kind: 'direct', replyMode: 'conversation' },
      body: '@Alice check docs[image]\n`npm test`\n```ts\nconst ok = true\n```',
      status: 'queued',
      meta: {
        operationId: 'op-rt-1',
        deliveryState: 'pending',
        contentType: 'richtext',
      },
    })

    const card = buildChannelToolPresentation(
      'send',
      {
        account: { adapterId: 'lark', accountId: 'cli_bot', tenantId: 't' },
        target: { id: 'oc_card', kind: 'group' },
        operationId: 'op-card-1',
        content: { type: 'card', title: 'Deploy Status', body: 'All checks green' },
      },
      { status: 'ok', operationId: 'op-card-1', deliveryState: 'pending', receipt: { state: 'sending' } },
    )
    expect(card).toMatchObject({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'promoted-message',
      type: 'channel.send',
      title: 'Deploy Status',
      body: 'All checks green',
      channel: { adapterId: 'lark', platform: 'lark' },
      status: 'pending',
      meta: { operationId: 'op-card-1', deliveryState: 'pending', contentType: 'card' },
    })

    const failed = buildChannelToolPresentation(
      'send',
      {
        account,
        target,
        operationId: 'op-fail-1',
        content: { type: 'image', handle: 'media:secret_handle_id' },
      },
      { status: 'rejected', code: 'CHANNEL_PERMISSION_DENIED' },
    )
    expect(failed).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'promoted-message',
      type: 'channel.send',
      channel: { adapterId: 'feishu', platform: 'feishu' },
      target: {
        id: 'oc_chat_1',
        label: 'oc_chat_1',
        kind: 'group',
        replyMode: 'thread',
        replyTo: 'om_parent',
      },
      body: '[image]',
      status: 'failed',
      meta: {
        operationId: 'op-fail-1',
        contentType: 'image',
        code: 'CHANNEL_PERMISSION_DENIED',
      },
    })
    expect(JSON.stringify(failed)).not.toContain('media:secret_handle_id')
  })

  it('emits promoted-message $cordisx for channel send-many including partial/null receipts', () => {
    const account = { adapterId: 'feishu', accountId: 'cli_bot', tenantId: 'tenant_1' }
    const targets = [
      { id: 'oc_1', kind: 'group', replyMode: 'conversation' },
      { id: 'oc_2', kind: 'direct', replyMode: 'conversation' },
    ]

    const allSent = buildChannelToolPresentation(
      'send-many',
      { account, targets, text: 'Broadcast update', operationId: 'op-many-1' },
      {
        status: 'ok',
        operationId: 'op-many-1',
        deliveryState: 'sent',
        receipts: [
          { state: 'sent', externalMessageId: 'om_1' },
          { state: 'sent', externalMessageId: 'om_2' },
        ],
      },
    )
    expect(allSent).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'promoted-message',
      type: 'channel.send-many',
      channel: { adapterId: 'feishu', platform: 'feishu' },
      target: {
        label: 'oc_1 (+1)',
        replyMode: 'conversation',
        count: 2,
        targets: [
          { id: 'oc_1', label: 'oc_1', kind: 'group', replyMode: 'conversation' },
          { id: 'oc_2', label: 'oc_2', kind: 'direct', replyMode: 'conversation' },
        ],
      },
      body: 'Broadcast update',
      status: 'sent',
      meta: {
        operationId: 'op-many-1',
        externalMessageId: 'om_1',
        externalMessageIds: ['om_1', 'om_2'],
        deliveryState: 'sent',
        contentType: 'text',
        targetCount: 2,
        sentCount: 2,
      },
    })

    // Partial null receipt must NOT report 'sent'.
    const partialNull = buildChannelToolPresentation(
      'send-many',
      { account, targets, text: 'Broadcast update', operationId: 'op-many-2' },
      {
        status: 'partial',
        operationId: 'op-many-2',
        deliveryState: 'unknown',
        attempted: 1,
        code: 'CHANNEL_GENERATION_CHANGED',
        receipts: [{ state: 'sent', externalMessageId: 'om_1' }, null],
      },
    )
    expect(partialNull?.status).toBe('pending')
    expect(partialNull?.meta).toMatchObject({
      operationId: 'op-many-2',
      externalMessageId: 'om_1',
      sentCount: 1,
      attempted: 1,
      code: 'CHANNEL_GENERATION_CHANGED',
    })
  })

  it('emits promoted-message $cordisx for channel ask with options and presentation metadata', () => {
    const presentation = buildChannelToolPresentation(
      'ask',
      {
        account: { adapterId: 'feishu', accountId: 'cli_bot', tenantId: 't' },
        target: { id: 'oc_group', kind: 'group', replyMode: 'reply', replyTo: 'om_origin' },
        question: 'Deploy to production?',
        options: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'No' },
        ],
        operationId: 'op-ask-1',
      },
      {
        status: 'ok',
        generation: 'gen-1',
        operationId: 'op-ask-1',
        presentation: 'card',
        deliveryState: 'sent',
        receipt: { state: 'sent', externalMessageId: 'om_q_1' },
      },
    )
    expect(presentation).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'promoted-message',
      type: 'channel.ask',
      channel: { adapterId: 'feishu', platform: 'feishu' },
      target: {
        id: 'oc_group',
        label: 'oc_group',
        kind: 'group',
        replyMode: 'reply',
        replyTo: 'om_origin',
      },
      body: 'Deploy to production?',
      options: [{ label: 'Yes', value: 'yes' }, { label: 'No' }],
      status: 'sent',
      meta: {
        operationId: 'op-ask-1',
        externalMessageId: 'om_q_1',
        deliveryState: 'sent',
        presentation: 'card',
        optionsCount: 2,
      },
    })
  })

  it('emits step-summary $cordisx for channel reaction (add, remove, failure)', () => {
    const added = buildChannelToolPresentation(
      'reaction',
      { action: 'add', emojiType: 'THUMBSUP' },
      { status: 'ok', receipt: { reactionId: 'react_1', emojiType: 'THUMBSUP' } },
    )
    expect(added).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'step-summary',
      type: 'channel.reaction',
      summary: 'Added reaction THUMBSUP',
      status: 'completed',
      meta: { action: 'add', emojiType: 'THUMBSUP', reactionId: 'react_1' },
    })

    const removed = buildChannelToolPresentation(
      'reaction',
      { action: 'remove', reactionId: 'react_1' },
      { status: 'ok', receipt: { reactionId: 'react_1', removed: true } },
    )
    expect(removed).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'step-summary',
      type: 'channel.reaction',
      summary: 'Removed reaction',
      status: 'completed',
      meta: { action: 'remove', reactionId: 'react_1', removed: true },
    })

    const failed = buildChannelToolPresentation(
      'reaction',
      { action: 'add', emojiType: 'THUMBSUP' },
      { status: 'unavailable', code: 'CHANNEL_REACTION_UNAVAILABLE' },
    )
    expect(failed).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'step-summary',
      type: 'channel.reaction',
      summary: 'Failed to add reaction (CHANNEL_REACTION_UNAVAILABLE)',
      status: 'failed',
      meta: { action: 'add', emojiType: 'THUMBSUP', code: 'CHANNEL_REACTION_UNAVAILABLE' },
    })
  })

  it('emits step-summary $cordisx for channel memory write/update/recall/forget and never leaks identity challenge tokens', () => {
    const written = buildChannelToolPresentation(
      'memory',
      { action: 'remember', record: { kind: 'fact', title: 'Release owner', summary: 'Alice owns release' } },
      { status: 'ok', result: { id: 'mem_1', revision: 1, kind: 'fact', title: 'Release owner' } },
    )
    expect(written).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'step-summary',
      type: 'channel.memory',
      summary: 'Saved memory: Release owner',
      status: 'completed',
      meta: {
        action: 'remember',
        operation: 'write',
        recordId: 'mem_1',
        revision: 1,
        kind: 'fact',
        title: 'Release owner',
      },
    })

    const updated = buildChannelToolPresentation(
      'memory',
      { action: 'update', id: 'mem_1', revision: 1, record: { kind: 'fact', title: 'Release owner v2' } },
      { status: 'ok', result: { id: 'mem_1', revision: 2, kind: 'fact', title: 'Release owner v2' } },
    )
    expect(updated).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'step-summary',
      type: 'channel.memory',
      summary: 'Updated memory: Release owner v2',
      status: 'completed',
      meta: {
        action: 'update',
        operation: 'update',
        recordId: 'mem_1',
        revision: 2,
        kind: 'fact',
        title: 'Release owner v2',
      },
    })

    const recalled = buildChannelToolPresentation(
      'memory',
      { action: 'search-page', query: 'Cedar', entity: 'cedar' },
      { status: 'ok', result: { cards: [{ id: 'mem_1' }, { id: 'mem_2' }] } },
    )
    expect(recalled).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'step-summary',
      type: 'channel.memory',
      summary: 'Recalled 2 memories for "Cedar"',
      status: 'completed',
      meta: {
        action: 'search-page',
        operation: 'recall',
        count: 2,
        query: 'Cedar',
        entity: 'cedar',
      },
    })

    const recallAlias = buildChannelToolPresentation(
      'memory',
      { action: 'recall', query: 'deploy' },
      { status: 'ok', result: [{ id: 'mem_1' }] },
    )
    expect(recallAlias).toMatchObject({
      placement: 'step-summary',
      type: 'channel.memory',
      summary: 'Recalled 1 memory for "deploy"',
      status: 'completed',
      meta: { action: 'recall', operation: 'recall', count: 1, query: 'deploy' },
    })

    const identityConfirm = buildChannelToolPresentation(
      'memory',
      { action: 'identity-confirm', challenge: 'SUPER_SECRET_CHALLENGE_TOKEN_999' },
      { status: 'ok', result: { id: 'secret_binding_id', confirmed: true } },
    )
    expect(identityConfirm).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'step-summary',
      type: 'channel.memory',
      summary: 'Updated memory identity',
      status: 'completed',
      meta: { action: 'identity-confirm', operation: 'manage' },
    })
    expect(JSON.stringify(identityConfirm)).not.toContain('SUPER_SECRET_CHALLENGE_TOKEN_999')
    expect(JSON.stringify(identityConfirm)).not.toContain('secret_binding_id')
  })

  it('never leaks --context, progressToken, CORDISX_HOME, CODEX_THREAD_ID, or credentials in runConfiguredChannelCommand stdout $cordisx', async () => {
    const secretContext = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718'
    const secretProgressToken = 'prog_secret_token_do_not_expose_12345'
    const secretCordisxHome = '/Users/private/.cordisx-secret-home'
    const secretThreadId = '01a10000-0000-7000-8000-secretthread'

    vi.stubEnv('CORDISX_HOME', secretCordisxHome)
    vi.stubEnv('CODEX_THREAD_ID', secretThreadId)

    rpc.mockResolvedValueOnce({
      status: 'ok',
      generation: 'gen-secret',
      operationId: 'op-progress-1',
      deliveryState: 'sent',
      receipt: { state: 'sent', externalMessageId: 'om_prog_1', deliveryId: 'delivery:secret-hash' },
    })

    const stdout = vi.fn()
    await runConfiguredChannelCommand([
      'send',
      '--profile',
      'default',
      '--context',
      secretContext,
      '--input',
      JSON.stringify({
        account: { adapterId: 'feishu', accountId: 'cli_bot', tenantId: 'tenant_1' },
        target: { id: 'oc_chat_sec', kind: 'direct', replyMode: 'conversation' },
        text: 'Working on it...',
        operationId: 'op-progress-1',
        progressToken: secretProgressToken,
      }),
    ], stdout)

    expect(stdout).toHaveBeenCalledOnce()
    const emitted = JSON.parse(stdout.mock.calls[0]![0]) as Record<string, unknown>
    expect(emitted.status).toBe('ok')
    expect(emitted.deliveryState).toBe('sent')
    expect(emitted.$cordisx).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'promoted-message',
      type: 'channel.send',
      channel: { adapterId: 'feishu', platform: 'feishu' },
      target: { id: 'oc_chat_sec', label: 'oc_chat_sec', kind: 'direct', replyMode: 'conversation' },
      body: 'Working on it...',
      status: 'sent',
      meta: {
        operationId: 'op-progress-1',
        externalMessageId: 'om_prog_1',
        deliveryState: 'sent',
        contentType: 'text',
      },
    })

    const serializedPresentation = JSON.stringify(emitted.$cordisx)
    for (
      const forbidden of [
        secretContext,
        secretProgressToken,
        secretCordisxHome,
        secretThreadId,
        'secret-cordisx-home-path',
        'delivery:secret-hash',
        'gen-secret',
        'progressToken',
      ]
    ) {
      expect(serializedPresentation).not.toContain(forbidden)
    }
  })

  it('attaches $cordisx through runConfiguredChannelCommand for memory subcommands and leaves non-presented operations untouched', async () => {
    rpc.mockResolvedValueOnce({
      status: 'ok',
      result: { id: 'mem_42', revision: 1, kind: 'preference', title: 'Prefer concise replies' },
    })
    const memoryOut = vi.fn()
    await runConfiguredChannelCommand([
      'memory',
      'remember',
      '--context',
      'deadbeef'.repeat(6),
      '--input',
      JSON.stringify({ record: { kind: 'preference', title: 'Prefer concise replies', summary: 'Keep it brief' } }),
    ], memoryOut)

    const memoryJson = JSON.parse(memoryOut.mock.calls[0]![0]) as Record<string, unknown>
    expect(memoryJson.status).toBe('ok')
    expect(memoryJson.result).toEqual({
      id: 'mem_42',
      revision: 1,
      kind: 'preference',
      title: 'Prefer concise replies',
    })
    expect(memoryJson.$cordisx).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'step-summary',
      type: 'channel.memory',
      summary: 'Saved memory: Prefer concise replies',
      status: 'completed',
      meta: {
        action: 'remember',
        operation: 'write',
        recordId: 'mem_42',
        revision: 1,
        kind: 'preference',
        title: 'Prefer concise replies',
      },
    })
    expect(JSON.stringify(memoryJson.$cordisx)).not.toContain('deadbeef')

    // Non-presented operations like `connections` must remain completely untouched.
    const connectionsResult = { status: 'ok', generation: 'g1', connections: [] }
    rpc.mockResolvedValueOnce(connectionsResult)
    const connOut = vi.fn()
    await runConfiguredChannelCommand(['connections'], connOut)
    expect(connOut).toHaveBeenCalledWith(JSON.stringify(connectionsResult))
  })
})
