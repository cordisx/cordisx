import { nativeModuleFactories } from './native-chunk-structure.js'
import { literal, properties, type SyntaxNode, visitSyntax } from './native-source-structure.js'

/** Discover the native row metadata constructor without evaluating app code. */
export function nativeQueueMetadataFactory(
  resources: readonly { readonly source: string; readonly ast: SyntaxNode }[],
): { readonly moduleId: string; readonly exportName: string } | undefined {
  const matches = new Map<string, { moduleId: string; exportName: string }>()
  for (const resource of resources) {
    if (
      !resource.source.includes('browser_preview_history_requested') || !resource.source.includes('thread_attachment')
    ) {
      continue
    }
    for (const [factory, moduleId] of nativeModuleFactories(resource.ast)) {
      const factorySource = resource.source.slice(factory.start, factory.end)
      if (
        !factorySource.includes('browser_preview_history_requested') || !factorySource.includes('thread_attachment')
      ) {
        continue
      }
      visitSyntax(factory, (node, parents) => {
        if (node.type !== 'ObjectExpression') return
        const fields = properties(node)
        if (
          literal(fields.get('source')) !== 'codex' || !fields.has('client_type')
          || !fields.has('browser_preview_history_requested')
        ) return
        const fn = parents.findLast(parent =>
          /^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(parent.type)
        )
        if (!fn) return
        const text = resource.source.slice(fn.start, fn.end)
        if (!text.includes('thread_attachment') || !text.includes('desktop_app')) return
        const property = parents.findLast(parent => parent.type === 'Property' && parent.value === fn)
        const exportName = property?.key?.type === 'Identifier' ? property.key.name : literal(property?.key)
        if (typeof exportName !== 'string' || !exportName) return
        matches.set(`${moduleId}\0${exportName}`, { moduleId, exportName })
      })
    }
  }
  return matches.size === 1 ? [...matches.values()][0] : undefined
}
