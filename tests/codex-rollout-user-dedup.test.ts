import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearTimelineIndexCacheForTests,
  getTimelineIndexCacheStatsForTests,
  readCodexRolloutTail,
  readTranscriptTimelineIndex,
  resetTimelineIndexCacheStatsForTests,
} from '../packages/cli/src/local-history/index.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`
const SESSION_ID = '01a2c354-22b7-7320-b202-081b52e5c427'
const STAGED_ID = '2f205b5c-faf8-45dd-80a5-21b7e3ac9bcf-image.png'

const tempDirs: string[] = []
const ORIGINAL_CORDISX_HOME = process.env.CORDISX_HOME

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearTimelineIndexCacheForTests()
  resetTimelineIndexCacheStatsForTests()
  if (ORIGINAL_CORDISX_HOME === undefined) {
    delete process.env.CORDISX_HOME
  } else {
    process.env.CORDISX_HOME = ORIGINAL_CORDISX_HOME
  }
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('Codex/Aiden rollout user-message deduplication', () => {
  it('deduplicates Aiden response_item -> turn_id-less event_msg user_message echoes for initial prompts, images, and mid-turn steers', async () => {
    const dir = await makeTempDir('cx-aiden-dedup-')
    const stagedPath = `/Users/example/.cordisx/attachments/default/${STAGED_ID}`
    const rolloutPath = path.join(dir, `rollout-2026-12-30T03-43-21-${SESSION_ID}.jsonl`)
    const lines = [
      JSON.stringify({
        timestamp: '2026-12-29T20:29:07.409Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-img-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:29:07.714Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-img-1',
          role: 'user',
          internal_chat_message_metadata_passthrough: {
            turn_id: 'turn-img-1',
            content_item_kinds: ['user.text', 'user.text', 'user.image', 'user.text'],
          },
          content: [
            { type: 'input_text', text: '锁屏后再解锁才恢复，帮我看下截图。' },
            { type: 'input_text', text: `<image name=[Image #1] path="${stagedPath}">` },
            { type: 'input_image', image_url: TINY_PNG_DATA_URL },
            { type: 'input_text', text: '</image>' },
          ],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:29:07.716Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          client_id: 'client-img-1',
          message: '锁屏后再解锁才恢复，帮我看下截图。',
          local_images: [stagedPath],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:29:21.038Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: '截图里是通用控制。' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:31:58.937Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-img-1', last_agent_message: '截图里是通用控制。' },
      }),
      // Active in-progress turn with initial prompt + 2 mid-turn steers (each written as response_item + event_msg).
      JSON.stringify({
        timestamp: '2026-12-29T20:39:21.623Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-active-2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:39:21.954Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-init-2',
          role: 'user',
          internal_chat_message_metadata_passthrough: {
            turn_id: 'turn-active-2',
            content_item_kinds: ['user.text'],
          },
          content: [{ type: 'input_text', text: '我另外一台电脑可以通过 SSH 连上去。' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:39:21.957Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          client_id: 'client-init-2',
          message: '我另外一台电脑可以通过 SSH 连上去。',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:39:58.373Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1200, output_tokens: 100, total_tokens: 1300 },
            last_token_usage: { input_tokens: 1200, output_tokens: 100, total_tokens: 1300 },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:36.246Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: '我先核对 SSH 别名。' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:46.593Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-steer-1',
          role: 'user',
          internal_chat_message_metadata_passthrough: {
            turn_id: 'turn-active-2',
            content_item_kinds: ['user.text'],
          },
          content: [{ type: 'input_text', text: '刚刚又出现这个问题了，鼠标挪不过去了。' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:46.596Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          client_id: 'client-steer-1',
          message: '刚刚又出现这个问题了，鼠标挪不过去了。',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:59.061Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 2400, output_tokens: 250, total_tokens: 2650 },
            last_token_usage: { input_tokens: 1200, output_tokens: 150, total_tokens: 1350 },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:59.108Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-steer-2',
          role: 'user',
          internal_chat_message_metadata_passthrough: {
            turn_id: 'turn-active-2',
            content_item_kinds: ['user.text'],
          },
          content: [{ type: 'input_text', text: '现在又恢复了。' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:59.108Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          client_id: 'client-steer-2',
          message: '现在又恢复了。',
        },
      }),
    ]
    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const tail = await readCodexRolloutTail(rolloutPath, { limit: 10 })
    expect(tail.turns.map(t => t.id)).toEqual(['turn-img-1', 'turn-active-2'])

    const turn1Users = tail.turns[0]!.items.filter(i => i.kind === 'user-message')
    expect(turn1Users).toHaveLength(1)
    expect(turn1Users[0]!.id).toBe('msg-img-1')
    expect(turn1Users[0]!.text).toBe('锁屏后再解锁才恢复，帮我看下截图。')
    expect(turn1Users[0]!.inputAssociation?.inputId).toBe('client-img-1')
    expect(turn1Users[0]!.attachmentSummary).toEqual({ images: 1 })
    expect(turn1Users[0]!.imageAttachments?.[0]?.stagedId).toBe(STAGED_ID)

    const turn2 = tail.turns[1]!
    expect(turn2.state).toBe('in-progress')
    const turn2Users = turn2.items.filter(i => i.kind === 'user-message')
    expect(turn2Users.map(u => ({ id: u.id, text: u.text, inputId: u.inputAssociation?.inputId }))).toEqual([
      { id: 'msg-init-2', text: '我另外一台电脑可以通过 SSH 连上去。', inputId: 'client-init-2' },
      { id: 'msg-steer-1', text: '刚刚又出现这个问题了，鼠标挪不过去了。', inputId: 'client-steer-1' },
      { id: 'msg-steer-2', text: '现在又恢复了。', inputId: 'client-steer-2' },
    ])
    expect(turn2.usage?.totalTokens).toBe(2650)

    // Verify `limit: 1` backward scan does not prematurely stop mid-turn on multi-steer user pairs.
    const latestOnly = await readCodexRolloutTail(rolloutPath, { limit: 1 })
    expect(latestOnly.turns.map(t => t.id)).toEqual(['turn-active-2'])
    expect(latestOnly.turns[0]!.items.filter(i => i.kind === 'user-message')).toHaveLength(3)
    expect(latestOnly.hasOlderTurns).toBe(true)
  })

  it('deduplicates Codex event_msg -> response_item order and item_completed -> event_msg echoes cleanly', async () => {
    const dir = await makeTempDir('cx-codex-order-')
    const rolloutPath = path.join(dir, `rollout-2026-12-30T04-00-00-${SESSION_ID}.jsonl`)
    const lines = [
      // Turn 1: event_msg/user_message BEFORE response_item (no meta turn_id), including a mid-turn steer.
      JSON.stringify({
        timestamp: '2026-12-30T04:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'codex-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:00:00.100Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Check test status' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:00:00.102Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-codex-1',
          role: 'user',
          content: [{ type: 'input_text', text: 'Check test status' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:00:05.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'Running tests now.' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:00:06.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'codex-1', message: 'Focus on local-history' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:00:06.002Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-codex-steer',
          role: 'user',
          content: [{ type: 'input_text', text: 'Focus on local-history' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:00:10.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'codex-1', last_agent_message: 'All green.' },
      }),
      // Turn 2: item_completed(UserMessage) followed by turn_id-less event_msg/user_message echo.
      JSON.stringify({
        timestamp: '2026-12-30T04:01:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'codex-2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:01:00.100Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'codex-2',
          item: {
            type: 'UserMessage',
            id: 'item-user-2',
            content: [{ type: 'text', text: 'Ship it' }],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:01:00.102Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Ship it' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:01:05.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'codex-2', last_agent_message: 'Done.' },
      }),
    ]
    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const tail = await readCodexRolloutTail(rolloutPath, { limit: 10 })
    expect(tail.turns.map(t => t.id)).toEqual(['codex-1', 'codex-2'])
    expect(tail.turns[0]!.items.filter(i => i.kind === 'user-message').map(u => ({ id: u.id, text: u.text }))).toEqual([
      { id: 'msg-codex-1', text: 'Check test status' },
      { id: 'msg-codex-steer', text: 'Focus on local-history' },
    ])
    expect(tail.turns[1]!.items.filter(i => i.kind === 'user-message').map(u => ({ id: u.id, text: u.text }))).toEqual([
      { id: 'item-user-2', text: 'Ship it' },
    ])
  })

  it('preserves genuine separate turns with identical text in legacy turn_id-less rollouts', async () => {
    const dir = await makeTempDir('cx-codex-repeat-')
    const legacyPath = path.join(dir, `rollout-2026-12-30T04-05-00-${SESSION_ID}.jsonl`)
    const lines = [
      // Turn 1: response_item + immediate event_msg echo -> 1 turn.
      JSON.stringify({
        timestamp: '2026-12-30T04:05:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-r1',
          role: 'user',
          content: [{ type: 'input_text', text: '继续。' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:05:00.002Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:05:01.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: '第一步完成。' },
      }),
      // Turn 2: identical prompt after assistant reply -> MUST be a new turn.
      JSON.stringify({
        timestamp: '2026-12-30T04:05:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
      // Turn 3: back-to-back event_msg with identical text and no assistant reply -> MUST be a new turn.
      JSON.stringify({
        timestamp: '2026-12-30T04:05:02.200Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
      // Turn 4: response_item after task_complete (no assistant text) -> MUST be a new turn.
      JSON.stringify({
        timestamp: '2026-12-30T04:05:10.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:05:11.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-r4',
          role: 'user',
          content: [{ type: 'input_text', text: '继续。' }],
        },
      }),
      // Turn 5: event_msg with same text 20s later (beyond echo window) -> MUST be a new turn.
      JSON.stringify({
        timestamp: '2026-12-30T04:05:31.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
    ]
    await writeFile(legacyPath, `${lines.join('\n')}\n`, 'utf8')

    const tail = await readCodexRolloutTail(legacyPath, { limit: 10 })
    expect(tail.turns).toHaveLength(5)
    expect(tail.turns.map(t => t.items.filter(i => i.kind === 'user-message').map(u => u.text))).toEqual([
      ['继续。'],
      ['继续。'],
      ['继续。'],
      ['继续。'],
      ['继续。'],
    ])
  })

  it('deduplicates timelineIndex for Aiden response_item -> event_msg (with images, mid-turn steers, incremental append) and Codex event_msg -> response_item, and invalidates stale v1 disk cache', async () => {
    const root = await makeTempDir('cx-codex-dedup-idx-')
    const cordisxHome = path.join(root, 'cordisx-home')
    process.env.CORDISX_HOME = cordisxHome
    const rolloutPath = path.join(root, 'rollout-aiden-dedup.jsonl')

    const part1 = [
      JSON.stringify({
        timestamp: '2026-12-29T20:29:07.409Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'u-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:29:07.714Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-u-1',
          role: 'user',
          internal_chat_message_metadata_passthrough: {
            turn_id: 'u-1',
            content_item_kinds: ['user.text', 'user.text', 'user.image', 'user.text'],
          },
          content: [
            { type: 'input_text', text: '看下这张截图' },
            {
              type: 'input_text',
              text: '<image name=[Image #1] path="/Users/x/.cordisx/attachments/default/a-image.png">',
            },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
            { type: 'input_text', text: '</image>' },
          ],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:29:07.716Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '看下这张截图' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:31:58.937Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'u-1', last_agent_message: '已排查。' },
      }),
      // Turn 2: initial prompt + steer 1 + steer 2 response_item (before its event_msg is appended).
      JSON.stringify({
        timestamp: '2026-12-29T20:39:21.623Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'u-2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:39:21.954Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-u-2',
          role: 'user',
          internal_chat_message_metadata_passthrough: { turn_id: 'u-2', content_item_kinds: ['user.text'] },
          content: [{ type: 'input_text', text: '通过 SSH 查一下另一台 Mac' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:39:21.957Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '通过 SSH 查一下另一台 Mac' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:46.593Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-steer-1',
          role: 'user',
          internal_chat_message_metadata_passthrough: { turn_id: 'u-2', content_item_kinds: ['user.text'] },
          content: [{ type: 'input_text', text: '刚刚又断了' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:46.596Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '刚刚又断了' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:40:59.108Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-steer-2',
          role: 'user',
          internal_chat_message_metadata_passthrough: { turn_id: 'u-2', content_item_kinds: ['user.text'] },
          content: [{ type: 'input_text', text: '现在恢复了' }],
        },
      }),
    ].join('\n') + '\n'
    await writeFile(rolloutPath, part1, 'utf8')

    const idxBeforeEcho = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idxBeforeEcho.totalTurns).toBe(2)
    expect(idxBeforeEcho.turns.map(t => ({ turnId: t.turnId, preview: t.preview }))).toEqual([
      { turnId: 'u-1', preview: '看下这张截图' },
      { turnId: 'u-2', preview: '通过 SSH 查一下另一台 Mac' },
    ])

    // Append steer 2's turn_id-less event_msg echo, Codex event_msg -> response_item, and item_completed -> event_msg.
    const part2 = [
      JSON.stringify({
        timestamp: '2026-12-29T20:40:59.110Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '现在恢复了' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:46:02.003Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'u-2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:47:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'u-3' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:47:00.100Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Codex order prompt' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:47:00.102Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-u-3',
          role: 'user',
          content: [{ type: 'input_text', text: 'Codex order prompt' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:47:05.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'u-3' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:48:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'u-4' },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:48:00.100Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'u-4',
          item: { type: 'UserMessage', id: 'item-u-4', content: [{ type: 'text', text: 'Item completed prompt' }] },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-29T20:48:00.102Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Item completed prompt' },
      }),
    ].join('\n') + '\n'
    await appendFile(rolloutPath, part2, 'utf8')

    const idxAfter = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idxAfter.totalTurns).toBe(4)
    expect(idxAfter.turns.map(t => ({ turnId: t.turnId, preview: t.preview }))).toEqual([
      { turnId: 'u-1', preview: '看下这张截图' },
      { turnId: 'u-2', preview: '通过 SSH 查一下另一台 Mac' },
      { turnId: 'u-3', preview: 'Codex order prompt' },
      { turnId: 'u-4', preview: 'Item completed prompt' },
    ])

    // Verify stale version: 1 disk cache entries are ignored and rescanned cleanly.
    const cacheDir = path.join(cordisxHome, 'cache', 'timeline-index')
    const [cacheFile] = (await readdir(cacheDir)).filter(f => f.endsWith('.json'))
    expect(cacheFile).toBeTruthy()
    const rawCached = JSON.parse(await readFile(path.join(cacheDir, cacheFile!), 'utf8'))
    expect(rawCached.version).toBe(2)
    await writeFile(
      path.join(cacheDir, cacheFile!),
      JSON.stringify({ ...rawCached, version: 1, index: { totalTurns: 99, turns: [] } }),
      'utf8',
    )
    clearTimelineIndexCacheForTests()
    resetTimelineIndexCacheStatsForTests()
    const rescanned = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(rescanned.totalTurns).toBe(4)
    expect(getTimelineIndexCacheStatsForTests()).toMatchObject({ diskHits: 0, fullScans: 1 })
  })

  it('preserves genuine separate turns with identical text in legacy turn_id-less timelineIndex', async () => {
    const root = await makeTempDir('cx-codex-repeat-idx-')
    const rolloutPath = path.join(root, 'rollout-repeat.jsonl')
    const lines = [
      // Turn 1: response_item + event_msg echo -> 1 turn.
      JSON.stringify({
        timestamp: '2026-12-30T04:05:00.000Z',
        type: 'response_item',
        payload: { type: 'message', id: 'm1', role: 'user', content: [{ type: 'input_text', text: '继续。' }] },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:05:00.002Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
      // Turn 2: subsequent event_msg with identical text -> new turn (already saw user_message source).
      JSON.stringify({
        timestamp: '2026-12-30T04:05:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
      // Turn 3: back-to-back event_msg -> new turn.
      JSON.stringify({
        timestamp: '2026-12-30T04:05:01.100Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
      // Turn 4: response_item + turn_aborted -> Turn 5: event_msg 1s later.
      JSON.stringify({
        timestamp: '2026-12-30T04:05:10.000Z',
        type: 'response_item',
        payload: { type: 'message', id: 'm4', role: 'user', content: [{ type: 'input_text', text: '继续。' }] },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:05:10.500Z',
        type: 'event_msg',
        payload: { type: 'turn_aborted' },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:05:11.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
      // Turn 6: response_item followed 20s later by event_msg -> Turn 7 (beyond echo window).
      JSON.stringify({
        timestamp: '2026-12-30T04:05:20.000Z',
        type: 'response_item',
        payload: { type: 'message', id: 'm6', role: 'user', content: [{ type: 'input_text', text: '继续。' }] },
      }),
      JSON.stringify({
        timestamp: '2026-12-30T04:05:40.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '继续。' },
      }),
    ]
    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const idx = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idx.totalTurns).toBe(7)
    expect(idx.turns.every(t => t.preview === '继续。')).toBe(true)
  })
})
