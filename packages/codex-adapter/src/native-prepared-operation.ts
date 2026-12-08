import { resolveNativeVariable } from './native-source-bindings.js'
import { member, one, properties, type SyntaxNode, visitSyntax } from './native-source-structure.js'

const has = (node: SyntaxNode | undefined, keys: readonly string[]): boolean =>
  keys.every(key => properties(node).has(key))
const identifier = (node: SyntaxNode | undefined, name: string): boolean =>
  node?.type === 'Identifier' && node.name === name

function nodes(root: SyntaxNode, predicate: (node: SyntaxNode) => boolean): SyntaxNode[] {
  const result: SyntaxNode[] = []
  visitSyntax(root, node => {
    if (predicate(node)) result.push(node)
  })
  return result
}

/** Verify that a lazy wire factory starts with this operation's prepared request. */
export function assertPreparedOperationOrigin(fn: SyntaxNode, origin: SyntaxNode, operation: string): void {
  const fail = (): never => {
    throw new Error('Native capability lazy-wire-request: unproved operation origin')
  }
  if (!member(origin, 'request')) return fail()
  if (identifier(origin.object, operation)) return
  if (origin.object?.type !== 'Identifier') return fail()
  const binding = resolveNativeVariable(fn, origin.object, 'lazy-wire-operation')
  const init = binding.init
  if (init?.type === 'ObjectExpression') {
    const request = properties(init).get('request')
    if (member(request, 'request') && identifier(request?.object, operation)) return
    return fail()
  }
  if (
    init?.type !== 'AwaitExpression' || init.argument?.type !== 'CallExpression'
    || !member(init.argument.callee, 'prepare') || init.argument.callee.object?.type !== 'Identifier'
  ) return fail()
  const owner = resolveNativeVariable(fn, init.argument.callee.object, 'lazy-wire-owner').init
  const object = owner?.type === 'SequenceExpression' ? owner.expressions.at(-1) : owner
  const prepare = properties(object).get('prepare')
  if (prepare?.type !== 'ArrowFunctionExpression' || prepare.body?.type !== 'BlockStatement') return fail()
  const normalized = one(
    nodes(prepare.body, node =>
      node.type === 'VariableDeclarator' && node.id?.type === 'Identifier'
      && node.init?.type === 'AwaitExpression' && node.init.argument?.type === 'CallExpression'
      && node.init.argument.callee?.type === 'FunctionExpression'
      && node.init.argument.arguments.some((argument: SyntaxNode) => identifier(argument, operation))
      && nodes(node.init.argument.callee.body, child =>
          child.type === 'VariableDeclarator'
          && has(child.id, ['inheritThreadSettings', 'usePermissionSelection', 'useAppServerPermissionDefault']))
          .length === 1),
    'lazy-wire-normalized-operation',
  )
  const normalizedName = normalized.id.name
  const forward = one(
    nodes(prepare.body, node =>
      node.type === 'VariableDeclarator' && node.id?.type === 'Identifier'
      && node.init?.type === 'ArrowFunctionExpression' && node.init.params.length === 0
      && node.init.body?.type === 'CallExpression' && member(node.init.body.callee, 'prepareTurnStart')
      && member(node.init.body.arguments[0], 'request')
      && identifier(node.init.body.arguments[0].object, normalizedName)),
    'lazy-wire-prepare-turn',
  )
  const returns = (prepare.body.body as SyntaxNode[]).filter(node =>
    node.type === 'ReturnStatement'
    && node.argument?.type === 'ObjectExpression' && properties(node.argument).has('request')
  )
  const result = properties(one(returns, 'lazy-wire-prepared-result').argument).get('request')
  if (result?.type !== 'Identifier') return fail()
  const selected = resolveNativeVariable(prepare, result, 'lazy-wire-prepared-result').init
  if (selected?.type !== 'ConditionalExpression') return fail()
  const direct = selected.consequent
  const wrapped = selected.alternate
  if (
    direct?.type !== 'AwaitExpression' || direct.argument?.type !== 'CallExpression'
    || !identifier(direct.argument.callee, forward.id.name) || direct.argument.arguments.length !== 0
    || wrapped?.type !== 'AwaitExpression' || wrapped.argument?.type !== 'CallExpression'
    || wrapped.argument.callee?.type !== 'FunctionExpression'
    || wrapped.argument.arguments.length !== 1 || wrapped.argument.arguments[0]?.type !== 'ObjectExpression'
    || !identifier(properties(wrapped.argument.arguments[0]).get('prepareTurnStart'), forward.id.name)
  ) return fail()
  const wrapper = wrapped.argument.callee
  const callback = properties(wrapper.params[0]).get('prepareTurnStart')
  if (callback?.type !== 'Identifier') return fail()
  const callbackCalls = nodes(wrapper.body, node =>
    node.type === 'CallExpression'
    && identifier(node.callee, callback.name) && node.arguments.length === 0)
  const wrapperReturns = nodes(wrapper.body, node => node.type === 'ReturnStatement')
  if (callbackCalls.length !== 1 || wrapperReturns.length !== 1 || wrapperReturns[0]!.argument?.type !== 'Identifier') {
    return fail()
  }
  const returned = resolveNativeVariable(wrapper, wrapperReturns[0]!.argument, 'lazy-wire-wrapper-result').init
  if (returned?.type !== 'AwaitExpression' || returned.argument !== callbackCalls[0]) return fail()
  const resultName = wrapperReturns[0]!.argument.name
  const writes = nodes(wrapper.body, node => {
    const target = node.type === 'AssignmentExpression' || node.type === 'UpdateExpression'
      ? node.left ?? node.argument
      : node.type === 'UnaryExpression' && node.operator === 'delete'
      ? node.argument
      : undefined
    return identifier(target, resultName)
      || target?.type === 'MemberExpression' && identifier(target.object, resultName)
  })
  const safeMetadataWrite = (node: SyntaxNode): boolean => {
    if (
      node.type !== 'AssignmentExpression' || node.operator !== '='
      || !member(node.left, 'responsesapiClientMetadata') || !identifier(node.left.object, resultName)
      || node.right?.type !== 'ObjectExpression' || node.right.properties.length !== 4
    ) return false
    const [original, ...updates] = node.right.properties
    return original?.type === 'SpreadElement' && member(original.argument, 'responsesapiClientMetadata')
      && identifier(original.argument.object, resultName)
      && updates.every((property: SyntaxNode) =>
        property.type === 'Property' && !property.computed
        && ['daybreak_propagation_release', 'daybreak_propagation_source', 'daybreak_propagation_expected'].includes(
          property.key?.name,
        )
      )
      && new Set(updates.map((property: SyntaxNode) => property.key.name)).size === 3
  }
  if (writes.length > 1 || writes.some(node => !safeMetadataWrite(node))) return fail()
}
