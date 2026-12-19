import { fixedNativeTransform } from './fixed-transform.js'
import type {
  AdapterBundle,
  DegradedAdapterCapability,
  NativeResourceTransform,
  NativeScriptResource,
} from './contracts.js'
import { analyzeNativeSubmissionTransforms } from './native-submission-structure.js'
import { legacyNativeSubmissionResources } from './native-submission-legacy-resources.js'
import { nativeAgentTaskTransforms } from './native-agent-task-transform.js'
import { discoverNativeAccountCapabilityFromSyntax } from './native-account-structure.js'
import { parseNativeSource, type SyntaxNode } from './native-source-structure.js'
import { analyzeNativeSideChatTransforms } from './native-side-chat-transform.js'
import { nativeBrowserSessionTransforms } from './native-browser-session-transform.js'
export type {
  AdapterBundle,
  AdapterContext,
  AdapterModule,
  AdapterModuleResult,
  DegradedAdapterCapability,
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
        const degraded: DegradedAdapterCapability[] = []
        const appendSideChat = (
          base: readonly NativeResourceTransform[],
        ): readonly NativeResourceTransform[] => {
          try {
            const sideChat = analyzeNativeSideChatTransforms(resources)
            degraded.push(...sideChat.degraded)
            const urls = new Set(base.map(transform => transform.url))
            const admitted = sideChat.transforms.filter(transform => {
              if (!urls.has(transform.url)) return true
              degraded.push({
                capability: 'side-chat',
                module: 'submission',
                url: transform.url,
                reason: `Skipped duplicate side-chat transform for ${transform.url}`,
              })
              return false
            })
            return [...base, ...admitted]
          } catch (error) {
            degraded.push({
              capability: 'side-chat',
              module: 'submission',
              reason: error instanceof Error ? error.message : String(error),
            })
            return base
          }
        }
        const legacy = legacyNativeSubmissionResources(resources)
        if (legacy) {
          const transforms = appendSideChat(legacy)
          return { transforms, ...(degraded.length > 0 ? { degraded } : {}) }
        }
        const result = analyzeNativeSubmissionTransforms(resources)
        degraded.push(...result.degraded)
        syntaxes.set(resources, result.syntaxByResource)
        const transforms = appendSideChat(result.transforms.map(fixedNativeTransform))
        return { transforms, ...(degraded.length > 0 ? { degraded } : {}) }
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
        try {
          return { transforms: [...transforms, ...nativeBrowserSessionTransforms(resources)] }
        } catch (error) {
          return {
            transforms,
            degraded: [{
              capability: 'browser-session',
              module: 'browser-session',
              reason: error instanceof Error ? error.message : String(error),
            }],
          }
        }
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
