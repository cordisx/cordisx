import type { NativeAccountCapabilityDescriptor, NativeScriptResource } from './contracts.js'
import {
  literal,
  member,
  parseNativeSource,
  properties,
  type SyntaxNode,
  visitSyntax,
} from './native-source-structure.js'

function runtimeRequireLocal(ast: SyntaxNode): string | undefined {
  const exported: string[] = []
  for (const statement of ast.body) {
    if (statement.type !== 'ExportNamedDeclaration' || statement.source) continue
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.exported?.name === '__webpack_require__' && specifier.local?.type === 'Identifier') {
        exported.push(specifier.local.name)
      }
    }
  }
  if (exported.length !== 1) return undefined
  let name = exported[0]!
  const aliases = ast.body.flatMap((statement: SyntaxNode) =>
    statement.type === 'VariableDeclaration'
      ? statement.declarations.filter((declaration: SyntaxNode) =>
        declaration.id?.type === 'Identifier' && declaration.id.name === name
        && declaration.init?.type === 'Identifier'
      )
      : []
  )
  if (aliases.length === 1) name = aliases[0]!.init.name
  return name
}

function runtimeModules(ast: SyntaxNode): SyntaxNode | undefined {
  const requireName = runtimeRequireLocal(ast)
  if (!requireName) return undefined
  const assigned = new Set<string>()
  for (const statement of ast.body) {
    if (statement.type !== 'ExpressionStatement') continue
    const expressions = statement.expression.type === 'SequenceExpression'
      ? statement.expression.expressions
      : [statement.expression]
    for (const expression of expressions as SyntaxNode[]) {
      if (
        expression.type === 'AssignmentExpression' && expression.operator === '='
        && member(expression.left, 'm') && expression.left.object.type === 'Identifier'
        && expression.left.object.name === requireName
        && expression.right?.type === 'Identifier'
      ) assigned.add(expression.right.name)
    }
  }
  if (assigned.size !== 1) return undefined
  const modulesName = [...assigned][0]!
  const objects = ast.body.flatMap((statement: SyntaxNode) =>
    statement.type === 'VariableDeclaration'
      ? statement.declarations.filter((declaration: SyntaxNode) =>
        declaration.id?.type === 'Identifier' && declaration.id.name === modulesName
        && declaration.init?.type === 'ObjectExpression'
      )
      : []
  )
  return objects.length === 1 ? objects[0]!.init : undefined
}

function factories(ast: SyntaxNode): Map<string, SyntaxNode> {
  const result = new Map<string, SyntaxNode>()
  const collect = (object: SyntaxNode): void => {
    for (const [id, factory] of properties(object)) {
      if (factory.type === 'FunctionExpression' && factory.params.length >= 3) result.set(id, factory)
    }
  }
  for (const statement of ast.body) {
    if (statement.type !== 'ExportNamedDeclaration' || statement.declaration?.type !== 'VariableDeclaration') continue
    for (const declaration of statement.declaration.declarations) {
      if (declaration.id?.name !== '__webpack_modules__' || declaration.init?.type !== 'ObjectExpression') continue
      collect(declaration.init)
    }
  }
  const inline = runtimeModules(ast)
  if (inline) collect(inline)
  return result
}

function queryModules(resource: NativeScriptResource, ast: SyntaxNode): Set<string> {
  const found = new Set<string>()
  for (const factory of factories(ast).values()) {
    const source = resource.source.slice(factory.start, factory.end)
    const requireName = factory.params[2]?.name
    if (!requireName || !source.includes('appServices') || !source.includes('readAccountInfo')) continue
    const bindings = factory.body.body.flatMap((statement: SyntaxNode) =>
      statement.type === 'VariableDeclaration' ? statement.declarations : []
    )
    visitSyntax(factory.body, (node, parents) => {
      if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier') return
      const value = node.init?.type === 'ChainExpression' ? node.init.expression : node.init
      if (!member(value, 'accountInfo') || !member(value.object, 'appServices')) return
      const service = value.object.object
      if (service.type !== 'Identifier') return
      const query = parents.findLast(parent => /Function/u.test(parent.type))
      if (!query) return
      let readsAccount = false
      visitSyntax(query.body, call => {
        if (
          call.type === 'CallExpression' && member(call.callee, 'readAccountInfo')
          && call.callee.object.name === node.id.name && call.arguments.length === 0
        ) readsAccount = true
      })
      if (!readsAccount) return
      const matching = bindings.filter((binding: SyntaxNode) =>
        binding.id?.name === service.name && binding.init?.type === 'CallExpression'
        && binding.init.callee?.type === 'Identifier' && binding.init.callee.name === requireName
        && binding.init.arguments.length === 1 && typeof literal(binding.init.arguments[0]) === 'string'
      )
      if (matching.length === 1) found.add(String(literal(matching[0].init.arguments[0])))
    })
  }
  return found
}

function serviceDefinition(resource: NativeScriptResource, moduleId: string): boolean | undefined {
  if (!resource.source.includes('appServices') || !resource.source.includes('setAppServices')) return undefined
  const id = moduleId.replaceAll('$', '\\$')
  if (!new RegExp('(?:^|[,{])\\s*(?:' + id + '|["\x27]' + id + '["\x27])\\s*[:(]', 'u').test(resource.source)) {
    return undefined
  }
  const factory = factories(parseNativeSource(resource.source)).get(moduleId)
  const requireName = factory?.params[2]?.name
  if (!factory || !requireName) return undefined
  const exported = new Map<string, SyntaxNode[]>()
  visitSyntax(factory.body, node => {
    if (node.type !== 'CallExpression' || !member(node.callee, 'd') || node.callee.object.name !== requireName) {
      return
    }
    for (const argument of node.arguments.slice(1)) {
      if (argument.type === 'ObjectExpression') {
        for (const [name, value] of properties(argument)) exported.set(name, [...(exported.get(name) ?? []), value])
      }
    }
  })
  const getter = exported.get('appServices'), setter = exported.get('setAppServices')
  if (getter?.length !== 1 || setter?.length !== 1) return false
  const get = getter[0]!, set = setter[0]!
  const getterTarget =
    get.type === 'ArrowFunctionExpression' && get.params.length === 0 && get.body.type === 'Identifier'
      ? get.body.name
      : (get.type === 'ArrowFunctionExpression' || get.type === 'FunctionExpression')
          && get.params.length === 0 && get.body.type === 'BlockStatement' && get.body.body.length === 1
          && get.body.body[0].type === 'ReturnStatement' && get.body.body[0].argument?.type === 'Identifier'
      ? get.body.body[0].argument.name
      : undefined
  const setterParam = (set.type === 'FunctionExpression' || set.type === 'ArrowFunctionExpression')
      && set.params.length >= 1 && set.params[0].type === 'Identifier'
    ? set.params[0].name
    : undefined
  const assignment = set.body?.type === 'BlockStatement' && set.body.body.length === 1
      && set.body.body[0].type === 'ExpressionStatement'
    ? set.body.body[0].expression
    : set.body?.type === 'AssignmentExpression'
    ? set.body
    : undefined
  if (
    !getterTarget || !setterParam || !assignment
    || assignment.type !== 'AssignmentExpression' || assignment.operator !== '='
    || assignment.left?.type !== 'Identifier' || assignment.left.name !== getterTarget
    || assignment.right?.type !== 'Identifier' || assignment.right.name !== setterParam
  ) return false
  const declarations = factory.body.body.flatMap((statement: SyntaxNode) =>
    statement.type === 'VariableDeclaration' ? statement.declarations : []
  )
  return declarations.some((declaration: SyntaxNode) =>
    declaration.id?.type === 'Identifier' && declaration.id.name === getterTarget && declaration.init === null
  )
}

function exportsRuntime(resource: NativeScriptResource): boolean {
  if (!resource.source.includes('__webpack_require__')) return false
  return parseNativeSource(resource.source).body.some((statement: SyntaxNode) =>
    statement.type === 'ExportNamedDeclaration'
    && statement.specifiers?.some((specifier: SyntaxNode) => specifier.exported?.name === '__webpack_require__')
  )
}

/** Resolve a query-owned account service from a loaded Rspack runtime, never from a guessed module ID. */
export function discoverRspackAccountCapabilities(
  resource: NativeScriptResource,
  ast: SyntaxNode,
  resources: readonly NativeScriptResource[],
): NativeAccountCapabilityDescriptor[] {
  if (!resource.source.includes('__webpack_modules__') || !resource.source.includes('readAccountInfo')) return []
  const ids = [...queryModules(resource, ast)].filter(id => /^[A-Za-z0-9_$-]{1,64}$/u.test(id))
  if (ids.length === 0) return []
  const runtimes = resources.filter(exportsRuntime)
  if (runtimes.length !== 1) return []
  return ids.flatMap(moduleId => {
    const definitions = resources.flatMap(candidate => {
      const valid = serviceDefinition(candidate, moduleId)
      return valid === undefined ? [] : [{ candidate, valid }]
    })
    if (definitions.length === 0 || definitions.some(definition => !definition.valid)) return []
    definitions.sort((left, right) => left.candidate.url.localeCompare(right.candidate.url))
    return [{
      module: runtimes[0]!.url,
      exportName: '__webpack_require__',
      readerProperty: 'accountInfo' as const,
      rspack: { moduleId, definitionModule: definitions[0]!.candidate.url },
    }]
  })
}
