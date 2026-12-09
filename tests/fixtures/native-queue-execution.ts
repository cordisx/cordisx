export function queueExecutionFixture(model: string) {
  const cwd = '/project'
  const roots = [cwd, '/other']
  const collaborationMode = {
    mode: 'default',
    settings: { developer_instructions: null, model, reasoning_effort: 'high' },
  }
  const options = {
    agentMode: 'full-access',
    executionHostId: 'local',
    permissionProfileId: ':danger-full-access',
    shouldSendPermissionOverrides: false,
    usePermissionSelection: false,
    permissionSelection: null,
    serviceTier: null,
    collaborationMode,
  }
  return {
    cwd,
    roots,
    options,
    wire: {
      environments: [{ environmentId: 'local', cwd, runtimeWorkspaceRoots: roots }],
      collaborationMode,
      permissions: ':danger-full-access',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      turnTrigger: 'composer',
      multiAgentMode: 'explicitRequestOnly',
      summary: 'detailed',
      personality: 'pragmatic',
    },
  }
}
