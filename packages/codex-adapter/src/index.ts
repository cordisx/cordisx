import { fixedNativeTransform } from './fixed-transform.js'
import type { AdapterBundle, NativeScriptResource } from './contracts.js'
import { analyzeNativeSubmissionTransforms } from './native-submission-structure.js'
import { legacyNativeSubmissionResources } from './native-submission-legacy-resources.js'
import { nativeAgentTaskTransforms } from './native-agent-task-transform.js'
import { discoverNativeAccountCapabilityFromSyntax } from './native-account-structure.js'
import { parseNativeSource, type SyntaxNode } from './native-source-structure.js'
import { nativeSideChatTransforms } from './native-side-chat-transform.js'
import { nativeBrowserSessionTransforms } from './native-browser-session-transform.js'
export type {
  AdapterBundle,
  AdapterContext,
  AdapterModule,
  AdapterModuleResult,
  NativeAccountCapabilityDescriptor,
  NativeResourceTransform,
  NativeResourceTransformResult,
  NativeScriptResource,
} from './contracts.js'

const syntaxes = new WeakMap<readonly NativeScriptResource[], ReadonlyMap<NativeScriptResource, SyntaxNode>>()

// Kept in lockstep by the independent artifact check, unrelated to Host/Creator versions.
export const bundle: AdapterBundle = {
  apiVersion: 1,
  relayContract: 1,
  version: '0.1.0-beta.4',
  resourceHints: [
    ['submitTarget', 'options', 'openingPromptForHistory'],
    ['context', 'configOverrides', 'requiresThreadReferences'],
    ['configOverrides', 'threadStartKind', 'requiresThreadReferences'],
    ['context', 'targetConversationId', 'clientUserMessageId'],
    ['inheritThreadSettings', 'usePermissionSelection'],
    ['projectAssignment', 'conversationResponse', 'localTurnMetadata'],
    ['sendRequest', 'turn/start', 'getAppServerVersion'],
    ['onSelectModel', 'onSelectModelOption', 'reasoningEffort'],
    ['accessInputs', 'readAccountInfo'],
    ['accountInfo', 'readAccountInfo'],
    ['appServices', 'setAppServices'],
    ['create_thread', 'argumentsValue', 'sourceThreadId', 'parentTurnId'],
    ['startWithoutFirstTurn', 'onBeforeWorktreeCreate'],
    ['browser-use-session-route-capture', 'addStreamRoleStateCallback'],
    ['sideConversationParentNavigationPath', 'attachToSource'],
    ['sendQueuedMessageNow', 'responsesapiClientMetadata', 'editPosition'],
    ['onSendNowMessage', 'messageId', 'isSendNowDisabled'],
    ['send_user_message_async_question', 'isSubmissionCurrent', 'restoreMessage'],
    ['resume_interrupted_task', 'collaborationMode', 'turnTrigger'],
    ['startEmptyTurn', 'continuationInput', 'writingBlockContextPrepared'],
    ['startEmptyTurn', 'getFollowUpContext', 'writingBlockContextPrepared'],
    ['editLastUserTurn', 'getFollowUpContext', 'writingBlockContextPrepared'],
  ],
  modules: [
    {
      id: 'submission',
      requires: [],
      composes: [],
      analyze({ resources }) {
        const legacy = legacyNativeSubmissionResources(resources)
        if (legacy) return { transforms: [...legacy, ...nativeSideChatTransforms(resources)] }
        const result = analyzeNativeSubmissionTransforms(resources)
        syntaxes.set(resources, result.syntaxByResource)
        return { transforms: [...result.transforms.map(fixedNativeTransform), ...nativeSideChatTransforms(resources)] }
      },
    },
    {
      id: 'tasks',
      requires: [{ id: 'submission', samePackage: true }],
      composes: ['submission'],
      analyze({ appVersion, buildNumber, resources, transforms }) {
        const result = nativeAgentTaskTransforms(
          appVersion,
          buildNumber,
          resources,
          transforms,
          syntaxes.get(resources),
        )
        if (!result.available) {
          throw new Error(`Native task creation structure unavailable: ${result.reason ?? 'unknown'}`)
        }
        return { transforms: result.transforms }
      },
    },
    {
      id: 'account',
      requires: [],
      composes: [],
      analyze({ resources }) {
        const candidates = resources.flatMap(resource => {
          try {
            return [
              discoverNativeAccountCapabilityFromSyntax(
                resource,
                syntaxes.get(resources)?.get(resource) ?? parseNativeSource(resource.source),
                resources,
              ),
            ]
          } catch {
            return []
          }
        })
        if (candidates.length !== 1) {
          throw new Error(`Native account service: expected one structure, found ${candidates.length}`)
        }
        return { accountCapability: candidates[0]! }
      },
    },
    {
      id: 'browser-session',
      requires: [],
      composes: [],
      analyze({ resources, transforms }) {
        return { transforms: [...transforms, ...nativeBrowserSessionTransforms(resources)] }
      },
    },
  ],
}

export * from './native-submission-structure.js'

export * from './native-submission-legacy-resources.js'

export * from './native-account-structure.js'

export * from './native-agent-task-transform.js'

export * from './native-agent-task-source.js'

export * from './native-source-structure.js'
export * from './native-browser-session-transform.js'

export * from './native-source-bindings.js'

export * from './native-lazy-wire-request.js'

export * from './native-operation-request-transform.js'

export * from './native-submit-orchestrator-transform.js'

export * from './native-side-chat-transform.js'
export * from './native-chunk-structure.js'
