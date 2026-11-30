export const sessionAgentTools: readonly {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}[]
export function sessionAgentOperation(name: unknown): string | undefined
