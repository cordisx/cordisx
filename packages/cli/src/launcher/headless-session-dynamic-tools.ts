import { sessionAgentOperation, sessionAgentTools } from '../../assets/launcher/session-agent-tools.mjs'
import { channelAgentOperation, channelAgentTools } from '../../assets/launcher/channel-agent-tools.mjs'
import { channelSkillTool, readChannelSkill } from '../../assets/launcher/channel-skill-resources.mjs'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const names = new Set(sessionAgentTools.map(tool => `cordisx_${tool.name}`))
const channelNames = new Set([
  'channel_runtime_switch',
  'channel_runtime_switch_status',
  'channel_runtime_switch_history',
  'channel_task_create',
  'channel_task_list',
  'channel_task_status',
  'channel_task_read',
  'channel_task_send',
  'channel_task_cancel',
])

/** Dynamic tools are supplied only to newly created headless Channel Codex threads. */
export const HEADLESS_SESSION_TOOLS = Object.freeze([
  ...sessionAgentTools.map(tool => ({
    type: 'function',
    name: `cordisx_${tool.name}`,
    description: tool.description,
    inputSchema: tool.inputSchema,
  })),
  ...channelAgentTools.filter(tool => channelNames.has(tool.name)).map(tool => ({ type: 'function', ...tool })),
  { type: 'function', ...channelSkillTool },
])

/** Tool call identity is the app-server's thread and turn, never a model argument. */
export async function headlessSessionToolCall(
  value: unknown,
  call: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>,
  channelCall?: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>,
) {
  const params = object(value), name = params.tool
  if (typeof name !== 'string' || name !== channelSkillTool.name && !names.has(name) && !channelNames.has(name)) {
    return undefined
  }
  const unavailable = {
    success: false,
    contentItems: [{ type: 'inputText' as const, text: '{"status":"unavailable"}' }],
  }
  if (
    typeof params.threadId !== 'string' || typeof params.turnId !== 'string'
    || params.namespace !== undefined && params.namespace !== null
  ) return unavailable
  try {
    const metadata = {
      'x-codex-turn-metadata': JSON.stringify({ thread_id: params.threadId, turn_id: params.turnId }),
    }
    const value = name === channelSkillTool.name
      ? { status: 'ok', content: await readChannelSkill(params.arguments) }
      : channelNames.has(name)
      ? await channelCall?.(channelAgentOperation(name)!.slice('channel:'.length), params.arguments ?? {}, metadata)
        ?? { status: 'unavailable' }
      : await call(sessionAgentOperation(name.slice('cordisx_'.length))!, params.arguments ?? {}, metadata)
    const text = JSON.stringify(value)
    if (text.length > 128_000) return unavailable
    const status = object(value).status
    return {
      success: !['rejected', 'unavailable', 'failed', 'reconciliation-required', 'expired'].includes(String(status)),
      contentItems: [{ type: 'inputText' as const, text }],
    }
  } catch {
    return unavailable
  }
}
