import { literal, member, one, properties, type SyntaxNode } from './native-source-structure.js'

interface NativeDispatchPlan {
  readonly functions: readonly SyntaxNode[]
  readonly factoriesByFunction: ReadonlyMap<SyntaxNode, SyntaxNode>
  nodes(root: SyntaxNode, predicate: (node: SyntaxNode, parents: readonly SyntaxNode[]) => boolean): SyntaxNode[]
}

const isFunction = (node: SyntaxNode | undefined | null): boolean =>
  /^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(node?.type ?? '')
const has = (node: SyntaxNode | undefined, keys: readonly string[]): boolean =>
  keys.every(key => properties(node).has(key))

/** Recognize a native helper only when both of its send branches retain the same request. */
export function indirectTurnDispatch(
  plan: NativeDispatchPlan,
  fn: SyntaxNode,
  manager: string,
): SyntaxNode | undefined {
  const factory = plan.factoriesByFunction.get(fn)
  if (!factory) return undefined
  const candidates: SyntaxNode[] = []
  for (const helper of plan.functions) {
    if (
      helper.type !== 'FunctionDeclaration' || !helper.id?.name
      || plan.factoriesByFunction.get(helper) !== factory || helper.params.length < 3
      || !helper.params.slice(0, 3).every((parameter: SyntaxNode) => parameter.type === 'Identifier')
    ) continue
    const [helperManager, helperRequest, helperOptions] = helper.params.slice(0, 3).map((parameter: SyntaxNode) =>
      parameter.name
    )
    const returns = plan.nodes(
      helper.body,
      (node, parents) =>
        node.type === 'ReturnStatement' && !parents.some(parent => parent !== helper.body && isFunction(parent)),
    )
    if (returns.length !== 1 || returns[0]!.argument?.type !== 'ConditionalExpression') continue
    const conditional = returns[0]!.argument
    const direct = conditional.alternate
    const indirect = conditional.consequent
    if (
      direct?.type !== 'CallExpression' || !member(direct.callee, 'sendRequest')
      || direct.callee.object?.name !== helperManager || literal(direct.arguments[0]) !== 'turn/start'
      || direct.arguments[1]?.name !== helperRequest || direct.arguments[2]?.name !== helperOptions
      || indirect?.type !== 'SequenceExpression' || indirect.expressions.length < 5
      || conditional.test?.type !== 'CallExpression' || conditional.test.arguments.length < 1
      || !member(conditional.test.arguments[0], 'toolOutput')
      || conditional.test.arguments[0].object?.name !== helperRequest
    ) continue
    const assignments = indirect.expressions.slice(0, 4)
    if (
      !assignments.every((item: SyntaxNode) =>
        item.type === 'AssignmentExpression' && item.operator === '=' && item.left.type === 'Identifier'
      )
    ) continue
    if (
      assignments[0].right?.type !== 'Identifier' || assignments[0].right.name !== helperManager
      || literal(assignments[1].right) !== 'turn/start'
      || assignments[2].right?.type !== 'Identifier' || assignments[2].right.name !== helperRequest
      || assignments[3].right?.type !== 'Identifier' || assignments[3].right.name !== helperOptions
    ) continue
    const sends = plan.nodes(indirect.expressions.at(-1), node =>
      node.type === 'CallExpression'
      && member(node.callee, 'sendRequest') && node.callee.object?.name === assignments[0].left.name
      && node.arguments[0]?.name === assignments[1].left.name
      && node.arguments[1]?.name === assignments[2].left.name)
    if (
      sends.length !== 1 || sends[0]!.arguments[2]?.type !== 'ObjectExpression'
      || sends[0]!.arguments[2].properties.length < 2
      || !sends[0]!.arguments[2].properties.some((prop: SyntaxNode) =>
        prop.type === 'SpreadElement' && prop.argument?.name === assignments[3].left.name
      )
      || !has(sends[0]!.arguments[2], ['onOutcomeUnknown'])
      || plan.nodes(helper.body, node => node.type === 'CallExpression' && member(node.callee, 'sendRequest'))
          .length !== 2
    ) continue
    const protectedNames = new Set([helperRequest, ...assignments.map((item: SyntaxNode) => item.left.name)])
    const writes = plan.nodes(helper.body, node => {
      const target = node.type === 'AssignmentExpression' || node.type === 'UpdateExpression'
        ? node.left ?? node.argument
        : node.type === 'UnaryExpression' && node.operator === 'delete'
        ? node.argument
        : undefined
      if (assignments.includes(node)) return false
      return target?.type === 'Identifier' && protectedNames.has(target.name)
        || target?.type === 'MemberExpression' && target.object?.type === 'Identifier'
          && protectedNames.has(target.object.name)
    })
    if (writes.length > 0) continue
    const bindings = plan.nodes(
      factory.body,
      node =>
        node.type === 'FunctionDeclaration' && node.id?.name === helper.id.name
        || node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === helper.id.name,
    )
    if (bindings.length !== 1) continue
    if (plan.nodes(fn, node => node.type === 'VariableDeclarator' && node.id?.name === helper.id.name).length > 0) {
      continue
    }
    candidates.push(
      ...plan.nodes(
        fn.body,
        node =>
          node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === helper.id.name
          && node.arguments[0]?.type === 'Identifier' && node.arguments[0].name === manager
          && node.arguments[1]?.type === 'CallExpression' && node.arguments[1].arguments.length === 0,
      ),
    )
  }
  return candidates.length === 0 ? undefined : one(candidates, 'turn-dispatch-helper')
}
