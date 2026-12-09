/** Closed, side-effect-free Platform requests. A missing operation on platform-tasks is the v1 catalog read. */
export function platformObservation(channel: string, operation: unknown): boolean {
  if (channel === 'platform-models') return operation === undefined
  if (channel === 'platform-mcp-apps') return operation === 'resolve-tool-ui' || operation === 'list-app-tools'
  return channel === 'platform-tasks' && (operation === undefined || operation === 'list' || operation === 'models'
    || operation === 'runtime-targets' || operation === 'read' || operation === 'continuation-preview'
    || operation === 'continuation-reconcile')
}
