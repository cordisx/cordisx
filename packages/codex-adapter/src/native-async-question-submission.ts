import { literal, properties, type SyntaxNode, visitSyntax } from './native-source-structure.js'

interface QuestionPlan {
  readonly ast: SyntaxNode
  readonly capabilities: string[]
  text(node: SyntaxNode): string
  replace(node: SyntaxNode, text: string): void
  claimCapability(capability: string, fn: SyntaxNode): void
}

/** Admit the native question-card reply before its normal local submission. */
export function asyncQuestionSubmission(
  plan: QuestionPlan,
  metadataReader: (fn: SyntaxNode) => string | undefined,
): void {
  const matches: { request: SyntaxNode; callback: SyntaxNode }[] = []
  visitSyntax(plan.ast, (node, parents) => {
    if (node.type !== 'CallExpression' || node.arguments.length < 2) return
    const request = node.arguments[0]
    const fields = properties(request)
    if (
      request?.type !== 'ObjectExpression'
      || literal(fields.get('turnTrigger')) !== 'send_user_message_async_question'
      || ![
        'scope',
        'hostId',
        'managerHostId',
        'targetConversationId',
        'context',
        'restoreMessage',
        'isSubmissionCurrent',
      ].every(name => fields.has(name))
      || literal(properties(node.arguments[1]).get('queueModeOverride')) !== 'send-now'
    ) return
    const callback = parents.findLast(parent =>
      /^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(parent.type)
    )
    if (!callback?.async || callback.generator) return
    matches.push({ request, callback })
  })
  // Optional on Desktop versions without this native question-card flow.
  if (matches.length !== 1) return
  const { request, callback } = matches[0]!
  const reader = metadataReader(callback)
  plan.replace(
    request,
    `await (async __cxRequest=>{
    if(typeof globalThis.__cordisxNativeSubmitHook!=='function')return __cxRequest;
    if(__cxRequest.hostId!=='local'||__cxRequest.managerHostId!=='local')return __cxRequest;
    if(typeof globalThis.__cordisxNativeSubmissionAuthority?.snapshotQuestion!=='function'){
      try{console.warn?.('[cordisx] question reply authority unavailable; passing through to native Codex')}catch{}
      return __cxRequest;
    }
    const __cxThread=__cxRequest.targetConversationId;
    const __cxSnapshot=await globalThis.__cordisxNativeSubmissionAuthority?.snapshotQuestion?.(__cxThread);
    const __cxScope=__cxSnapshot?.scope;
    const __cxCurrent=__cxRequest.isSubmissionCurrent;
    const __cxContext=__cxRequest.context,__cxRestore=__cxRequest.restoreMessage;
    const __cxBusy=__cxSnapshot?.idle===false;
    if((__cxSnapshot?.idle!==true&&!__cxBusy)||typeof __cxThread!=='string'||!__cxThread
      ||__cxScope?.threadId!==__cxThread||typeof __cxCurrent!=='function'||__cxCurrent()!==true
      ||!__cxContext||typeof __cxContext.prompt!=='string'||!__cxRestore?.context)
      throw new Error('Question reply unavailable');
    const __cxDecision=await globalThis.__cordisxNativeSubmitHook({target:'local',thread:__cxThread,
      response:__cxBusy,followUp:'local',followUpThread:__cxThread,defaultAction:'steer',edit:null,
      promptOverride:false,continuationAvailable:false,questionReply:true,...(__cxBusy?{explicitAction:'steer',
        queueText:__cxContext.prompt,queueMetadata:${
      reader ? `${reader}(__cxRequest.scope,__cxRequest.managerHostId)` : 'void 0'
    }}:{})});
    const __cxLive=globalThis.__cordisxNativeSubmissionAuthority?.snapshot?.();
    if(__cxDecision?.allow!==true||__cxDecision.continuation!==void 0||__cxCurrent()!==true
      ||__cxLive?.scope?.threadId!==__cxThread||__cxLive?.scope?.targetId!==__cxScope.targetId
      ||__cxLive?.scope?.composerId!==__cxScope.composerId
      ||__cxLive?.scope?.rendererGeneration!==__cxScope.rendererGeneration
      ||__cxLive?.scope?.navigationGeneration!==__cxScope.navigationGeneration
      ||(__cxBusy&&__cxLive?.idle!==false)||(!__cxBusy&&__cxLive?.idle!==true))
      throw new Error('Question reply admission rejected');
    let __cxCarrier={};
    if(__cxBusy){
      const __cxAdmission=__cxDecision.queueAdmission;
      if(__cxAdmission===void 0&&__cxDecision.queueKind===void 0&&__cxDecision.operationToken===void 0)
        return __cxRequest;
      if(${reader === undefined}||__cxDecision.operationToken!==void 0||__cxDecision.queueKind!=='steer'
        ||typeof __cxAdmission!=='string'||__cxAdmission.length<16||__cxAdmission.length>256
        ||/[\\0\\r\\n]/u.test(__cxAdmission))throw new Error('Question reply admission invalid');
      __cxCarrier={__cordisxQueueAdmission:__cxAdmission,__cordisxQueueKind:'steer'};
    }else{
      const __cxToken=__cxDecision.operationToken;
      if(__cxToken!==void 0&&(typeof __cxToken!=='string'||__cxToken.length<16||__cxToken.length>256
        ||/[\\0\\r\\n]/u.test(__cxToken)))throw new Error('Question reply admission invalid');
      if(__cxToken!==void 0)__cxCarrier={__cordisxOperationToken:__cxToken};
    }
    return {...__cxRequest,context:{...__cxContext,...__cxCarrier},
      restoreMessage:{...__cxRestore,context:{...__cxRestore.context,...__cxCarrier}}};
  })(${plan.text(request)})`,
  )
  plan.capabilities.push('async-question-submission')
  plan.claimCapability('async-question-submission', callback)
}
