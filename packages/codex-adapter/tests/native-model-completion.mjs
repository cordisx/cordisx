import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { bundle } from '../dist/adapter.mjs'
import { resources, sharedResources } from './native-submission-structure.mjs'

const submission = scripts =>
  bundle.modules.find(module => module.id === 'submission').analyze({
    appVersion: 'future/unknown',
    buildNumber: 'unbounded',
    resources: scripts,
    transforms: [],
  }).transforms
const inlineScripts = (fixture, callback) =>
  fixture().map(script => ({
    ...script,
    source: script.source.replace('onSelectModel:select,', `onSelectModel:${callback},`),
  }))
const transformedMenu = scripts => {
  const primary = scripts[0]
  const transform = submission(scripts).find(item => item.url === primary.url)
  const world = { updateModel() {} }
  runInNewContext(transform.transform(primary.source).source, world)
  return world
}

for (const [name, fixture] of [['separate', resources], ['unified', sharedResources]]) {
  for (
    const callback of [
      '(model,effort)=>{updateModel(model,effort)}',
      'function(model,effort){updateModel(model,effort)}',
    ]
  ) {
    test(`returns the native inline selection completion for the ${name} menu: ${callback}`, async () => {
      let finish
      const pending = new Promise(resolve => {
        finish = resolve
      })
      const world = transformedMenu(inlineScripts(fixture, callback))
      const calls = []
      world.updateModel = (...args) => {
        calls.push(args)
        return pending
      }
      const result = world.menu.onSelectModel('synthetic-model', 'high')
      assert.equal(result, pending)
      assert.deepEqual(calls, [['synthetic-model', 'high']])
      finish(false)
      assert.equal(await result, false)
    })
  }
}

test('does not swallow native inline selection rejection', async () => {
  const world = transformedMenu(inlineScripts(sharedResources, '(model,effort)=>{updateModel(model,effort)}'))
  world.updateModel = async () => {
    throw new Error('synthetic native rejection')
  }
  await assert.rejects(world.menu.onSelectModel('synthetic-model', 'high'), /synthetic native rejection/u)
})

test('preserves an already returning inline native selection callback', async () => {
  const world = transformedMenu(inlineScripts(
    sharedResources,
    '(model,effort)=>{return controller.selectModelAndReasoningEffort(model,effort)}',
  ))
  const pending = Promise.resolve(true)
  world.controller = { selectModelAndReasoningEffort: () => pending }
  assert.equal(world.menu.onSelectModel('synthetic-model', 'high'), pending)
  assert.equal(await pending, true)
})

test('keeps unrelated owner-local functions out of the inline completion match', () => {
  const scripts = inlineScripts(sharedResources, '(model,effort)=>{updateModel(model,effort)}')
  scripts[0].source += '\nfunction unrelated(){let select;select=(a,b,c)=>d=>a(d)}'
  assert.doesNotThrow(() => submission(scripts))
})

test('rejects duplicate inline menu owners rather than choosing one completion', () => {
  const scripts = inlineScripts(sharedResources, '(model,effort)=>{updateModel(model,effort)}')
  scripts[0].source += `
    globalThis.otherMenu={onSelectModel:(model,effort)=>{updateModel(model,effort)},
      onSelectModelOption:()=>{},onSelectComplete:()=>{},onBeforeSelectModel:()=>true,
      onSelectDefault:()=>{},model:'synthetic-model',reasoningEffort:'high'};
  `
  assert.throws(() => submission(scripts), /model-completion: expected one structure, found 2/u)
})

test('rejects mixed inline and identifier-bound menu owners', () => {
  const scripts = inlineScripts(sharedResources, '(model,effort)=>{updateModel(model,effort)}')
  scripts[0].source += `
    let other;other=(model,effort)=>{updateModel(model,effort)};
    globalThis.otherMenu={onSelectModel:other,onSelectModelOption:()=>{},onSelectReasoningEffort:()=>{}};
  `
  assert.throws(() => submission(scripts), /model-completion: expected one structure, found 2/u)
})

for (
  const callback of [
    '(model,effort)=>{updateModel(model,effort,model===currentModel?void 0:{persistAsDefault:!0})}',
    '(model,effort)=>{updateModel(model,effort,currentModel!==model?{persistAsDefault:true}:undefined)}',
    '(model,effort)=>{updateModel(model,effort,{persistAsDefault:!0})}',
  ]
) {
  test(`returns the native inline completion when forwarding persistAsDefault options: ${callback}`, async () => {
    let finish
    const pending = new Promise(resolve => {
      finish = resolve
    })
    const world = transformedMenu(inlineScripts(sharedResources, callback))
    world.currentModel = 'existing-model'
    const calls = []
    world.updateModel = (...args) => {
      calls.push(args)
      return pending
    }
    const result = world.menu.onSelectModel('synthetic-model', 'high')
    assert.equal(result, pending)
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'synthetic-model')
    assert.equal(calls[0][1], 'high')
    assert.deepEqual({ ...calls[0][2] }, { persistAsDefault: true })
    finish(true)
    assert.equal(await result, true)
  })
}

for (
  const callback of [
    '(model,effort,other)=>{updateModel(model,effort)}',
    '(model,effort)=>updateModel(model,effort)',
    '(model,effort)=>{updateModel(model,effort,{persistAsDefault:!0,extra:!0})}',
  ]
) {
  test(`accepts relaxed forward-compatible inline completion shape: ${callback}`, async () => {
    const world = transformedMenu(inlineScripts(sharedResources, callback))
    const pending = Promise.resolve(true)
    world.updateModel = () => pending
    assert.equal(world.menu.onSelectModel('synthetic-model', 'high'), pending)
  })
}

for (
  const callback of [
    '(model,effort)=>{updateModel(effort,model)}',
    '(model,effort)=>{updateModel(model,effort);unrelatedEffect()}',
    '(model,effort)=>{updateModel(model,effort,{persistAsDefault:sideEffect()})}',
    '(model,effort)=>{updateModel(model,effort,unrelated===currentModel?void 0:{persistAsDefault:!0})}',
  ]
) {
  test(`rejects an unaudited inline completion shape: ${callback}`, () => {
    assert.throws(() => submission(inlineScripts(sharedResources, callback)), /model-completion/u)
  })
}

test('rejects an incomplete inline unified menu contract', () => {
  const scripts = inlineScripts(resources, '(model,effort)=>{updateModel(model,effort)}')
  scripts[0].source = scripts[0].source.replace('onSelectReasoningEffort:()=>{},', 'onSelectComplete:()=>{},')
  assert.throws(() => submission(scripts), /model-completion/u)
})
