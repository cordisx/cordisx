export const channelSkillTool: {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}
export function readChannelSkill(input: unknown): Promise<string>
