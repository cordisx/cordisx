import { describe, expect, it } from 'vitest'
import { assertPreparedOperationOrigin } from '../packages/codex-adapter/src/native-prepared-operation.js'
import {
  parseNativeSource,
  type SyntaxNode,
  visitSyntax,
} from '../packages/codex-adapter/src/native-source-structure.js'

// A synthetic asynchronous prepare stage with a direct and a retry-wrapper path.
const source = `
async function dispatch({manager,operation}) {
  const owner={prepare:async(input)=>{
    const normalized=await (async function(manager,thread,operation){
      let {inheritThreadSettings,usePermissionSelection,useAppServerPermissionDefault}=operation.context??{};
      return {request:operation.request};
    })(manager,input,operation);
    const prepareTurn=()=>manager.prepareTurnStart(normalized.request);
    const selected=condition?await prepareTurn():await (async function({prepareTurnStart}) {
      for (;;) {const result=await prepareTurnStart(); if (ready(result)) return result;}
    })({prepareTurnStart:prepareTurn});
    return {...normalized,request:selected};
  }};
  const prepared=await owner.prepare(manager.getConversation());
  return prepared.request;
}
`

function check(input: string): void {
  const ast = parseNativeSource(input)
  let fn: SyntaxNode | undefined
  let origin: SyntaxNode | undefined
  visitSyntax(ast, node => {
    if (node.type === 'FunctionDeclaration' && node.id?.name === 'dispatch') fn = node
    if (node.type === 'MemberExpression' && node.object?.name === 'prepared' && node.property?.name === 'request') {
      origin = node
    }
  })
  expect(fn).toBeDefined()
  expect(origin).toBeDefined()
  assertPreparedOperationOrigin(fn!, origin!, 'operation')
}

describe('lazy request operation origin', () => {
  it('proves both native prepare branches originate in the current operation', () => check(source))
  it('allows native metadata additions only when all existing metadata is preserved', () => {
    check(source.replace(
      'return result;',
      'result.responsesapiClientMetadata={...result.responsesapiClientMetadata,daybreak_propagation_release:true,daybreak_propagation_source:true,daybreak_propagation_expected:true};return result;',
    ))
  })
  it.each([
    source.replace('})(manager,input,operation)', '})(manager,input,unrelated)'),
    source.replace('manager.prepareTurnStart(normalized.request)', 'manager.prepareTurnStart(unrelated.request)'),
    source.replace('request:selected', 'request:unrelated'),
    source.replace('{prepareTurnStart:prepareTurn}', '{prepareTurnStart:unrelated}'),
    source.replace('return result;', 'return unrelated;'),
    source.replace('return result;', 'result.config={};return result;'),
    source.replace(
      'return result;',
      'result.responsesapiClientMetadata={daybreak_propagation_release:true,daybreak_propagation_source:true,daybreak_propagation_expected:true};return result;',
    ),
    source.replace(
      'return result;',
      'result.responsesapiClientMetadata={...result.responsesapiClientMetadata,daybreak_propagation_release:true,[unrelated]:true};return result;',
    ),
    source.replace('const result=await prepareTurnStart()', 'const result=await unrelated()'),
  ])('rejects an unproved origin or wrapper branch', changed => {
    expect(() => check(changed)).toThrow()
  })
})
