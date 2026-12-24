export interface ProjectSelection {
  projectId: string
  cwd: string
  roots: string[]
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function toolResult(value: unknown): Record<string, unknown> {
  const raw = object(value)
  if (raw.isError === true) throw new Error('NATIVE_TOOL_REJECTED')
  const block = Array.isArray(raw.content) ? raw.content.map(object).find(row => row.type === 'text') : undefined
  const result = raw.structuredContent
    ? object(raw.structuredContent)
    : typeof block?.text === 'string'
    ? object(JSON.parse(block.text))
    : undefined
  if (result) {
    if (result.error || ['rejected', 'failed', 'unavailable'].includes(String(result.status))) {
      throw new Error('NATIVE_TOOL_REJECTED')
    }
    return result
  }
  throw new Error('NATIVE_TOOL_UNCONFIRMED')
}
export function projectSandbox(project: ProjectSelection, value: unknown, auxiliaryRoot?: string) {
  const sandbox = object(value)
  if (sandbox.type === 'readOnly') return { ...sandbox, type: 'readOnly' }
  // Selecting a repository establishes a write boundary even for an old full-access chat.
  if (!['workspaceWrite', 'dangerFullAccess'].includes(String(sandbox.type))) {
    throw new Error('SANDBOX_CONTEXT_UNAVAILABLE')
  }
  return {
    type: 'workspaceWrite',
    writableRoots: [...project.roots, ...(auxiliaryRoot ? [auxiliaryRoot] : [])],
    networkAccess: sandbox.type === 'dangerFullAccess' || sandbox.networkAccess === true,
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: true,
  }
}
export function projectResume(project: ProjectSelection, sandbox: Record<string, unknown>) {
  return {
    cwd: project.cwd,
    runtimeWorkspaceRoots: project.roots,
    permissions: null,
    sandbox: sandbox.type === 'readOnly' ? 'read-only' : 'workspace-write',
    config: {
      'sandbox_workspace_write.writable_roots': sandbox.writableRoots ?? project.roots,
      'sandbox_workspace_write.network_access': sandbox.networkAccess === true,
      'sandbox_workspace_write.exclude_tmpdir_env_var': true,
      'sandbox_workspace_write.exclude_slash_tmp': true,
    },
  }
}
export function projectMatches(
  project: ProjectSelection,
  effective: Record<string, unknown>,
  auxiliaryRoot?: string,
  fullAccess?: true,
) {
  const sandbox = object(effective.sandboxPolicy ?? effective.sandbox)
  if (fullAccess) {
    return effective.cwd === project.cwd && sandbox.type === 'dangerFullAccess'
      && effective.activePermissionProfile === null
  }
  const actual = Array.isArray(sandbox.writableRoots)
    ? [...new Set([effective.cwd, ...sandbox.writableRoots])].sort()
    : []
  const expected = [...new Set([project.cwd, ...project.roots, ...(auxiliaryRoot ? [auxiliaryRoot] : [])])].sort()
  return effective.cwd === project.cwd && (sandbox.type === 'readOnly' || sandbox.type === 'workspaceWrite'
      && JSON.stringify(actual) === JSON.stringify(expected)
      && sandbox.excludeTmpdirEnvVar === true && sandbox.excludeSlashTmp === true)
}
