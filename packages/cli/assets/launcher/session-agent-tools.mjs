const runtime = { enum: ['codex', 'claude-code', 'claude', 'agy', 'dsh', 'aiden'] }
const node = {
  type: 'string',
  maxLength: 128,
  description: 'Optional Mesh node selector (nodeId, displayName, local, or all on session_list).',
}
const sessionId = { type: 'string', minLength: 1, maxLength: 512 }
const operationId = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9._:-]+$' }
const params = {
  type: 'object',
  description:
    'For Codex, parameters of the selected App Server method; threadId is supplied by sessionId. Other runtimes, remote Mesh nodes, aiden, and paired SSH workspaces (params.sshWorkspaceId) accept documented Control Plane parameters.',
}
const tool = (name, description, properties, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', additionalProperties: false, properties, required },
})

/** Unified session tools. Older supplemental names remain available for compatibility. */
export const sessionAgentTools = [
  tool(
    'session_list',
    'List sessions. Codex supports native list filters and loaded view; Channel-scoped Codex and other runtimes list only sessions owned by this caller with cursor and limit. Optional node targets a Mesh peer (nodeId, displayName, local, or all) and runtime=aiden lists Aiden sessions via Control Plane.',
    {
      runtime,
      node,
      view: { enum: ['all', 'loaded'] },
      params,
    },
    ['runtime'],
  ),
  tool(
    'session_read',
    'Read a session, native turn/item pages, goal or CordisX saved settings/defaults. For turn-status, params.turnId optionally selects an exact earlier turn; omit it for the current turn. Supports optional node (Mesh peer) and runtime=aiden via Control Plane. Defaults never target a session.',
    {
      runtime,
      node,
      sessionId,
      view: {
        enum: [
          'thread',
          'turn-status',
          'turns',
          'items',
          'goal',
          'execution',
          'fast',
          'project',
          'execution-defaults',
          'model-defaults',
        ],
      },
      params,
    },
    ['runtime', 'view'],
  ),
  tool(
    'session_watch',
    'Read or wait for bounded progress events for one session (supports optional Mesh node and runtime=aiden via Control Plane). Supply nextCursor from the prior result. History before observation, connection loss and buffer gaps are reported, not reconstructed.',
    {
      runtime,
      node,
      sessionId,
      cursor: { type: 'string', maxLength: 128 },
      timeoutMs: { type: 'integer', minimum: 0, maximum: 25000 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
    ['runtime', 'sessionId'],
  ),
  tool(
    'session_create',
    'Create a session only on user request. Channel-scoped Codex and claude-code, agy or dsh use kind=task with params.prompt and an authorized projectId, providerId and model. Supports runtime=aiden, optional node (Mesh peer), and params.sshWorkspaceId (paired SSH Codex workspace) via Control Plane. Pass a unique operationId; never retry an uncertain effect with a new ID.',
    {
      runtime,
      node,
      kind: { enum: ['task', 'native'] },
      operationId,
      params,
    },
    ['runtime', 'kind', 'operationId', 'params'],
  ),
  tool(
    'session_update',
    'Change the requested session settings, provider, goal, or explicit creation defaults. For a Claude external session, action=settings accepts params.effort when its ACP session advertises and confirms that value. Existing revision checks and Channel policy still apply; native settings may be experimental. Never treat saved settings as applied without readback.',
    {
      runtime,
      sessionId,
      operationId,
      action: {
        enum: [
          'provider',
          'execution',
          'fast',
          'project',
          'execution-defaults',
          'model-defaults',
          'settings',
          'turn-settings',
          'goal-set',
          'goal-clear',
        ],
      },
      params,
    },
    ['runtime', 'action', 'operationId', 'params'],
  ),
  tool(
    'session_manage',
    'Manage one session on the user request: resume, fork, rename, archive, unarchive, compact, revert history, or delete, when supported. Channel-scoped Codex cannot fork. Remote Mesh node and runtime=aiden support action=resume via Control Plane. Revert does not undo files; delete is permanent. Use a unique operationId and inspect uncertain results before retrying.',
    {
      runtime,
      node,
      sessionId,
      operationId,
      action: { enum: ['resume', 'fork', 'rename', 'archive', 'unarchive', 'compact', 'revert', 'delete'] },
      params,
    },
    ['runtime', 'sessionId', 'action', 'operationId'],
  ),
  tool(
    'session_send',
    'Send only on user request. Codex can start a turn or steer an exact running turn; Channel-scoped Codex accepts text input only. params.input accepts a non-empty string or an array of input items (e.g. [{ type: "text", text: "..." }]). Other runtimes accept mode=start and text input only. Supports optional Mesh node and runtime=aiden via Control Plane. Delegated input is marked as agent-originated. Never retry an uncertain effect with a new operationId.',
    {
      runtime,
      node,
      sessionId,
      operationId,
      mode: { enum: ['start', 'steer'] },
      turnId: sessionId,
      params,
    },
    ['runtime', 'sessionId', 'operationId', 'mode', 'params'],
  ),
  tool(
    'session_interrupt',
    'Request cancellation of one exact active turn and read back its result (supports optional Mesh node and runtime=aiden via Control Plane). It does not undo side effects. Inspect an uncertain result before retrying.',
    {
      runtime,
      node,
      sessionId,
      turnId: sessionId,
      operationId,
    },
    ['runtime', 'sessionId', 'turnId', 'operationId'],
  ),
  tool(
    'session_requests',
    'List pending questions and approvals, or submit the exact response for one reference. Channel-scoped Codex responses require a unique operationId. ACP approvals use result.outcome with outcome=selected and the offered optionId, or outcome=cancelled. Relay a response only when the user explicitly provided that answer or decision; do not invent approvals or claim verified human identity. No additional MCP confirmation is required.',
    {
      runtime,
      sessionId,
      action: { enum: ['list', 'respond'] },
      operationId,
      reference: { type: 'string', minLength: 1, maxLength: 128 },
      result: { type: 'object', description: 'The exact response payload for the pending App Server request.' },
    },
    ['runtime', 'sessionId', 'action'],
  ),
]

const names = new Set(sessionAgentTools.map(item => item.name))
export const sessionAgentOperation = name =>
  names.has(name) ? `unified-session:${name.slice('session_'.length)}` : undefined
