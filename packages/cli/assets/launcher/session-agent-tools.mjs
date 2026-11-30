const runtime = { enum: ['codex', 'claude-code', 'claude', 'agy', 'dsh'] }
const sessionId = { type: 'string', minLength: 1, maxLength: 512 }
const operationId = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9._:-]+$' }
const params = {
  type: 'object',
  description:
    'For Codex, parameters of the selected App Server method; threadId is supplied by sessionId. Other runtimes accept only the documented parameters for their supported actions.',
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
    'List sessions. Codex supports native list filters and loaded view; other runtimes list only sessions owned by this caller with cursor and limit.',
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
    'Create a session only on user request. Codex supports task and native creation. For claude-code, agy and dsh use kind=task with params.prompt and optional projectId, providerId and model; Claude also accepts effort when the session advertises it. Inherited settings must be compatible and the source permissions must allow the runtime. Pass a unique operationId; never retry an uncertain effect with a new ID.',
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
    'Send only on user request. Codex can start a turn or steer an exact running turn. Other runtimes currently accept mode=start and text input only. Delegated input is marked as agent-originated. Never retry an uncertain effect with a new operationId.',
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
    'List pending questions and approvals, or submit the exact response for one reference. ACP approvals use result.outcome with outcome=selected and the offered optionId, or outcome=cancelled. Relay a response only when the user explicitly provided that answer or decision; do not invent approvals or claim verified human identity. No additional MCP confirmation is required.',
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
