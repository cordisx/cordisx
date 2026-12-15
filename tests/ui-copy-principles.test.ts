import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { MANAGER_PRODUCT_COPY, managerCopy } from '../packages/cli/src/renderer/ui-copy.js'

const renderer = resolve(import.meta.dirname, '../packages/cli/src/renderer')
function tree(path: string) {
  return ts.createSourceFile(
    path,
    readFileSync(resolve(renderer, path), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
}
function descendants(node: ts.Node): ts.Node[] {
  const result: ts.Node[] = []
  const visit = (item: ts.Node) => {
    result.push(item)
    ts.forEachChild(item, visit)
  }
  visit(node)
  return result
}
function importedBinding(source: ts.SourceFile, module: string, name: string): string {
  const declaration = source.statements.find((node): node is ts.ImportDeclaration =>
    ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === module
  )
  expect(declaration?.importClause?.isTypeOnly).toBe(false)
  const binding = declaration?.importClause?.namedBindings
  expect(binding && ts.isNamedImports(binding)).toBe(true)
  const imported = binding && ts.isNamedImports(binding)
    ? binding.elements.find(item => (item.propertyName?.text ?? item.name.text) === name)
    : undefined
  expect(imported?.isTypeOnly).toBe(false)
  expect(imported).toBeDefined()
  return imported!.name.text
}
function expectRenderedImport(path: string, module: string, name: string) {
  const source = tree(path)
  const binding = importedBinding(source, module, name)
  const rendered = descendants(source).some(node =>
    (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))
    && ts.isIdentifier(node.tagName) && node.tagName.text === binding
  )
  expect(rendered, `${path} renders imported ${name}`).toBe(true)
}

describe('Host UI catalog and production React composition', () => {
  it('assembles complete bilingual catalog keys exactly once and resolves locale variants', () => {
    const modules = import.meta.glob('../packages/cli/src/renderer/ui-copy/*.ts', { eager: true })
    const keys = Object.values(modules).flatMap(module =>
      Object.values(module as Record<string, Record<string, unknown>>).flatMap(Object.keys)
    )
    expect(new Set(keys).size).toBe(keys.length)
    expect(Object.keys(MANAGER_PRODUCT_COPY).sort()).toEqual(keys.sort())
    for (const [key, messages] of Object.entries(MANAGER_PRODUCT_COPY)) {
      expect(messages.en).toMatch(/\S/u)
      expect(messages['zh-CN']).toMatch(/\S/u)
      expect(managerCopy('en-US', key as keyof typeof MANAGER_PRODUCT_COPY)).toBe(messages.en)
      expect(managerCopy('zh-Hans-CN', key as keyof typeof MANAGER_PRODUCT_COPY)).toBe(messages['zh-CN'])
    }
  })

  it('connects the production runtime installer to the React Manager root and each governed product page', () => {
    const runtime = tree('runtime-agent-composition.ts')
    const installer = importedBinding(runtime, './manager/install.js', 'installReactCordisXManager')
    expect(
      descendants(runtime).some(node =>
        ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === installer
      ),
    ).toBe(true)
    const install = tree('manager/install.tsx')
    const rootFactory = importedBinding(install, 'react-dom/client', 'createRoot')
    const root = descendants(install).find((node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node)
      && node.initializer !== undefined && ts.isCallExpression(node.initializer)
      && ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === rootFactory
    )
    expect(root && ts.isIdentifier(root.name)).toBe(true)
    const manager = importedBinding(install, './ManagerApp.js', 'ManagerApp')
    expect(
      descendants(install).some(node =>
        ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.expression.getText(install) === root!.name.getText(install)
        && node.expression.name.text === 'render'
        && node.arguments.some(argument =>
          descendants(argument).some(child =>
            ts.isJsxSelfClosingElement(child) && ts.isIdentifier(child.tagName) && child.tagName.text === manager
          )
        )
      ),
    ).toBe(true)
    expectRenderedImport('manager/ManagerApp.tsx', './pages/ManagerContentPage.js', 'ManagerContentPage')
    expectRenderedImport('manager/ManagerApp.tsx', './lazy-pages-registry.js', 'ManagerPageSuspense')
    const managerApp = tree('manager/ManagerApp.tsx')
    const lazyRegistryBinding = importedBinding(managerApp, './lazy-pages-registry.js', 'MANAGER_LAZY_PAGES')
    const lazyRegistry = tree('manager/lazy-pages-registry.tsx')
    for (
      const page of [
        'PluginDetailPage',
        'PermissionDetailPage',
        'PluginsPage',
        'MarketplacePage',
        'MarketplaceSourceEditPage',
        'MarketplaceSourcesPage',
        'ModelUsagePage',
        'RoutesPage',
        'ExtensionPointsPage',
      ]
    ) {
      const renderedInApp = descendants(managerApp).some(node =>
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))
        && ts.isIdentifier(node.tagName) && node.tagName.text === page
      )
      expect(renderedInApp, `manager/ManagerApp.tsx renders lazy ${page} from ${lazyRegistryBinding}`).toBe(true)
      const registeredInLazyRegistry = descendants(lazyRegistry).some(node =>
        ts.isCallExpression(node)
        && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length === 1
        && ts.isStringLiteral(node.arguments[0]!) && node.arguments[0]!.text === `./pages/${page}.js`
      )
      expect(registeredInLazyRegistry, `manager/lazy-pages-registry.tsx lazy-imports ./pages/${page}.js`).toBe(true)
    }
    expectRenderedImport('manager/pages/PluginDetailPage.tsx', '../../host-ui/HostForm.js', 'HostForm')
    expectRenderedImport('manager-content-config-form.tsx', './host-ui/HostForm.js', 'HostForm')
    for (
      const [control, subpath] of [
        ['Form', 'form'],
        ['Input', 'input'],
        ['Select', 'select'],
        ['Checkbox', 'checkbox'],
        ['Switch', 'switch'],
        ['InputNumber', 'input-number'],
        ['Slider', 'slider'],
        ['DatePicker', 'date-picker'],
        ['TimePicker', 'time-picker'],
        ['ColorPicker', 'color-picker'],
        ['TagInput', 'tag-input'],
        ['Textarea', 'textarea'],
      ] as const
    ) {
      expectRenderedImport('host-ui/HostForm.tsx', `tdesign-react/es/${subpath}/index.js`, control)
    }
    expectRenderedImport('host-ui/HostForm.tsx', './HostRadioChoices.js', 'HostRadioChoices')
    expectRenderedImport('host-ui/HostRadioChoices.tsx', 'tdesign-react/es/radio/index.js', 'RadioGroup')
    expectRenderedImport('manager/pages/PermissionDetailPage.tsx', 'tdesign-react/es/select/index.js', 'Select')
    expectRenderedImport(
      'manager/pages/MarketplaceSourcesPage.tsx',
      '../components/MarketplaceSourceManager.js',
      'MarketplaceSourceManager',
    )
    expectRenderedImport(
      'manager/components/MarketplaceSourceManager.tsx',
      '../../dialogs/internal.js',
      'HostEditorDialog',
    )
    expectRenderedImport(
      'manager/components/MarketplaceSourceManager.tsx',
      '../../host-ui/IconButton.js',
      'IconButton',
    )
    expectRenderedImport(
      'manager/components/MarketplaceSourceManager.tsx',
      'tdesign-react/es/switch/index.js',
      'Switch',
    )
    expectRenderedImport(
      'manager/components/MarketplaceSourceManager.tsx',
      '../../host-ui/SearchToolbar.js',
      'SearchToolbar',
    )
    expectRenderedImport('host-ui/SearchToolbar.tsx', './SearchField.js', 'SearchField')
    expectRenderedImport(
      'manager/pages/MarketplaceSourceEditPage.tsx',
      '../../host-ui/SchemaForm.js',
      'HostSchemaFormPage',
    )
  })
})
