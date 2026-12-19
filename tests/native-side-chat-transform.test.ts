import { expect, it } from 'vitest'
import vm from 'node:vm'
import {
  analyzeNativeSideChatTransforms,
  nativeSideChatTransforms,
} from '../packages/codex-adapter/src/native-side-chat-transform.js'

const makeSource = (gateExpression: string) =>
  `async function create({user,paginated,version,flag}) {
 const attached=${gateExpression};
 return fork({sourceConversationId:'parent',...attached?{attachToSource:!0}:{ephemeral:!0},
 developerInstructions:['native',...attached?[]:['temporary']].join(' '),sideConversation:!0,sideConversationParentNavigationPath:'parent-route'});
}`

const source = makeSource("user&&paginated&&supports('persistentSideChats',version)&&flag")

const graduatedSource = makeSource("user&&paginated&&supports('persistentSideChats',version)")

const graduatedMinified261212Source = `async function create(e,t,n,m,l,i,a,o,s,w){
 const x="user"===n&&"paginated"===e.get(l.fY,t)&&a.J(e.get(i.B,m),"persistentSideChats");
 return await o.y(e,m,{sourceConversationId:t,threadSource:n,...x?{attachToSource:!0}:{ephemeral:!0},
 addForkedSyntheticItem:!1,developerInstructions:s.P({persistent:x}),sideConversation:!0,sideConversationParentNavigationPath:w});
}`

const graduatedMinified261215Source =
  `async function create({scope:e,sourceConversationId:t,threadSource:n,cwd:a,hostId:d,collaborationMode:u,parentNavigationPath:m}){
 let g="user"===n;
 return await s.y(e,d,{sourceConversationId:t,threadSource:n,cwd:a,collaborationMode:u,...g?{attachToSource:!0}:{ephemeral:!0},
 addForkedSyntheticItem:!1,developerInstructions:r.I({host:b,persistent:g}),sideConversation:!0,sideConversationParentNavigationPath:m});
}`

it('enables native attached side chats while retaining negotiated version, parent history and native instructions', async () => {
  const transform = nativeSideChatTransforms([{ url: 'app://-/side.js', source }])[0]!
  const sandbox = { supports: (_name: string, enabled: boolean) => enabled, fork: (request: unknown) => request }
  vm.runInNewContext(transform.transform(source).source, sandbox)
  const create = vm.runInNewContext('create', sandbox)
  expect(await create({ user: true, paginated: true, version: true, flag: false })).toEqual({
    sourceConversationId: 'parent',
    attachToSource: true,
    developerInstructions: 'native',
    sideConversation: true,
    sideConversationParentNavigationPath: 'parent-route',
  })
  expect(await create({ user: true, paginated: true, version: false, flag: true })).toHaveProperty('ephemeral', true)
  expect(await create({ user: true, paginated: false, version: true, flag: true })).toHaveProperty('ephemeral', true)
  expect(() => transform.transform(source + ' ')).toThrow('changed')
})

it('accepts graduated flag-free persistentSideChats shapes (Codex 26.1212+ and 26.1215+) without rewriting', () => {
  expect(nativeSideChatTransforms([{ url: 'app://-/side-graduated.js', source: graduatedSource }])).toEqual([])
  expect(
    nativeSideChatTransforms([{ url: 'app://-/146124.a51488cd19.js', source: graduatedMinified261212Source }]),
  ).toEqual([])
  expect(
    nativeSideChatTransforms([{ url: 'app://-/272254.0659cf2aa1.js', source: graduatedMinified261215Source }]),
  ).toEqual([])
  expect(
    nativeSideChatTransforms([{
      url: 'app://-/side-261215-reversed.js',
      source: graduatedMinified261215Source.replace('"user"===n', 'n==="user"'),
    }]),
  ).toEqual([])
})

it('degrades ambiguous native creation fail-open and ignores unrelated fork shapes', () => {
  const ambiguous = analyzeNativeSideChatTransforms([
    { url: 'app://-/side.js', source: source + source.replace('create(', 'other(') },
  ])
  expect(ambiguous.transforms).toEqual([])
  expect(ambiguous.degraded).toContainEqual(
    expect.objectContaining({
      capability: 'side-chat',
      module: 'submission',
      url: 'app://-/side.js',
      reason: expect.stringContaining('ambiguous'),
    }),
  )
  expect(nativeSideChatTransforms([{ url: 'app://-/unrelated.js', source: 'const sideConversation = true;' }])).toEqual(
    [],
  )
})

it('accepts safe graduated side-chat gates and degrades unrecognized/ambiguous gates fail-open', () => {
  // Graduated gates without persistentSideChats feature flag need no rewrite and do not degrade.
  for (
    const safeGraduated of [
      makeSource('user&&paginated&&flag'),
      makeSource('"other"===user'),
      makeSource('"user"!==user'),
      makeSource('"user"===user&&flag'),
      makeSource("flag&&supports('persistentSideChats',version)"),
      makeSource("user&&paginated&&extra&&supports('persistentSideChats',version)"),
    ]
  ) {
    const result = analyzeNativeSideChatTransforms([{ url: 'app://-/graduated.js', source: safeGraduated }])
    expect(result.transforms).toEqual([])
    expect(result.degraded).toEqual([])
  }

  // Missing, negated, or unrecognized persistentSideChats gates degrade cleanly without throwing.
  // Unrelated declarations in other functions (e.g. minified `let g` in another helper) do not interfere!
  expect(
    analyzeNativeSideChatTransforms([{
      url: 'app://-/other-scope-261215.js',
      source: graduatedMinified261215Source + `\nfunction helper(x){let g="user"===x;return g;}`,
    }]),
  ).toEqual({ transforms: [], degraded: [] })

  for (
    const degradedSource of [
      source.replace(/const attached=[^;]+;/u, ''),
      makeSource("user&&paginated&&(supports('persistentSideChats',version)&&flag)"),
      makeSource("user&&paginated&&!supports('persistentSideChats',version)"),
    ]
  ) {
    const result = analyzeNativeSideChatTransforms([{ url: 'app://-/degraded.js', source: degradedSource }])
    expect(result.transforms).toEqual([])
    expect(result.degraded).toHaveLength(1)
    expect(result.degraded[0]).toMatchObject({
      capability: 'side-chat',
      module: 'submission',
      url: 'app://-/degraded.js',
    })
  }
})
