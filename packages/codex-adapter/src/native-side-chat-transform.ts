import { createHash } from 'node:crypto'
import type { NativeResourceTransform, NativeScriptResource } from './contracts.js'
import { fixedNativeTransform } from './fixed-transform.js'
import {
  applySourceEdits,
  literal,
  nativeStructureMismatch,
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
  node?.type === 'BinaryExpression' && node.operator === '==='
  && ((literal(node.left) === 'user' && node.right?.type === 'Identifier')
    || (literal(node.right) === 'user' && node.left?.type === 'Identifier'))

const logicalAndTerms = (node: SyntaxNode): SyntaxNode[] =>
  node.type === 'LogicalExpression' && node.operator === '&&'
    ? [...logicalAndTerms(node.left), ...logicalAndTerms(node.right)]
    : [node]

type SideChatGate =
  | { readonly kind: 'gated'; readonly flag: SyntaxNode }
  | { readonly kind: 'ungated' }

function classifySideChatGate(node: SyntaxNode, testName: string, source: string): SideChatGate | undefined {
  if (node.id.type !== 'Identifier' || node.id.name !== testName) return undefined
  // Codex 26.1215+ fully graduated persistentSideChats in the renderer helper,
  // leaving only the user thread-source check (e.g. `let g = "user" === n;`).
  if (isUserSourceEquality(node.init)) return { kind: 'ungated' }
  if (node.init?.type !== 'LogicalExpression' || node.init.operator !== '&&') return undefined
  const left = node.init.left as SyntaxNode
  const right = node.init.right as SyntaxNode
  if (source.slice(left.start, left.end).includes('persistentSideChats')) {
    return isPersistentSideChatsCall(right) ? undefined : { kind: 'gated', flag: right }
  }
  // Codex 26.1212+ graduated persistentSideChats by removing the trailing feature-flag
  // gate, leaving the two preconditions (user source + paginated parent) plus the capability call.
  if (isPersistentSideChatsCall(right) && logicalAndTerms(left).length === 2) {
    return { kind: 'ungated' }
  }
  return undefined
}

/** Reuse native attached side chats: they retain a rollout and support provider resume without copying history. */
export function nativeSideChatTransforms(
  resources: readonly NativeScriptResource[],
): readonly NativeResourceTransform[] {
  return resources.flatMap(resource => {
    if (
      !resource.source.includes('sideConversationParentNavigationPath') || !resource.source.includes('attachToSource')
    ) return []
    const candidates: SyntaxNode[] = []
    const declarations: SyntaxNode[] = []
    visitSyntax(parseNativeSource(resource.source), node => {
      if (node.type === 'VariableDeclarator') declarations.push(node)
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
    if (candidates.length === 0) return []
    if (candidates.length !== 1) throw nativeStructureMismatch('Native attached side chat creation is ambiguous')
    const test = candidates[0]!
    if (test.type !== 'Identifier') throw nativeStructureMismatch('Native attached side chat gate changed')
    const gates = declarations.flatMap(node => {
      const gate = classifySideChatGate(node, test.name, resource.source)
      return gate ? [gate] : []
    })
    if (gates.length !== 1) throw nativeStructureMismatch('Native attached side chat capability gate is ambiguous')
    const gate = gates[0]!
    if (gate.kind === 'ungated') return []
    // Enable the native user-facing path while retaining its user action,
    // paginated-parent and negotiated app-server version checks.
    const flag = gate.flag
    const sha256 = createHash('sha256').update(resource.source).digest('hex')
    const marker = `__cordisxNativeAttachedSideChat_${sha256.slice(0, 16)}`
    const source = applySourceEdits(resource.source, [{ start: flag.start, end: flag.end, text: 'true' }])
      + `\n;globalThis.${marker}=true;`
    return [fixedNativeTransform({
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
    })]
  })
}
