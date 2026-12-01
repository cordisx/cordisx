export const channelAgentInstructions: string
export const channelAgentTools: readonly {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}[]
export function channelAgentOperation(name: unknown): string | undefined
