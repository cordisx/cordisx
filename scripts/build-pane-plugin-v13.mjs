import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ARTIFACT_SCHEMA =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-generation-artifact.v1.schema.json'
const ARTIFACT_CONTRACT = 'cordisx.plugin-generation-artifact/v1'

const REACT_EXPORTS = [
  'Activity',
  'Children',
  'Component',
  'Fragment',
  'Profiler',
  'PureComponent',
  'StrictMode',
  'Suspense',
  'act',
  'cache',
  'cacheSignal',
  'captureOwnerStack',
  'cloneElement',
  'createContext',
  'createElement',
  'createRef',
  'forwardRef',
  'isValidElement',
  'lazy',
  'memo',
  'startTransition',
  'use',
  'useActionState',
  'useCallback',
  'useContext',
  'useDebugValue',
  'useDeferredValue',
  'useEffect',
  'useEffectEvent',
  'useId',
  'useImperativeHandle',
  'useInsertionEffect',
  'useLayoutEffect',
  'useMemo',
  'useOptimistic',
  'useReducer',
  'useRef',
  'useState',
  'useSyncExternalStore',
  'useTransition',
  'version',
]

const REACT_DOM_EXPORTS = [
  'createPortal',
  'flushSync',
  'prefetchDNS',
  'preconnect',
  'preinit',
  'preinitModule',
  'preload',
  'preloadModule',
  'requestFormReset',
  'useFormState',
  'useFormStatus',
  'version',
]

const REACT_DOM_CLIENT_EXPORTS = ['createRoot', 'hydrateRoot', 'version']

const UI_EXPORTS = [
  'Dialog',
  'DialogProvider',
  'defineDialog',
  'useDialog',
  'ActionGroup',
  'AttachmentPlaceholder',
  'AgentAvatar',
  'Button',
  'IconButton',
  'Input',
  'Switch',
  'Textarea',
  'Card',
  'Disclosure',
  'EmptyState',
  'LoadingState',
  'FieldList',
  'FilterToolbar',
  'Heading',
  'IdentityVisual',
  'HorizontalSplitPane',
  'WorkspaceColumns',
  'HoverCard',
  'Popover',
  'SearchableMenu',
  'BrandIcon',
  'Icon',
  'MarkdownEditor',
  'MarkdownViewer',
  'PanZoomCanvas',
  'SearchField',
  'SidebarSearchBar',
  'NavTree',
  'NavTreeGroup',
  'NavTreeItem',
  'Select',
  'SelectionRail',
  'ReasoningSlider',
  'SessionExecutionPolicyControl',
  'SchemaForm',
  'Stack',
  'StatusBadge',
  'Text',
]

function runtimePrelude() {
  return `const runtime = globalThis.__cordisxSharedReactRuntime;
if (runtime === undefined) throw new Error('CordisX shared React runtime is unavailable');`
}

function sharedModuleSource(id) {
  if (id === 'cordisx/react') {
    return `${runtimePrelude()}
const React = runtime.React;
export default React;
export const defineReactPage = runtime.defineReactPage;
export const defineReactVisual = runtime.defineReactVisual;
${REACT_EXPORTS.map(name => `export const ${name} = React.${name};`).join('\n')}`
  }
  if (id === 'cordisx/react/jsx-runtime') {
    return `${runtimePrelude()}
const jsxRuntime = runtime.jsxRuntime;
export const Fragment = jsxRuntime.Fragment;
export const jsx = jsxRuntime.jsx;
export const jsxs = jsxRuntime.jsxs;`
  }
  if (id === 'cordisx/react/jsx-dev-runtime') {
    return `${runtimePrelude()}
const jsxRuntime = runtime.jsxDevRuntime;
export const Fragment = jsxRuntime.Fragment;
export const jsxDEV = jsxRuntime.jsxDEV;`
  }
  if (id === 'react-dom') {
    return `${runtimePrelude()}
const peer = runtime.reactDom;
export default peer;
${REACT_DOM_EXPORTS.map(name => `export const ${name} = peer.${name};`).join('\n')}`
  }
  if (id === 'react-dom/client') {
    return `${runtimePrelude()}
const peer = runtime.reactDomClient;
export default peer;
${REACT_DOM_CLIENT_EXPORTS.map(name => `export const ${name} = peer.${name};`).join('\n')}`
  }
  if (id === 'cordisx/ui') {
    return `${runtimePrelude()}
${UI_EXPORTS.map(name => `export const ${name} = runtime.ui.${name};`).join('\n')}`
  }
  throw new Error(`Unsupported shared runtime module: ${id}`)
}

function sha256(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageRoot = process.cwd()
const pkg = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'))
const pluginId = pkg.cordisx?.plugin?.id
if (typeof pluginId !== 'string' || !pluginId) {
  throw new Error(`package.json in ${packageRoot} is missing cordisx.plugin.id`)
}

const styleRelative = pkg.cordisx?.plugin?.styles ?? `./dist/ui/${pluginId}.css`
const styleSourcePath = path.resolve(packageRoot, styleRelative)
const styleBytes = await readFile(styleSourcePath)

const runtimeDir = path.join(packageRoot, 'dist/runtime')
const assetsDir = path.join(runtimeDir, 'assets')
await rm(runtimeDir, { recursive: true, force: true })
await mkdir(assetsDir, { recursive: true })

const sharedImports = new Set()
const paneEffectsUiEntry = path.join(repositoryRoot, 'packages/cli/src/pane-effects/ui/index.ts')

const sharedRuntimePlugin = {
  name: 'cordisx-pane-plugin-v13-shared-runtime',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^cordisx\/pane-effects\/ui$/ }, () => ({
      path: paneEffectsUiEntry,
    }))
    buildApi.onResolve(
      {
        filter:
          /^(?:cordisx\/(?:react(?:\/jsx-(?:dev-)?runtime)?|ui)|react(?:\/jsx-(?:dev-)?runtime)?|react-dom(?:\/client)?)$/,
      },
      args => {
        const mapped = args.path === 'react'
          ? 'cordisx/react'
          : args.path === 'react/jsx-runtime'
          ? 'cordisx/react/jsx-runtime'
          : args.path === 'react/jsx-dev-runtime'
          ? 'cordisx/react/jsx-dev-runtime'
          : args.path
        sharedImports.add(mapped)
        return { path: mapped, namespace: 'cordisx-shared-runtime' }
      },
    )
    buildApi.onLoad({ filter: /.*/, namespace: 'cordisx-shared-runtime' }, args => ({
      contents: sharedModuleSource(args.path),
      loader: 'js',
    }))
  },
}

const moduleOutfile = path.join(runtimeDir, 'module.js')
await build({
  absWorkingDir: packageRoot,
  bundle: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  entryPoints: [path.join(packageRoot, 'src/ui/plugin.ts')],
  format: 'esm',
  jsx: 'automatic',
  jsxImportSource: 'cordisx/react',
  loader: {
    '.css': 'empty',
  },
  logLevel: 'silent',
  minify: true,
  outfile: moduleOutfile,
  platform: 'browser',
  plugins: [sharedRuntimePlugin],
  sourcemap: false,
  target: ['chrome120'],
})

const styleOutfile = path.join(assetsDir, 'styles.css')
await writeFile(styleOutfile, styleBytes)

const moduleBytes = await readFile(moduleOutfile)
const sortedSharedImports = [...sharedImports].sort((left, right) => left.localeCompare(right, 'en'))
const files = [
  {
    path: './assets/styles.css',
    digest: sha256(styleBytes),
    byteLength: styleBytes.byteLength,
    kind: 'stylesheet',
    mediaType: 'text/css',
    assets: [],
  },
  {
    path: './module.js',
    digest: sha256(moduleBytes),
    byteLength: moduleBytes.byteLength,
    kind: 'module',
    mediaType: 'text/javascript',
    imports: [],
    dynamicImports: [],
    styles: ['./assets/styles.css'],
    assets: [],
  },
].sort((left, right) => left.path.localeCompare(right.path, 'en'))

const artifactManifest = {
  $schema: ARTIFACT_SCHEMA,
  contract: ARTIFACT_CONTRACT,
  schemaVersion: 1,
  format: 'browser-esm-graph',
  entry: './module.js',
  initialStyles: ['./assets/styles.css'],
  sharedImports: sortedSharedImports,
  files,
}
await writeFile(path.join(runtimeDir, 'artifact.json'), `${JSON.stringify(artifactManifest, null, 2)}\n`, 'utf8')

const runtimeManifestPath = path.join(packageRoot, 'runtime-manifest.json')
const packageManifestPath = path.join(packageRoot, 'cordisx-package.json')
const runtimeManifestBytes = await readFile(runtimeManifestPath)
const runtimeManifestDigest = sha256(runtimeManifestBytes)
const currentPackageManifestRaw = await readFile(packageManifestPath, 'utf8')
const packageManifest = JSON.parse(currentPackageManifestRaw)
packageManifest.id = pluginId
packageManifest.version = pkg.version
packageManifest.entry = './dist/runtime/module.js'
packageManifest.runtimeManifest.digest = runtimeManifestDigest
const nextPackageManifestRaw = `${JSON.stringify(packageManifest, null, 2)}\n`
if (nextPackageManifestRaw !== currentPackageManifestRaw) {
  await writeFile(packageManifestPath, nextPackageManifestRaw, 'utf8')
}
