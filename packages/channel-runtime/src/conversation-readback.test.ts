import { describe, expect, it } from 'vitest'
import { conversationReadback, extractOutboxDisplayText } from './conversation-readback.js'
import type { ChannelStoreState, StoredInboxRecord, StoredOutboxRecord } from './store.js'
import type { ChannelContentBlock } from './types.js'

const account = { adapterId: 'feishu', accountId: 'cli_test', tenantId: 'tenant_1' }
const conversation = { ...account, conversationId: 'oc_group_1', kind: 'group' as const }
const caller = {
  source: 'cordisx:native-channel',
  pluginId: 'host-channel-tools',
  generation: '01a1e159-21f3-7c50-8d80-9ba719e34bf3',
}

function makeState(): ChannelStoreState {
  return {
    contract: 'cordisx.channel-store/v1',
    schemaVersion: 1,
    revision: 1,
    adapters: {},
    inbox: {},
    outbox: {},
    audit: [],
  }
}

function makeOutbox(id: string, overrides: Partial<StoredOutboxRecord>): StoredOutboxRecord {
  return {
    deliveryId: id,
    accountKey: 'acct_1',
    generation: 1,
    caller,
    target: { ...conversation, threadId: conversation.conversationId, semantics: 'conversation' },
    kind: 'reply',
    text: '',
    createdAt: '2026-12-21T09:00:00Z',
    updatedAt: '2026-12-21T09:00:01Z',
    status: 'sent',
    attempts: 1,
    externalMessageId: `om_${id}`,
    ...overrides,
  }
}

function makeInbox(
  id: string,
  content: readonly [ChannelContentBlock, ...ChannelContentBlock[]],
): StoredInboxRecord {
  return {
    recordId: id,
    fingerprint: id,
    accountKey: 'acct_1',
    operationId: id,
    caller,
    generation: 1,
    receivedAt: '2026-12-21T08:00:00Z',
    updatedAt: '2026-12-21T08:00:01Z',
    status: 'applied',
    attempts: 1,
    envelope: {
      input: {
        contract: 'cordisx.channel-user-input/v1',
        schemaVersion: 1,
        role: 'user',
        content,
        source: {
          kind: 'channel',
          event: {
            ...conversation,
            threadId: conversation.conversationId,
            semantics: 'conversation',
            eventId: `ev_${id}`,
            messageId: `om_in_${id}`,
            actor: { ...account, userId: 'ou_user_1' },
          },
        },
        receivedAt: '2026-12-21T08:00:00Z',
      },
    },
  }
}

describe('extractOutboxDisplayText', () => {
  it('returns record.text when non-blank', () => {
    const record = makeOutbox('plain', {
      text: 'Hello plain world',
      content: { type: 'card', title: 'Ignored', body: 'Ignored' },
    })
    expect(extractOutboxDisplayText(record)).toBe('Hello plain world')
  })

  it('extracts text and card outbound content', () => {
    expect(
      extractOutboxDisplayText(
        makeOutbox('typed-text', {
          requestedType: 'text',
          effectiveType: 'text',
          content: { type: 'text', text: 'Typed text reply' },
        }),
      ),
    ).toBe('Typed text reply')

    expect(
      extractOutboxDisplayText(
        makeOutbox('card', {
          requestedType: 'card',
          effectiveType: 'card',
          content: { type: 'card', title: 'Deploy Status', body: 'All checks passed.' },
        }),
      ),
    ).toBe('Deploy Status\n\nAll checks passed.')
  })

  it('extracts v2 richtext legacy blocks and paragraph nodes', () => {
    const record = makeOutbox('rt-v2', {
      requestedType: 'richtext',
      effectiveType: 'richtext',
      content: {
        type: 'richtext',
        blocks: [
          { text: 'Heading', style: 'strong' },
          { text: 'Note', style: 'emphasis' },
          { text: 'npm test', style: 'code' },
          { text: 'Plain line', style: 'plain' },
          {
            type: 'paragraph',
            nodes: [
              { type: 'mention', userId: 'ou_alice' },
              { type: 'text', text: ' please check ', style: 'plain' },
              { type: 'text', text: 'now', style: 'strong' },
              { type: 'text', text: ' or ', style: 'plain' },
              { type: 'text', text: 'later', style: 'emphasis' },
            ],
          },
        ],
      },
    })
    expect(extractOutboxDisplayText(record)).toBe(
      '**Heading**\n\n*Note*\n\n`npm test`\n\nPlain line\n\n@ou_alice please check **now** or *later*',
    )
  })

  it('extracts v3 richtext paragraphs with links, mentions, images, inline code, and fenced code blocks', () => {
    const record = makeOutbox('rt-v3', {
      outboundVersion: 3,
      requestedType: 'richtext',
      effectiveType: 'richtext',
      content: {
        type: 'richtext',
        blocks: [
          {
            type: 'paragraph',
            nodes: [
              { type: 'mention', userId: 'ou_bob' },
              { type: 'text', text: ' see ', style: 'plain' },
              { type: 'link', text: 'PR #1', url: 'https://example.org/pr/1' },
              { type: 'text', text: ' ', style: 'plain' },
              { type: 'image', handle: 'media:img_1' },
            ],
          },
          { type: 'inline-code', text: 'a `b` c' },
          { type: 'code', text: 'const x = 1', language: 'TYPESCRIPT' },
          { type: 'code', text: '```md\nhi\n```' },
        ],
      },
    })
    expect(extractOutboxDisplayText(record)).toBe(
      '@ou_bob see [PR #1](https://example.org/pr/1) [图片]\n\n``a `b` c``\n\n```typescript\nconst x = 1\n```\n\n````\n```md\nhi\n```\n````',
    )
  })

  it('extracts labels for typed media content and record.media', () => {
    expect(
      extractOutboxDisplayText(
        makeOutbox('img-content', { content: { type: 'image', handle: 'media:img1' } }),
      ),
    ).toBe('[图片]')
    expect(
      extractOutboxDisplayText(
        makeOutbox('file-content', { content: { type: 'file', handle: 'media:file1' } }),
      ),
    ).toBe('[文件]')
    expect(
      extractOutboxDisplayText(
        makeOutbox('audio-content', { content: { type: 'audio', handle: 'media:aud1' } }),
      ),
    ).toBe('[语音]')
    expect(
      extractOutboxDisplayText(
        makeOutbox('video-content', { content: { type: 'video', handle: 'media:vid1' } }),
      ),
    ).toBe('[视频]')
    expect(
      extractOutboxDisplayText(
        makeOutbox('img-media', {
          media: {
            type: 'image',
            handle: 'media:img2',
            format: 'png',
            size: 100,
            sha256: 'a'.repeat(64),
          },
        }),
      ),
    ).toBe('[图片]')
    expect(
      extractOutboxDisplayText(
        makeOutbox('file-media', {
          media: {
            type: 'file',
            handle: 'media:file2',
            format: 'pdf',
            filename: 'report.pdf',
            size: 200,
            sha256: 'b'.repeat(64),
          },
        }),
      ),
    ).toBe('[文件]')
  })

  it('extracts questionCard text and options', () => {
    const record = makeOutbox('qcard', {
      questionCard: {
        token: 'c'.repeat(64),
        question: 'Which environment should we deploy?',
        options: ['Staging', 'Production'],
      },
    })
    expect(extractOutboxDisplayText(record)).toBe(
      'Which environment should we deploy?\n\n- Staging\n- Production',
    )
  })

  it('falls back to fallback.text when content is missing or empty', () => {
    const record = makeOutbox('fallback', {
      fallback: { mode: 'text', text: 'Fallback plain text' },
    })
    expect(extractOutboxDisplayText(record)).toBe('Fallback plain text')

    const emptyContent = makeOutbox('fallback-empty', {
      content: { type: 'richtext', blocks: [{ text: '   ', style: 'plain' }] },
      fallback: { mode: 'text', text: 'Used fallback' },
    })
    expect(extractOutboxDisplayText(emptyContent)).toBe('Used fallback')

    expect(extractOutboxDisplayText(makeOutbox('empty', {}))).toBe('')
  })
})

describe('conversationReadback non-text display text', () => {
  it('returns extracted outbox text and non-text inbox attachment labels', () => {
    const state = makeState()
    state.outbox.rt = makeOutbox('rt', {
      requestedType: 'richtext',
      effectiveType: 'richtext',
      outboundVersion: 3,
      content: {
        type: 'richtext',
        blocks: [
          {
            type: 'paragraph',
            nodes: [
              { type: 'text', text: 'Reply with ', style: 'plain' },
              { type: 'link', text: 'docs', url: 'https://example.org/docs' },
            ],
          },
        ],
      },
    })
    state.inbox.img = makeInbox('img', [
      { type: 'attachment', handle: 'att_1', mediaType: 'image/png', size: 123 },
    ])
    state.inbox.audio = makeInbox('audio', [
      { type: 'attachment', handle: 'att_2', mediaType: 'audio/ogg', size: 456 },
    ])
    state.inbox.video = makeInbox('video', [
      { type: 'attachment', handle: 'att_3', mediaType: 'video/mp4', size: 789 },
    ])
    state.inbox.file = makeInbox('file', [
      { type: 'attachment', handle: 'att_4', mediaType: 'application/pdf', name: 'spec.pdf', size: 1000 },
    ])
    state.inbox.mixed = makeInbox('mixed', [
      { type: 'text', text: 'See attached' },
      { type: 'attachment', handle: 'att_5', mediaType: 'image/jpeg', size: 50 },
    ])

    const byId = new Map(
      conversationReadback(state, conversation).entries.map(entry => [entry.id, entry.text]),
    )
    expect(byId.get('rt')).toBe('Reply with [docs](https://example.org/docs)')
    expect(byId.get('img')).toBe('[图片]')
    expect(byId.get('audio')).toBe('[语音]')
    expect(byId.get('video')).toBe('[视频]')
    expect(byId.get('file')).toBe('[文件]')
    expect(byId.get('mixed')).toBe('See attached')
  })
})
