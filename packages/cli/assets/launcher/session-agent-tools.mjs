const runtime = { enum: ['codex', 'claude', 'agy', 'dsh'] }
const sessionId = { type: 'string', minLength: 1, maxLength: 512 }
const operationId = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9._:-]+$' }
const params = {
  type: 'object',
  description:
    'Parameters of the selected native App Server method, including optional parameters. The native server validates values. The target threadId is supplied by sessionId.',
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
    'List Codex sessions using thread/list or thread/loaded/list. params accepts the selected native method parameters, including filters, cursor, sorting and limit. Read-only.',
    {
      runtime,
      view: { enum: ['all', 'loaded'] },
      params,
    },
    ['runtime'],
  ),
  tool(
    'session_read',
    'Read a session, native turn/item pages, goal or CordisX saved settings/defaults. For turn-status, params.turnId optionally selects an exact earlier turn; omit it for the current turn. For native views params accepts the corresponding App Server parameters and pagination. Defaults never target a session.',
    {
      runtime,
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
    'Read or wait for bounded, launch-scoped native progress events for one session. Supply nextCursor from the prior result. History before observation, connection loss and buffer gaps are reported, not reconstructed.',
    {
      runtime,
      sessionId,
      cursor: { type: 'string', maxLength: 128 },
      timeoutMs: { type: 'integer', minimum: 0, maximum: 25000 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
    ['runtime', 'sessionId'],
  ),
  tool(
    'session_create',
    'Create a Codex session only on the user request. kind=task reuses provider-aware registered task creation and its prompt/target parameters; kind=native uses thread/start with native params. Pass a unique operationId; never retry an uncertain effect with a new ID.',
    {
      runtime,
      kind: { enum: ['task', 'native'] },
      operationId,
      params,
    },
    ['runtime', 'kind', 'operationId', 'params'],
  ),
  tool(
    'session_update',
    'Change the requested session settings, provider, goal, or explicit creation defaults. Choose the operation and supply its existing CordisX or native parameters in params. Existing revision checks and Channel policy still apply; native settings may be experimental. Never treat saved settings as applied without readback.',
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
    'Manage one session on the user request: resume, fork, rename, archive, unarchive, compact, revert history, or delete. params accepts the selected native method parameters. Revert does not undo files; delete is permanent. Use a unique operationId and inspect uncertain results before retrying.',
    {
      runtime,
      sessionId,
      operationId,
      action: { enum: ['resume', 'fork', 'rename', 'archive', 'unarchive', 'compact', 'revert', 'delete'] },
      params,
    },
    ['runtime', 'sessionId', 'action', 'operationId'],
  ),
  tool(
    'session_send',
    'Start a turn on an idle loaded session or steer one exact running turn, only on the user request. params accepts all native turn/start or turn/steer parameters, including the input array. Delegated input is marked as agent-originated. Never retry an uncertain effect with a new operationId.',
    {
      runtime,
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
    'Request cancellation of one exact active turn and read back its result. It does not undo side effects. Inspect an uncertain result before retrying.',
    {
      runtime,
      sessionId,
      turnId: sessionId,
      operationId,
    },
    ['runtime', 'sessionId', 'turnId', 'operationId'],
  ),
  tool(
    'session_requests',
    'List pending native questions and approvals for a session, or submit the exact native result for one pending reference. Relay a response only when the user explicitly provided that answer or decision in the calling conversation; do not invent approvals or claim verified human identity. No additional MCP confirmation is required.',
    {
      runtime,
      sessionId,
      action: { enum: ['list', 'respond'] },
      reference: { type: 'string', minLength: 1, maxLength: 128 },
      result: { type: 'object', description: 'The exact response payload for the pending App Server request.' },
    },
    ['runtime', 'sessionId', 'action'],
  ),
]

const names = new Set(sessionAgentTools.map(item => item.name))
export const sessionAgentOperation = name =>
  names.has(name) ? `unified-session:${name.slice('session_'.length)}` : undefined
