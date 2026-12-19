import { literal, member, properties, type SyntaxNode, visitSyntax } from './native-source-structure.js'

interface ResumePlan {
  readonly ast: SyntaxNode
  readonly functions: readonly SyntaxNode[]
  readonly capabilities: string[]
  text(node: SyntaxNode): string
  nodes(root: SyntaxNode, predicate: (node: SyntaxNode, parents: readonly SyntaxNode[]) => boolean): SyntaxNode[]
  replace(node: SyntaxNode, text: string): void
  claimCapability(capability: string, fn: SyntaxNode): void
}

const has = (node: SyntaxNode | undefined, names: readonly string[]) => names.every(name => properties(node).has(name))
const trigger = 'resume_interrupted_task'
const tokenValid = `(typeof __cxToken==='string'&&__cxToken.length>=16&&__cxToken.length<=256
  &&!/[\\0\\r\\n]/u.test(__cxToken))`

/** Only the explicit user callback receives a grant; automatic empty turns are not authorized. */
export function interruptedResumeSubmission(plan: ResumePlan): void {
  visitSyntax(plan.ast, (node, parents) => {
    if (node.type !== 'CallExpression' || node.arguments.length < 4) return
    const options = node.arguments[3]
    const [scope, host, thread] = node.arguments
    const extraArgs = node.arguments.slice(4) as SyntaxNode[]
    if (
      options?.type !== 'ObjectExpression'
      || !has(options, ['collaborationMode', 'turnTrigger'])
      || literal(properties(options).get('turnTrigger')) !== trigger
    ) return
    const callback = parents.findLast(parent =>
      parent.type === 'ArrowFunctionExpression' || parent.type === 'FunctionExpression'
    )
    if (!callback) return
    if (
      scope?.type !== 'Identifier' || thread?.type !== 'Identifier'
      || host?.type !== 'CallExpression' || !member(host.callee, 'get')
      || host.callee.object?.name !== scope.name || host.arguments.length < 2
      || host.arguments[1]?.name !== thread.name
      || !parents.some(parent => parent.type === 'LogicalExpression' && parent.operator === '&&')
    ) return
    // Keep the native catch/finally lifecycle around the replacement promise.
    const chain = parents.slice(parents.indexOf(callback) + 1)
    if (!chain.some(parent => member(parent, 'catch')) || !chain.some(parent => member(parent, 'finally'))) return
    const extraArgList = extraArgs.length > 0 ? `,${extraArgs.map(arg => plan.text(arg)).join(',')}` : ''
    plan.replace(
      node,
      `(async (__cxSend,__cxNativeScope,__cxHost,__cxThread,__cxOptions,...__cxRest)=>{
      const __cxResume=globalThis.__cordisxNativeResumeInterrupted;
      if(__cxHost!=='local'||typeof __cxResume!=='function')
        return __cxSend(__cxNativeScope,__cxHost,__cxThread,__cxOptions,...__cxRest);
      if(globalThis.__cordisxNativeInterruptedResumeCarrierReady!==true){
        try{console.warn?.('[cordisx] interrupted resume carrier unavailable; passing through to native Codex')}catch{}
        return __cxSend(__cxNativeScope,__cxHost,__cxThread,__cxOptions,...__cxRest);
      }
      const __cxDecision=await __cxResume(__cxThread,__cxHost);
      const __cxToken=__cxDecision?.operationToken;
      if(__cxDecision?.allow!==true||__cxDecision.continuation!==void 0
        ||__cxDecision.queueAdmission!==void 0||__cxDecision.queueKind!==void 0
        ||(__cxToken!==void 0&&!${tokenValid})
        ||(__cxDecision.serviceTier!==void 0&&!['priority','default'].includes(__cxDecision.serviceTier)))
        throw new Error('Interrupted resume admission rejected');
      return __cxSend(__cxNativeScope,__cxHost,__cxThread,{...__cxOptions,
        ...(__cxToken===void 0?{}:{__cordisxOperationToken:__cxToken}),
        ...(__cxDecision.serviceTier===void 0?{}:{__cordisxServiceTier:__cxDecision.serviceTier})},...__cxRest);
    })((${plan.text(node.callee)}),${plan.text(scope)},${plan.text(host)},${plan.text(thread)},${
        plan.text(options)
      }${extraArgList})`,
    )
    plan.capabilities.push('interrupted-resume-submission')
    plan.claimCapability('interrupted-resume-submission', callback)
  })
}

/** Forward a user-owned grant through the native empty-turn owner, after its normal checks. */
export function interruptedResumeCarrier(plan: ResumePlan): void {
  for (const fn of plan.functions) {
    const input = fn.params?.[0]
    if (!fn.async || !has(input, ['conversationId', 'manager', 'options', 'resumeConversation', 'startTurn'])) continue
    const options = properties(input).get('options')
    const conversation = properties(input).get('conversationId')
    const start = properties(input).get('startTurn')
    if ([options, conversation, start].some(value => value?.type !== 'Identifier')) continue
    const operations = plan.nodes(fn.body, (node, parents) => {
      if (node.type !== 'ObjectExpression' || !has(node, ['context', 'request'])) return false
      const call = parents.at(-1)
      const request = properties(node).get('request')
      const context = properties(node).get('context')
      const fields = properties(request)
      return call?.type === 'CallExpression' && call.callee?.name === start!.name
        && has(context, ['writingBlockContextPrepared'])
        && has(request, ['threadId', 'turnTrigger', 'collaborationMode', 'input', 'additionalContext'])
        && fields.get('threadId')?.name === conversation!.name
        && member(fields.get('turnTrigger'), 'turnTrigger')
        && fields.get('turnTrigger')?.object.name === options!.name
        && member(fields.get('additionalContext'), 'additionalContext')
        && fields.get('additionalContext')?.object.name === options!.name
    })
    if (operations.length !== 1) continue
    const operation = operations[0]!
    plan.replace(
      operation,
      `((__cxOperation,__cxOptions)=>{
      const __cxToken=__cxOptions.__cordisxOperationToken;
      const __cxTier=__cxOptions.__cordisxServiceTier;
      if(__cxToken!==void 0&&(!${tokenValid}||__cxOptions.turnTrigger!==${JSON.stringify(trigger)}))
        throw new Error('Interrupted resume token invalid');
      if(__cxTier!==void 0&&!['priority','default'].includes(__cxTier))
        throw new Error('Interrupted resume service tier invalid');
      return {...__cxOperation,context:{...__cxOperation.context,
        ...(__cxTier===void 0?{}:{__cordisxServiceTier:__cxTier})},
        request:__cxToken===void 0?__cxOperation.request:{...__cxOperation.request,
          config:{...__cxOperation.request.config,'cordisx.operation_token':__cxToken}}};
    })(${plan.text(operation)},${options!.name})`,
    )
    plan.capabilities.push('interrupted-resume-carrier')
    plan.claimCapability('interrupted-resume-carrier', fn)
  }
}

interface RpcOptionsParam {
  readonly optionsName: string
  readonly onStartedName?: string
}

function extractRpcOptionsParam(param: SyntaxNode | undefined): RpcOptionsParam | undefined {
  if (!param) return undefined
  if (param.type === 'Identifier') return { optionsName: param.name }
  if (param.type !== 'ObjectPattern') return undefined
  let optionsName: string | undefined
  let onStartedName: string | undefined
  for (const property of param.properties as SyntaxNode[]) {
    if (property.type === 'RestElement') {
      if (optionsName !== undefined || property.argument?.type !== 'Identifier') return undefined
      optionsName = property.argument.name
      continue
    }
    if (property.type === 'Property' && !property.computed) {
      const key = property.key.type === 'Identifier' ? property.key.name : literal(property.key)
      if (key === 'onStarted') {
        const target = property.value?.type === 'AssignmentPattern' ? property.value.left : property.value
        if (onStartedName !== undefined || target?.type !== 'Identifier') return undefined
        onStartedName = target.name
      }
      // Accept additional destructured native properties as long as `...rest` forwards CordisX carriers.
      continue
    }
    return undefined
  }
  return optionsName ? { optionsName, ...(onStartedName ? { onStartedName } : {}) } : undefined
}

/** Main-process RPC ignores renderer-only empty-turn options. Carry an admitted
 * resume through its supported startTurn operation without altering permissions. */
export function interruptedResumeRpcDispatch(plan: ResumePlan): void {
  for (const fn of plan.functions) {
    if (
      !fn.async || fn.params.length < 4
      || fn.params.slice(0, 3).some((p: SyntaxNode) => p.type !== 'Identifier')
    ) continue
    const [, host, thread] = fn.params
    const optionsParam = extractRpcOptionsParam(fn.params[3])
    if (!optionsParam) continue
    const { optionsName, onStartedName } = optionsParam
    const calls = plan.nodes(fn.body, node =>
      node.type === 'CallExpression'
      && member(node.callee, 'startEmptyTurn')
      && (onStartedName !== undefined
        ? (node.arguments.length >= 3
          && node.arguments[2]?.type === 'Identifier'
          && node.arguments[2].name === onStartedName)
        : node.arguments.length >= 2)
      && node.arguments[0]?.name === thread.name
      && has(node.arguments[1], ['writingBlockContextPrepared', 'additionalContext'])
      && node.arguments[1].properties.some((p: SyntaxNode) =>
        p.type === 'SpreadElement'
        && p.argument?.name === optionsName
      ))
    if (calls.length !== 1) continue
    const call = calls[0]!, manager = call.callee.object
    if (manager.type !== 'Identifier') continue
    const reads = plan.nodes(fn.body, node =>
      node.type === 'CallExpression'
      && member(node.callee, 'getFollowUpContext') && node.callee.object?.name === manager.name
      && node.arguments[0]?.name === thread.name
      && (literal(node.arguments[1]) === true || node.arguments[1]?.type === 'UnaryExpression'
          && node.arguments[1].operator === '!' && literal(node.arguments[1].argument) === 0))
    if (reads.length !== 1 || reads[0]!.start >= call.start) continue
    const extraStart = onStartedName !== undefined ? 3 : 2
    const extraArgs = (call.arguments.slice(extraStart) as SyntaxNode[]).map(arg => plan.text(arg))
    const passThroughCall = onStartedName !== undefined
      ? '__cxManager.startEmptyTurn(__cxThread,__cxOptions,__cxOnStarted,...__cxExtra)'
      : '__cxManager.startEmptyTurn(__cxThread,__cxOptions,...__cxExtra)'
    const onStartedArg = onStartedName !== undefined ? `,${plan.text(call.arguments[2])}` : ',void 0'
    const extraArgList = extraArgs.length > 0 ? `,${extraArgs.join(',')}` : ''
    plan.replace(
      call,
      `(async (__cxManager,__cxThread,__cxOptions,__cxHost,__cxOnStarted,...__cxExtra)=>{
      const __cxToken=__cxOptions.__cordisxOperationToken;
      if(__cxToken===void 0)return ${passThroughCall};
      const __cxTier=__cxOptions.__cordisxServiceTier;
      if(!${tokenValid}||__cxHost!=='local'||__cxOptions.turnTrigger!==${JSON.stringify(trigger)}
        ||typeof __cxManager.startTurn!=='function'
        ||(__cxTier!==void 0&&!['priority','default'].includes(__cxTier))
        ||(__cxOptions.continuationInput!==void 0&&(!Array.isArray(__cxOptions.continuationInput)
          ||__cxOptions.continuationInput.length!==0)))
        throw new Error('Interrupted resume RPC admission invalid');
      const __cxResult=await __cxManager.startTurn(__cxThread,{
        context:{writingBlockContextPrepared:__cxOptions.writingBlockContextPrepared,
          ...(__cxTier===void 0?{}:{__cordisxServiceTier:__cxTier})},
        request:{threadId:__cxThread,input:[],turnTrigger:__cxOptions.turnTrigger,
          collaborationMode:__cxOptions.collaborationMode,additionalContext:__cxOptions.additionalContext,
          ...(__cxTier===void 0?{}:{serviceTier:__cxTier==='priority'?'priority':null}),
          config:{'cordisx.operation_token':__cxToken},
          responsesapiClientMetadata:{'cordisx.operation_token':__cxToken}}});
      if(typeof __cxOnStarted==='function'&&__cxResult?.turn?.id!=null){
        try{
          const __cxDisposable=__cxOnStarted(__cxResult.turn.id);
          const __cxDispose=Symbol.dispose??Symbol.for('Symbol.dispose');
          if(__cxDisposable!=null&&typeof __cxDisposable[__cxDispose]==='function')
            __cxDisposable[__cxDispose]();
        }catch{}
      }
      return __cxResult;
    })(${plan.text(manager)},${plan.text(thread)},${plan.text(call.arguments[1])},${
        plan.text(host)
      }${onStartedArg}${extraArgList})`,
    )
    plan.capabilities.push('interrupted-resume-rpc-dispatch')
    plan.claimCapability('interrupted-resume-rpc-dispatch', fn)
  }
}
