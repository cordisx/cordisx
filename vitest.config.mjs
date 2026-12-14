// Vitest 3 default discovery, retained for the catch-all core project.
const configDefaults = {
  include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'],
  exclude: [
    '**/node_modules/**',
    '**/dist/**',
    '**/cypress/**',
    '**/.{idea,git,cache,output,temp}/**',
    '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
  ],
}

// Projects partition the suite. Keep unfamiliar tests in core rather than dropping them.
const browser = ['tests/**/*.browser.test.*', 'tests/**/*native-browser.test.*']
const integration = [
  'tests/**/*.integration.test.*',
  'tests/native-vite-*.test.*',
  'tests/plugin-bundle-composition.test.*',
  'tests/local-development-generation.test.*',
  'tests/local-development-package-*.test.*',
  'tests/playground-*.test.*',
  'tests/shared-react-runtime.test.*',
]
const renderer = [
  'tests/**/*.test.tsx',
  'tests/{manager,navigation,markdown,host-theme,icon-theme,notifications,composer-visual,restricted-content,renderer}-*.test.*',
]
const groups = [
  { name: 'browser', include: browser, exclude: [] },
  { name: 'integration', include: integration, exclude: browser },
  { name: 'renderer', include: renderer, exclude: [...browser, ...integration] },
  { name: 'core', include: configDefaults.include, exclude: [...browser, ...integration, ...renderer] },
]

const awaitNonStandaloneLazyUiPlugin = {
  name: 'cordisx-vitest-eager-lazy-ui',
  enforce: 'pre',
  transform(code, id) {
    const cleanId = id.split('?')[0].replaceAll('\\', '/')
    if (cleanId.endsWith('/packages/cli/src/renderer/manager/lazy-pages-registry.tsx')) {
      const imports = []
      let index = 0
      const transformed = code.replace(
        /loader:\s*async\s*\(\)\s*=>\s*\(await\s+import\((['"][^'"]+['"])\)\)\.([A-Za-z0-9_$]+)/gu,
        (_match, specifier, exportName) => {
          const alias = `__vitestLazyPage_${index++}`
          imports.push(`import { ${exportName} as ${alias} } from ${specifier}`)
          return `__vitestEager: ${alias}, loader: async () => ${alias}`
        },
      )
      return imports.length > 0 ? `${imports.join('\n')}\n${transformed}` : undefined
    }
    if (cleanId.endsWith('/packages/cli/src/renderer/host-ui/avatar/AgentAvatar.tsx')) {
      return `import { OneWorksAvatar as __vitestOneWorksAvatar } from './OneWorksAvatarCanvas.js'\n${
        code.replace(
          'let cachedOneWorksAvatar: typeof OneWorksAvatarType | undefined',
          'let cachedOneWorksAvatar: typeof OneWorksAvatarType | undefined = __vitestOneWorksAvatar',
        )
      }`
    }
    if (cleanId.endsWith('/packages/cli/src/renderer/dialogs/form.tsx')) {
      return `import { HostDraftFields as __vitestHostDraftFields } from '../host-ui/HostDraftFields.js'\n${
        code.replace(
          /const LazyHostDraftFields = lazy\([\s\S]*?\n\}\)\)/u,
          'const LazyHostDraftFields = __vitestHostDraftFields',
        )
      }`
    }
    if (cleanId.endsWith('/packages/cli/src/renderer/manager-content-config-form.tsx')) {
      return `import { HostForm as __vitestHostForm } from './host-ui/HostForm.js'\n${
        code.replace(
          /const LazyHostForm = lazy\([\s\S]*?\n\}\)\)/u,
          'const LazyHostForm = __vitestHostForm',
        )
      }`
    }
    return undefined
  },
}

export default {
  plugins: [awaitNonStandaloneLazyUiPlugin],
  test: {
    maxWorkers: 1,
    fileParallelism: false,
    // Match the Host's CSS text imports; leave third-party CSS stubbed in Node fixtures.
    css: { include: [/packages\/cli\/(?:src\/renderer|assets)\/.*\.css(?:\?|$)/] },
    testTimeout: 30000,
    hookTimeout: 30000,
    projects: groups.map(({ name, include, exclude }) => ({
      extends: true,
      test: { name, include, exclude: [...configDefaults.exclude, ...exclude] },
    })),
  },
}
