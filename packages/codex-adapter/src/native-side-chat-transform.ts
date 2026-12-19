import { createHash } from 'node:crypto'
import type { DegradedAdapterCapability, NativeResourceTransform, NativeScriptResource } from './contracts.js'
import { fixedNativeTransform } from './fixed-transform.js'
import { resolveNativeVariable } from './native-source-bindings.js'
import {
  applySourceEdits,
  literal,
  parseNativeSource,
  properties,
  type SyntaxNode,
  visitSyntax,
} from './native-source-structure.js'

const isTrue = (node: SyntaxNode | undefined): boolean =>
  literal(node) === true
  || (node?.type === 'UnaryExpression' && node.operator === '!' && literal(node.argument) === 0)

const isPersistentSideChatsCall = (node: SyntaxNode | undefined): boolean =>
  node?.type === 'CallExpression'
  && node.arguments.some((argument: SyntaxNode) => literal(argument) === 'persistentSideChats')

const isUserSourceEquality = (node: SyntaxNode | undefined): boolean =>
  node?.type === 'BinaryExpression' && (node.operator === '===' || node.operator === '==')
  && ((literal(node.left) === 'user' && node.right?.type === 'Identifier')
    || (literal(node.right) === 'user' && node.left?.type === 'Identifier'))

type SideChatGate =
  | { readonly kind: 'gated'; readonly flag: SyntaxNode }
  | { readonly kind: 'ungated' }

function classifySideChatGate(node: SyntaxNode, testName: string, source: string): SideChatGate | undefined {
  if (node.id.type !== 'Identifier' || node.id.name !== testName || !node.init) return undefined
  const init = node.init as SyntaxNode
  const initText = source.slice(init.start, init.end)
  // Legacy flag-gated form: `...persistentSideChats... && flag`
  if (init.type === 'LogicalExpression' && init.operator === '&&') {
    const left = init.left as SyntaxNode
    const right = init.right as SyntaxNode
    if (source.slice(left.start, left.end).includes('persistentSideChats')) {
      return isPersistentSideChatsCall(right) ? undefined : { kind: 'gated', flag: right }
    }
    // Graduated persistentSideChats form (Codex 26.1212+): capability check at the right
    // with any number of preceding preconditions (no trailing hidden feature flag).
    if (isPersistentSideChatsCall(right)) return { kind: 'ungated' }
  }
  // If `persistentSideChats` is referenced in an unrecognized arrangement (e.g. negated
  // or nested differently), do not guess — let caller degrade cleanly without rewriting.
  if (initText.includes('persistentSideChats')) return undefined
  // Codex 26.1215+ graduated persistentSideChats completely (e.g. `"user" === n`, boolean true,
  // or safe graduated expressions without a hidden feature flag).
  if (
    isUserSourceEquality(init)
    || isTrue(init)
    || init.type === 'Identifier'
    || init.type === 'BinaryExpression'
    || init.type === 'LogicalExpression'
    || init.type === 'UnaryExpression'
    || init.type === 'CallExpression'
    || init.type === 'MemberExpression'
  ) return { kind: 'ungated' }
  return undefined
}

export interface NativeSideChatAnalysis {
  readonly transforms: readonly NativeResourceTransform[]
  readonly degraded: readonly DegradedAdapterCapability[]
}

/**
 * Reuse native attached side chats: they retain a rollout and support provider resume without copying history.
 * Strictly fail-open: unrecognized or ambiguous future shapes degrade cleanly and never break `submission`.
 */
export function analyzeNativeSideChatTransforms(
  resources: readonly NativeScriptResource[],
): NativeSideChatAnalysis {
  const transforms: NativeResourceTransform[] = []
  const degraded: DegradedAdapterCapability[] = []
  for (const resource of resources) {
    if (
      !resource.source.includes('sideConversationParentNavigationPath') || !resource.source.includes('attachToSource')
    ) continue
    try {
      const ast = parseNativeSource(resource.source)
      const candidates: SyntaxNode[] = []
      visitSyntax(ast, node => {
        if (node.type !== 'ObjectExpression') return
        const fields = properties(node)
        if (
          !isTrue(fields.get('sideConversation')) || !fields.has('sourceConversationId')
          || !fields.has('sideConversationParentNavigationPath') || !fields.has('developerInstructions')
        ) return
        const branch = node.properties.filter((property: SyntaxNode) => {
          if (property.type !== 'SpreadElement' || property.argument.type !== 'ConditionalExpression') return false
          const yes = properties(property.argument.consequent)
          const no = properties(property.argument.alternate)
          return isTrue(yes.get('attachToSource')) && isTrue(no.get('ephemeral'))
        })
        if (branch.length === 1) candidates.push(branch[0]!.argument.test)
      })
      if (candidates.length === 0) continue
      if (candidates.length !== 1) {
        degraded.push({
          capability: 'side-chat',
          module: 'submission',
          url: resource.url,
          reason: `Native attached side chat creation is ambiguous (${candidates.length} candidates); degraded`,
        })
        continue
      }
      const test = candidates[0]!
      if (isTrue(test)) continue
      if (test.type !== 'Identifier') {
        // Inline ungated expression (e.g. `..."user"===n ? {attachToSource:!0} : {ephemeral:!0}`)
        const testText = resource.source.slice(test.start, test.end)
        if (!testText.includes('persistentSideChats')) continue
        degraded.push({
          capability: 'side-chat',
          module: 'submission',
          url: resource.url,
          reason: 'Native attached side chat gate shape changed; degraded',
        })
        continue
      }
      let binding: SyntaxNode
      try {
        binding = resolveNativeVariable(ast, test, 'side-chat')
      } catch {
        degraded.push({
          capability: 'side-chat',
          module: 'submission',
          url: resource.url,
          reason: 'Native attached side chat capability gate binding unavailable; degraded',
        })
        continue
      }
      const gate = classifySideChatGate(binding, test.name, resource.source)
      if (!gate) {
        degraded.push({
          capability: 'side-chat',
          module: 'submission',
          url: resource.url,
          reason: 'Native attached side chat capability gate unrecognized; degraded',
        })
        continue
      }
      if (gate.kind === 'ungated') continue
      // Enable the native user-facing path while retaining its user action,
      // paginated-parent and negotiated app-server version checks.
      const flag = gate.flag
      const sha256 = createHash('sha256').update(resource.source).digest('hex')
      const marker = `__cordisxNativeAttachedSideChat_${sha256.slice(0, 16)}`
      const source = applySourceEdits(resource.source, [{ start: flag.start, end: flag.end, text: 'true' }])
        + `\n;globalThis.${marker}=true;`
      transforms.push(fixedNativeTransform({
        url: resource.url,
        sha256,
        requiredForDocumentReady: false,
        transform(observed) {
          if (createHash('sha256').update(observed).digest('hex') !== sha256) {
            throw new Error('Native side chat source changed')
          }
          return {
            source,
            anchorMatches: 1,
            acknowledgementExpression: `globalThis.${marker}===true`,
            fenceExpression: `(delete globalThis.${marker},true)`,
          }
        },
      }))
    } catch (error) {
      degraded.push({
        capability: 'side-chat',
        module: 'submission',
        url: resource.url,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { transforms, degraded }
}

/** Reuse native attached side chats: they retain a rollout and support provider resume without copying history. */
export function nativeSideChatTransforms(
  resources: readonly NativeScriptResource[],
): readonly NativeResourceTransform[] {
  return analyzeNativeSideChatTransforms(resources).transforms
}
