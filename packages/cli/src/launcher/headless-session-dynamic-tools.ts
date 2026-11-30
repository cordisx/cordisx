import { sessionAgentOperation, sessionAgentTools } from '../../assets/launcher/session-agent-tools.mjs'
import { channelSkillTool, readChannelSkill } from '../../assets/launcher/channel-skill-resources.mjs'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const names = new Set(sessionAgentTools.map(tool => `cordisx_${tool.name}`))

/** Dynamic tools are supplied only to newly created headless Channel Codex threads. */
export const HEADLESS_SESSION_TOOLS = Object.freeze([
  ...sessionAgentTools.map(tool => ({
    type: 'function',
    name: `cordisx_${tool.name}`,
    description: `${tool.description} In headless Channel mode, only external-runtime targets are supported.`,
    inputSchema: tool.inputSchema,
  })),
  { type: 'function', ...channelSkillTool },
])

/** Tool call identity is the app-server's thread and turn, never a model argument. */
export async function headlessSessionToolCall(
  value: unknown,
  call: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>,
) {
  const params = object(value), name = params.tool
  if (typeof name !== 'string' || name !== channelSkillTool.name && !names.has(name)) return undefined
  const unavailable = {
    success: false,
    contentItems: [{ type: 'inputText' as const, text: '{"status":"unavailable"}' }],
  }
  if (
    typeof params.threadId !== 'string' || typeof params.turnId !== 'string'
    || params.namespace !== undefined && params.namespace !== null
  ) return unavailable
  try {
    const value = name === channelSkillTool.name
      ? { status: 'ok', content: await readChannelSkill(params.arguments) }
      : await call(sessionAgentOperation(name.slice('cordisx_'.length))!, params.arguments ?? {}, {
        'x-codex-turn-metadata': JSON.stringify({ thread_id: params.threadId, turn_id: params.turnId }),
      })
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
