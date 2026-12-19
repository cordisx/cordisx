import { resolveNativeVariable } from './native-source-bindings.js'
import {
  literal,
  member,
  nativeStructureMismatch,
  one,
  type SyntaxNode,
  visitSyntax,
} from './native-source-structure.js'

export const isSafeMetadataMerge = (key: string, value: SyntaxNode, referenceName: string): boolean => {
  if (
    (key !== 'responsesapiClientMetadata' && key !== 'responsesapiClientMetadataPatch')
    || value.type !== 'ObjectExpression'
  ) return false
  let preservesPrior = false
  for (const entry of value.properties as SyntaxNode[]) {
    if (entry.type === 'SpreadElement') {
      // Do not allow another spread after `...e.<key>` that could overwrite CordisX metadata.
      if (preservesPrior) return false
      if (
        member(entry.argument, key)
        && entry.argument.object.type === 'Identifier'
        && entry.argument.object.name === referenceName
      ) preservesPrior = true
      continue
    }
    if (entry.type !== 'Property' || entry.computed || entry.kind !== 'init') return false
    const entryKey = entry.key.type === 'Identifier' ? entry.key.name : literal(entry.key)
    if (typeof entryKey !== 'string' || entryKey.startsWith('cordisx.')) return false
  }
  return preservesPrior
}

/**
 * Semantic invariant instead of a fragile property allowlist:
 * accept any shallow-spread replacement `e = { ...e, ... }` as long as `...e` is preserved,
 * `config` and CordisX-owned keys are never overwritten, and any metadata replacement preserves
 * the prior CordisX metadata carrier.
 */
const isSafeReplacementProperty = (property: SyntaxNode, referenceName: string): boolean => {
  if (property.type !== 'Property' || property.computed || property.kind !== 'init') return false
  const key = property.key.type === 'Identifier' ? property.key.name : literal(property.key)
  if (typeof key !== 'string') return false
  if (key === 'config' || key.startsWith('cordisx.') || key.startsWith('__cordisx')) return false
  if (key === 'responsesapiClientMetadata' || key === 'responsesapiClientMetadataPatch') {
    return isSafeMetadataMerge(key, property.value, referenceName)
  }
  return true
}

/** A lazy normalizer is a local synchronous factory, not an arbitrary dispatch call. */
export function resolveNativeLazyWireRequest(root: SyntaxNode, call: SyntaxNode): {
  readonly statement: SyntaxNode
  readonly expression: SyntaxNode
  readonly factory: SyntaxNode
} {
  const capability = 'lazy-wire-normalizer'
  if (call.optional || call.arguments.length !== 0 || call.callee.type !== 'Identifier') {
    throw nativeStructureMismatch(`Native capability ${capability}: expected local zero-argument factory`)
  }
  const binding = resolveNativeVariable(root, call.callee, capability)
  const factory = binding.init
  if (
    binding.end > call.start
    || (factory.type !== 'ArrowFunctionExpression' && factory.type !== 'FunctionExpression')
    || factory.async || factory.params.length !== 0 || factory.body.type !== 'BlockStatement'
  ) throw nativeStructureMismatch(`Native capability ${capability}: expected synchronous block factory`)
  const returns: SyntaxNode[] = []
  visitSyntax(factory.body, (node, parents) => {
    if (
      node.type === 'ReturnStatement'
      && !parents.some(parent =>
        /^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(parent.type)
      )
    ) returns.push(node)
  })
  const statement = one(returns, capability)
  if (!factory.body.body.includes(statement) || !statement.argument) {
    throw nativeStructureMismatch(`Native capability ${capability}: expected one top-level return`)
  }
  return { statement, expression: statement.argument, factory }
}

/** Confirm the local request is initialized from the prepared request, before native edits. */
export function nativeLazyRequestSource(
  factory: SyntaxNode,
  factoryReturn: SyntaxNode,
  reference: SyntaxNode,
): SyntaxNode {
  const binding = resolveNativeVariable(factory, reference, 'lazy-wire-request')
  if (binding.end > factoryReturn.start || !member(binding.init, 'request')) {
    throw nativeStructureMismatch('Native capability lazy-wire-request: expected prepared request binding')
  }
  visitSyntax(factory.body, node => {
    if (node.type !== 'AssignmentExpression' || node.left.type !== 'Identifier' || node.left.name !== reference.name) {
      return
    }
    const replacement = node.right
    if (
      node.operator !== '=' || replacement.type !== 'ObjectExpression'
      || replacement.properties[0]?.type !== 'SpreadElement'
      || replacement.properties[0].argument.type !== 'Identifier'
      || replacement.properties[0].argument.name !== reference.name
      || !replacement.properties.slice(1).every((property: SyntaxNode) =>
        isSafeReplacementProperty(property, reference.name)
      )
    ) throw nativeStructureMismatch('Native capability lazy-wire-request: unsupported request replacement')
  })
  return binding.init
}
