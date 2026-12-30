const sessionId = { type: 'string', minLength: 1, maxLength: 128 }
const settings = {
  type: 'object',
  additionalProperties: false,
  properties: {
    execution: { enum: ['inherit', 'read-only', 'workspace-write', 'full-access'] },
    approval: { enum: ['inherit', 'untrusted', 'on-request', 'never'] },
    workMode: { enum: ['inherit', 'default', 'plan'] },
    effort: { type: 'string', minLength: 1, maxLength: 32 },
    networkAccess: { type: 'boolean' },
  },
}
const expectedRevision = { type: 'integer', minimum: 0 }
function tool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required } }
}
export const codexAgentTools = [
  tool('codex_model_defaults', 'Read profile provider/model/Fast creation defaults; existing chats are unchanged.', {}),
  tool(
    'codex_model_defaults_set',
    'Replace profile model creation defaults on the user request. Read the revision first. Channel tasks cannot change global defaults.',
    {
      settings: {
        type: 'object',
        additionalProperties: false,
        properties: { providerId: sessionId, model: { type: 'string', maxLength: 512 }, fast: { type: 'boolean' } },
      },
      expectedRevision,
    },
    ['settings', 'expectedRevision'],
  ),
  tool(
    'codex_chat_fast',
    'Read saved and actual native Fast selection for a chat; omitted sessionId targets the caller.',
    { sessionId },
  ),
  tool(
    'codex_chat_fast_set',
    'Set Fast for the current or explicit idle chat. Read its revision first. Fast requires native catalog support; false clears the tier. pending is not confirmed applied. Channel callers retain the incoming user and exact Fast-value permissions; approval-required needs an eligible human and cannot be self-approved.',
    { sessionId, fast: { type: 'boolean' }, expectedRevision },
    ['fast', 'expectedRevision'],
  ),
  tool(
    'codex_chat_project',
    'Read saved project execution binding, actual cwd and sandbox for the current or explicit chat.',
    { sessionId },
  ),
  tool(
    'codex_chat_project_set',
    'Switch an idle local chat to an existing native project on the user request. List native projects first. Aligns sidebar membership, cwd and repository writable roots; an old full-access chat becomes workspace-write. Optional cwd must be inside the project. Does not interrupt or send. Read the revision first; pending requires native confirmation. Channel callers use the same exact field and project-value approval workflow; keep any requestId and wait for an eligible human.',
    {
      sessionId,
      projectId: { type: 'string', minLength: 1, maxLength: 512 },
      cwd: { type: 'string', maxLength: 4096 },
      expectedRevision,
    },
    ['projectId', 'expectedRevision'],
  ),
  tool(
    'codex_capabilities',
    'Read available CordisX operations. For a cross-chat send, pass its exact sessionId. capabilities.messageSend.target describes start-mode routing observed for this launch. Use preferredTool only for the requested destination. The Host verifies same-owner source, target and current provider binding at dispatch. Retain the chosen tool and operationId. Read back an uncertain send without switching tools or sending again.',
    { sessionId: { ...sessionId, maxLength: 512 } },
  ),
  tool(
    'codex_chat_settings',
    'Read saved and observed execution settings for a Codex chat. Omit sessionId for the calling chat; no caller means a target is required. Missing session never means global settings.',
    { sessionId },
  ),
  tool(
    'codex_chat_settings_set',
    'Save the user-requested execution, approval, reasoning effort, work mode or network settings for a Codex chat. Read codex_chat_settings first and pass its revision (0 for no record). Omit sessionId for the calling chat. Changes apply on the next turn; saved is not confirmed applied. null clears the override. Channel caller permissions remain enforced; do not approve for a user.',
    { sessionId, settings: { anyOf: [settings, { type: 'null' }] }, expectedRevision },
    ['settings', 'expectedRevision'],
  ),
  tool(
    'codex_chat_defaults',
    'Read creation defaults of the selected CordisX profile, independently of Channel. Does not modify existing chats.',
    {},
  ),
  tool(
    'codex_chat_defaults_set',
    'Set profile creation defaults only when the user explicitly requests it. Read codex_chat_defaults first and pass its revision. Replaces the defaults; existing chats are unchanged. Channel-originated tasks cannot change global defaults.',
    { settings, expectedRevision },
    ['settings', 'expectedRevision'],
  ),
  tool(
    'model_services_read',
    'Read shared CordisX model-service declarations and their revision. Reports credential presence and header names, never secret values. Used by Codex and Claude.',
    {},
  ),
  tool(
    'model_services_save',
    'Replace shared CordisX model-service declarations only on the user request. Read model_services_read and preserve unrelated services; pass its exact revision. Credentials are write-only. Changes apply after app restart. Channel-originated tasks cannot edit these shared settings.',
    {
      expectedRevision: { type: 'string', minLength: 1, maxLength: 128 },
      services: {
        type: 'array',
        maxItems: 64,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 96 },
            displayName: { type: 'string', minLength: 1, maxLength: 200 },
            baseUrl: { type: 'string', minLength: 1, maxLength: 2048 },
            protocols: {
              type: 'array',
              items: { enum: ['openai-responses', 'anthropic-messages', 'openai-completions', 'google-generative-ai'] },
            },
            runtimeProtocols: {
              type: 'object',
              additionalProperties: false,
              properties: {
                agy: { enum: ['openai-completions', 'google-generative-ai'] },
                dsh: { enum: ['openai-responses', 'anthropic-messages', 'openai-completions', 'google-generative-ai'] },
              },
            },
            codexModels: { type: 'array', items: { type: 'string' } },
            claudeModels: { type: 'array', items: { type: 'string' } },
            sharedModels: { type: 'array', items: { type: 'string' } },
            agyModels: { type: 'array', items: { type: 'string' } },
            dshModels: { type: 'array', items: { type: 'string' } },
            enabled: { type: 'boolean' },
            apiKey: { type: 'string', minLength: 1, maxLength: 16384 },
            runtimeOptions: { anyOf: [{ type: 'object' }, { type: 'null' }] },
            httpHeadersPatch: {
              type: 'object',
              additionalProperties: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
          },
          required: ['id', 'displayName', 'baseUrl', 'protocols', 'codexModels', 'claudeModels', 'enabled'],
        },
      },
    },
    ['expectedRevision', 'services'],
  ),
]
const operations = {
  codex_model_defaults: 'configuration:model-defaults',
  codex_model_defaults_set: 'configuration:model-defaults-set',
  codex_chat_fast: 'configuration:fast',
  codex_chat_fast_set: 'configuration:fast-set',
  codex_chat_project: 'configuration:project',
  codex_chat_project_set: 'configuration:project-set',
  codex_capabilities: 'capabilities',
  codex_chat_settings: 'execution:execution-settings',
  codex_chat_settings_set: 'execution:execution-settings-set',
  codex_chat_defaults: 'execution:execution-defaults',
  codex_chat_defaults_set: 'execution:execution-defaults-set',
  model_services_read: 'model-services:read',
  model_services_save: 'model-services:save',
}
export const codexAgentOperation = name => Object.hasOwn(operations, name) ? operations[name] : undefined
export const codexAgentInstructions =
  'Use the unified session tools for supported Codex, Aiden, and eligible external runtime sessions (including optional Mesh `node` targeting and `params.sshWorkspaceId` on `session_create` via Control Plane). Channel agents can create and manage their own project-bound Codex tasks with session_create, runtime=codex and kind=task; Channel callers cannot target remote Mesh nodes or paired SSH workspaces. A separate session does not create an isolated worktree; choose an already isolated authorized project when required. Channel-owned targets have a smaller action set and reject unsupported operations. Other Codex callers can use the corresponding native protocol fields. Existing supplemental and native tools remain available. Relay a session request response only when the user explicitly provided that answer or decision in the calling conversation; no additional MCP confirmation is required. Never invent approvals or claim verified human identity. Use session_read with view turn-status before an exact-turn action; delegated input is marked as agent-originated. Never retry an uncertain control effect automatically. Prefer codex_chat_settings over channel_task_settings for an ordinary Codex chat. Missing sessionId means the calling chat, never global defaults. Read revisions before writes. Check codex_capabilities before choosing an operation. For a requested cross-chat start, query the exact target. Intersect the reported service-attached tools with your available tools before selecting one. On an ordinary target prefer session_send, or send_message for plain text if it alone is exposed. Same-owner Codex sends retain their source and target checks; Channel sources retain their separate authorization. Supply one operationId, keep the chosen route and inspect the target history after an unknown outcome. Project switching aligns cwd and writable roots as well as membership; it requires an idle local Desktop chat. Fast requires catalog support. Channel source permissions also apply to generic tools; Channel Fast/project mutations are unavailable until supported by its command policy. Saved or pending settings need native observation before being described as applied. For the independent CordisX management page or service, read the bundled cordisx Skill and installed CLI help; reuse the active profile owner and never disclose a one-time management URL or token.'
