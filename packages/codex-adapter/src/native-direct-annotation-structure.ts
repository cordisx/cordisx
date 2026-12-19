import { literal, properties, type SyntaxNode } from './native-source-structure.js'

interface DirectAnnotationPlan {
  readonly functions: readonly SyntaxNode[]
  readonly capabilities: string[]
  text(node: SyntaxNode): string
  nodes(root: SyntaxNode, predicate: (node: SyntaxNode, parents: readonly SyntaxNode[]) => boolean): SyntaxNode[]
  replace(node: SyntaxNode, text: string): void
  claimCapability(capability: string, fn: SyntaxNode): void
}

const fields = (node: SyntaxNode | undefined, names: readonly string[]) =>
  names.every(name => properties(node).has(name))

/** Admit direct response annotations through the same owned existing-thread Send. */
export function directAnnotationSubmission(
  plan: DirectAnnotationPlan,
  metadataFor?: (fn: SyntaxNode) => string | undefined,
): void {
  for (const fn of plan.functions) {
    const input = fn.params?.[0]
    if (
      !fn.async || fn.body?.type !== 'BlockStatement'
      || !fields(input, ['message', 'isCurrent', 'submitTarget', 'onSubmitError', 'onBeforeSubmit', 'onAfterSubmit'])
      || !plan.nodes(fn.body, node => literal(node) === 'response-text-annotation-direct-submit').length
    ) continue
    const message = properties(input).get('message')
    const current = properties(input).get('isCurrent')
    const target = properties(input).get('submitTarget')
    if ([message, current, target].some(value => value?.type !== 'Identifier')) continue
    const requests = plan.nodes(
      fn.body,
      node =>
        node.type === 'ObjectExpression' && fields(node, ['localContext', 'target', 'text'])
        && properties(node).get('target')?.type === 'Identifier'
        && properties(node).get('target')?.name === target!.name
        && properties(node).get('localContext')?.type === 'Identifier',
    )
    if (requests.length !== 1) continue
    const request = requests[0]!
    const metadata = metadataFor?.(fn)
    plan.replace(
      request,
      `await (async __cxDirect=>{
      if(${message!.name}?.type!=='response-text-annotation-direct-submit'||__cxDirect?.target?.type!=='local'
        ||typeof globalThis.__cordisxNativeSubmitHook!=='function')return __cxDirect;
      if(typeof globalThis.__cordisxNativeSubmissionAuthority?.snapshot!=='function'){
        try{console.warn?.('[cordisx] direct annotation authority unavailable; passing through to native Codex')}catch{}
        return __cxDirect;
      }
      const __cxSnapshot=globalThis.__cordisxNativeSubmissionAuthority?.snapshot?.();
      const __cxScope=__cxSnapshot?.scope,__cxThread=__cxScope?.threadId;
      const __cxTarget=__cxScope?.targetId,__cxComposer=__cxScope?.composerId;
      const __cxRenderer=__cxScope?.rendererGeneration,__cxNavigation=__cxScope?.navigationGeneration;
      const __cxMessageId=${message!.name}?.annotation?.anchor?.messageId;
      const __cxBusy=__cxSnapshot?.idle===false;
      if((__cxSnapshot?.idle!==true&&!__cxBusy)||typeof __cxThread!=='string'||!__cxThread
        ||typeof __cxMessageId!=='string'||!__cxMessageId
        ||!Array.from(document.querySelectorAll('[data-response-annotation-target]')).some(__cxElement=>
          __cxElement.getAttribute('data-response-annotation-conversation')===__cxThread
          &&__cxElement.getAttribute('data-response-annotation-target')===__cxMessageId))
        throw new Error('Direct response annotation unavailable');
      const __cxDecision=await globalThis.__cordisxNativeSubmitHook({target:'local',thread:__cxThread,
        response:__cxBusy,followUp:'local',followUpThread:__cxThread,defaultAction:'steer',edit:null,
        promptOverride:false,continuationAvailable:false,...(__cxBusy?{explicitAction:'steer',
          queueText:__cxDirect.text,queueMetadata:${metadata ?? 'void 0'}}:{})});
      const __cxLive=globalThis.__cordisxNativeSubmissionAuthority?.snapshot?.();
      if(__cxDecision?.allow!==true||__cxDecision.continuation!==void 0
        ||__cxLive?.scope?.threadId!==__cxThread||__cxLive?.scope?.targetId!==__cxTarget
        ||__cxLive?.scope?.composerId!==__cxComposer
        ||__cxLive?.scope?.rendererGeneration!==__cxRenderer
        ||__cxLive?.scope?.navigationGeneration!==__cxNavigation
        ||(__cxBusy&&__cxLive?.idle!==false)
        ||${current!.name}?.()===false||${message!.name}.isCurrent?.()!==true)
        throw new Error('Direct response annotation admission rejected');
      if(__cxBusy){
        const __cxAdmission=__cxDecision.queueAdmission;
        if(__cxAdmission===void 0&&__cxDecision.queueKind===void 0&&__cxDecision.operationToken===void 0)
          return __cxDirect;
        if(${metadata === undefined}||__cxDecision.operationToken!==void 0
          ||__cxDecision.queueKind!=='steer'||typeof __cxAdmission!=='string'||__cxAdmission.length<16
          ||__cxAdmission.length>256||/[\\0\\r\\n]/u.test(__cxAdmission))
          throw new Error('Direct response annotation admission invalid');
        return {...__cxDirect,localContext:{...__cxDirect.localContext,
          __cordisxQueueAdmission:__cxAdmission,__cordisxQueueKind:'steer'}};
      }
      const __cxToken=__cxDecision.operationToken;
      if(__cxToken!==void 0&&(typeof __cxToken!=='string'||__cxToken.length<16||__cxToken.length>256
        ||/[\\0\\r\\n]/u.test(__cxToken)))throw new Error('Direct response annotation admission invalid');
      return __cxToken===void 0?__cxDirect:{...__cxDirect,localContext:{...__cxDirect.localContext,
        __cordisxOperationToken:__cxToken}};
    })(${plan.text(request)})`,
    )
    plan.capabilities.push('direct-annotation-submission')
    plan.claimCapability('direct-annotation-submission', fn)
  }
}
