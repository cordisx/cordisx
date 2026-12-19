import { expect, it } from 'vitest'
import vm from 'node:vm'
import { nativeSideChatTransforms } from '../packages/codex-adapter/src/native-side-chat-transform.js'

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

it('rejects ambiguous native creation and unrelated fork shapes', () => {
  expect(() =>
    nativeSideChatTransforms([{ url: 'app://-/side.js', source: source + source.replace('create(', 'other(') }])
  ).toThrow(expect.objectContaining({
    code: 'NATIVE_RESOURCE_STRUCTURE_MISMATCH',
    message: 'Native attached side chat creation is ambiguous',
  }))
  expect(nativeSideChatTransforms([{ url: 'app://-/unrelated.js', source: 'const sideConversation = true;' }])).toEqual(
    [],
  )
})

it('rejects missing, duplicate, or ambiguous capability gate declarations', () => {
  const mismatch = expect.objectContaining({
    code: 'NATIVE_RESOURCE_STRUCTURE_MISMATCH',
    message: 'Native attached side chat capability gate is ambiguous',
  })
  // Missing persistentSideChats capability check
  expect(() => nativeSideChatTransforms([{ url: 'app://-/missing.js', source: makeSource('user&&paginated&&flag') }]))
    .toThrow(mismatch)

  // Non-user literal, inequality, or gated equality without persistentSideChats check
  expect(() => nativeSideChatTransforms([{ url: 'app://-/other-source.js', source: makeSource('"other"===user') }]))
    .toThrow(mismatch)
  expect(() => nativeSideChatTransforms([{ url: 'app://-/not-eq.js', source: makeSource('"user"!==user') }]))
    .toThrow(mismatch)
  expect(() =>
    nativeSideChatTransforms([{ url: 'app://-/user-and-flag.js', source: makeSource('"user"===user&&flag') }])
  )
    .toThrow(mismatch)

  // Duplicate 26.1215+ graduated declarations for the same gate identifier
  expect(() =>
    nativeSideChatTransforms([{
      url: 'app://-/dup-261215.js',
      source: graduatedMinified261215Source + `\nfunction helper(x){let g="user"===x;return g;}`,
    }])
  ).toThrow(mismatch)

  // Missing declaration for gate identifier
  expect(() =>
    nativeSideChatTransforms([{
      url: 'app://-/undeclared.js',
      source: source.replace(/const attached=[^;]+;/u, ''),
    }])
  ).toThrow('Native attached side chat capability gate is ambiguous')

  // Reordered hidden flag before persistentSideChats (3 left terms instead of 2)
  expect(() =>
    nativeSideChatTransforms([{
      url: 'app://-/reordered-flag.js',
      source: makeSource("user&&paginated&&flag&&supports('persistentSideChats',version)"),
    }])
  ).toThrow('Native attached side chat capability gate is ambiguous')

  // Missing precondition (1 left term instead of 2)
  expect(() =>
    nativeSideChatTransforms([{
      url: 'app://-/single-left.js',
      source: makeSource("flag&&supports('persistentSideChats',version)"),
    }])
  ).toThrow('Native attached side chat capability gate is ambiguous')

  // Right-associated flag expression
  expect(() =>
    nativeSideChatTransforms([{
      url: 'app://-/right-grouped.js',
      source: makeSource("user&&paginated&&(supports('persistentSideChats',version)&&flag)"),
    }])
  ).toThrow('Native attached side chat capability gate is ambiguous')

  // Negated capability check
  expect(() =>
    nativeSideChatTransforms([{
      url: 'app://-/negated.js',
      source: makeSource("user&&paginated&&!supports('persistentSideChats',version)"),
    }])
  ).toThrow('Native attached side chat capability gate is ambiguous')

  // Duplicate graduated declarations for the same gate identifier
  expect(() =>
    nativeSideChatTransforms([{
      url: 'app://-/dup-graduated.js',
      source: graduatedSource
        + `\nfunction helper(){const attached=user&&paginated&&supports('persistentSideChats',version);return attached;}`,
    }])
  ).toThrow('Native attached side chat capability gate is ambiguous')

  // Mixed legacy gated + graduated declarations for the same gate identifier
  expect(() =>
    nativeSideChatTransforms([{
      url: 'app://-/mixed-dup.js',
      source: graduatedSource
        + `\nfunction helper(){const attached=user&&paginated&&supports('persistentSideChats',version)&&flag;return attached;}`,
    }])
  ).toThrow('Native attached side chat capability gate is ambiguous')
})
