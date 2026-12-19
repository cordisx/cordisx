import { member, properties, type SyntaxNode, visitSyntax } from './native-source-structure.js'

interface QueuePlan {
  readonly ast: SyntaxNode
  readonly capabilities: string[]
  readonly owners: ReadonlyMap<SyntaxNode, string>
  text(node: SyntaxNode): string
  insert(at: number, text: string): void
  replace(node: SyntaxNode, text: string): void
  claimCapability(capability: string, fn: SyntaxNode): void
}

/** Observe the audited native row button without treating the observation as authority. */
export function queueRetryButtonObservation(plan: QueuePlan): void {
  const matches: { callback: SyntaxNode; event: string }[] = []
  visitSyntax(plan.ast, (node, parents) => {
    if (node.type !== 'Property' || node.computed || node.key?.name !== 'onClick') return
    const callback = node.value
    if (
      (callback?.type !== 'ArrowFunctionExpression' && callback?.type !== 'FunctionExpression')
      || callback.params.length < 1
      || callback.params[0]?.type !== 'Identifier' || callback.body?.type !== 'BlockStatement'
    ) return
    const event = callback.params[0].name
    const calls: SyntaxNode[] = []
    visitSyntax(callback.body, child => {
      if (child.type === 'CallExpression') calls.push(child)
    })
    const stop = calls.find(call =>
      member(call.callee, 'stopPropagation') && call.callee.object?.name === event && call.arguments.length === 0
    )
    const send = calls.find(call =>
      call.callee?.type === 'Identifier' && call.arguments.length >= 1 && call.arguments[0]?.type === 'Identifier'
    )
    if (!stop || !send) return
    const owner = parents.findLast(parent =>
      /^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(parent.type)
    )
    if (!owner || owner.params?.length < 1 || owner.body?.type !== 'BlockStatement') {
      return
    }
    const matchesOwnerPattern = (pattern: SyntaxNode | undefined): boolean => {
      if (pattern?.type !== 'ObjectPattern') return false
      const fields = properties(pattern)
      return fields.get('onSendNowMessage')?.name === send.callee.name
        && fields.get('messageId')?.name === send.arguments[0].name
        && fields.has('isSendNowDisabled') && fields.has('canSendNow')
    }
    const directBinding = matchesOwnerPattern(owner.params[0])
    const declarations = owner.body.body.flatMap((statement: SyntaxNode) =>
      statement.type === 'VariableDeclaration' ? statement.declarations : []
    )
    const binding = directBinding
      || (owner.params[0]?.type === 'Identifier'
        && declarations.some((declaration: SyntaxNode) =>
          declaration.init?.name === owner.params[0].name && matchesOwnerPattern(declaration.id)
        ))
    if (binding) matches.push({ callback, event })
  })
  if (matches.length !== 1) return
  const { callback, event } = matches[0]!
  plan.insert(
    callback.body.start + 1,
    `try{if(typeof globalThis.__cordisxNativeQueueRetryButton==='function')
      globalThis.__cordisxNativeQueueRetryButton(${event}?.isTrusted===true)}catch{}`,
  )
  plan.capabilities.push('queue-retry-button-observation')
  plan.claimCapability('queue-retry-button-observation', callback)
}

/**
 * Bind a queued Send only after the native composer has chosen its final row ID.
 * The optional hook is used only when the composer already obtained a queued
 * admission. Normal native sends and providers stay on their original path.
 */
export function queueLocalSubmission(plan: QueuePlan): void {
  const matches: { argument: SyntaxNode; callback: SyntaxNode; shape: 'explicit' | 'prepared' }[] = []
  let ambiguous = false
  visitSyntax(plan.ast, (node, parents) => {
    if (node.type !== 'CallExpression' || !member(node.callee, 'sendMessage')) return
    const argument = node.arguments[0]
    const request = properties(argument)
    const message = request.get('message')
    if (!request.has('conversationId') || message?.type !== 'ObjectExpression') return
    const fields = properties(message)
    const explicit = ['id', 'text', 'context', 'responsesapiClientMetadata', 'threadAccess', 'createdAt']
      .every(key => fields.has(key))
    // Newer Desktop prepares a complete message first, then spreads it into
    // the coordinator request while replacing its context and text.
    const prepared = ['requiresExistingOwner', 'text', 'context'].every(key => fields.has(key))
      && message.properties.some((property: SyntaxNode) => property.type === 'SpreadElement')
      && request.has('acceptLocally') && request.has('options')
    if (explicit && prepared) {
      ambiguous = true
      return
    }
    if (!explicit && !prepared) return
    const callback = parents.findLast(parent =>
      /^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(parent.type)
    )
    if (
      (callback?.type !== 'ArrowFunctionExpression' && callback?.type !== 'FunctionExpression')
      || callback.generator || callback.params.length < 1
    ) return
    matches.push({ argument, callback, shape: explicit ? 'explicit' : 'prepared' })
  })
  if (matches.length === 0 || ambiguous) return
  // This is an optional capability. An unsupported native build must retain
  // ordinary Send while queued remote requests remain fenced.
  if (matches.length > 2 || new Set(matches.map(match => match.shape)).size !== matches.length) return
  if (matches.length === 2) {
    const [a, b] = matches
    if (a!.callback.start < b!.callback.end && b!.callback.start < a!.callback.end) return
    const first = plan.owners.get(a!.callback), second = plan.owners.get(b!.callback)
    if ((first !== undefined || second !== undefined) && (!first || !second || first === second)) return
  }
  for (const { argument, callback } of matches) {
    if (!callback.async) plan.insert(callback.start, 'async ')
    plan.replace(
      argument,
      `await (async __cxQueueRequest=>{
      const __cxMessage=__cxQueueRequest?.message;
      const __cxAdmission=__cxMessage?.context?.__cordisxQueueAdmission;
      const __cxKind=__cxMessage?.context?.__cordisxQueueKind;
      if(__cxAdmission===void 0)return __cxQueueRequest;
      if(!['queue','steer'].includes(__cxKind))throw new Error('Queue kind unavailable');
      if(typeof globalThis.__cordisxNativeQueueBind!=='function')throw new Error('Queue admission unavailable');
      const __cxPrompt=__cxMessage?.context?.prompt;
      const __cxDirect=__cxPrompt===''&&__cxMessage?.context?.turnTrigger==='response_text_annotation'&&__cxMessage?.context?.preserveComposerDraft===true;
      const __cxTicket=await globalThis.__cordisxNativeQueueBind({
        threadId:__cxQueueRequest.conversationId,queueId:__cxMessage.id,
        text:typeof __cxPrompt==='string'&&!__cxDirect?__cxPrompt:__cxMessage.text,context:__cxMessage.context,metadata:__cxMessage.responsesapiClientMetadata,admission:__cxAdmission,
        cwd:__cxMessage.cwd,options:__cxQueueRequest.options,submissionOptions:__cxMessage.submissionOptions
      });
      if(typeof __cxTicket!=='string'||__cxTicket.length<16||__cxTicket.length>256||/[\\0\\r\\n]/u.test(__cxTicket))
        throw new Error('Queue admission rejected');
      const {__cordisxQueueAdmission:__cxUnused,__cordisxQueueKind:__cxUnusedKind,...__cxContext}=__cxMessage.context;
      return {...__cxQueueRequest,message:{...__cxMessage,
        context:{...__cxContext,...(__cxKind==='queue'?{requiresLocalPreparation:true}:{})},
        responsesapiClientMetadata:{...__cxMessage.responsesapiClientMetadata,'cordisx.queue_intent':__cxTicket}}};
    })(${plan.text(argument)})`,
    )
  }
  plan.capabilities.push('queue-local-submission')
  plan.claimCapability('queue-local-submission', matches[0]!.callback)
}

/** Rebind an existing queue row when the user explicitly chooses Send now. */
export function queueSendNowSubmission(plan: QueuePlan): void {
  const matches: { callback: SyntaxNode; thread?: string; row?: string; action?: SyntaxNode }[] = []
  visitSyntax(plan.ast, (node, parents) => {
    if (node.type !== 'CallExpression' || !member(node.callee, 'sendQueuedMessageNow')) return
    const callback = node.arguments[3]
    if (
      (callback?.type !== 'ArrowFunctionExpression' && callback?.type !== 'FunctionExpression')
      || !callback.async || callback.body?.type !== 'BlockStatement'
      || callback.params.length < 2 || callback.params.slice(0, 2).some((param: SyntaxNode) =>
        param.type !== 'Identifier'
      )
    ) {
      return
    }
    const text = plan.text(callback.body)
    if (!text.includes('message') || !text.includes('context') || !text.includes('queued')) return
    // Newer Desktop's explicitly selected queue action passes both the
    // conversation and row identity to the native queue manager. Keep the
    // compatibility path limited to that action, not arbitrary queue replay.
    const thread = node.arguments[0]
    const row = node.arguments[1]
    const action = parents.findLast(parent =>
      parent.type === 'Property' && !parent.computed && parent.key?.name === 'start'
    )
    const actions = parents.findLast(parent =>
      parent.type === 'Property' && !parent.computed && parent.key?.name === 'actions'
    )
    const owner = parents.findLast(parent =>
      /^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(parent.type)
    )
    const fields = owner?.params?.[0]?.type === 'ObjectPattern' ? properties(owner.params[0]) : new Map()
    const conversation = fields.get('conversationId')
    const explicit = action && actions && thread?.type === 'Identifier'
      && row?.type === 'MemberExpression' && !row.computed && row.property?.name === 'id'
      && row.object?.type === 'Identifier' && owner !== undefined && (owner.params?.length ?? 0) >= 3
      && owner.params[2]?.type === 'Identifier' && owner.params[2].name === row.object.name
      && conversation?.type === 'Identifier' && conversation.name === thread.name
      && ['scope', 'executionHostId', 'submission'].every(key => fields.has(key))
    matches.push({ callback, ...(explicit ? { thread: thread.name, row: row.object.name, action } : {}) })
  })
  if (matches.length !== 1) return
  const { callback, thread, row, action } = matches[0]!
  const request = callback.params[0].name
  const mode = callback.params[1].name
  if (thread && row) {
    // Desktop can reuse the outer thread/row variable names for callback
    // parameters or locals. Capture the values in the owning action's scope.
    const body = plan.text(callback)
    if (/\b(?:__cxActionThread|__cxActionRow)\b/u.test(body)) return
    plan.insert(callback.start, '((__cxActionThread,__cxActionRow)=>')
    plan.insert(callback.end, `)(${thread},${row})`)
  }
  plan.insert(
    callback.body.start + 1,
    `${
      thread && row
        ? `const __cxRelease=typeof globalThis.__cordisxNativeQueueRetryAcquire==='function'
      ?globalThis.__cordisxNativeQueueRetryAcquire(__cxActionThread,__cxActionRow?.id):void 0;
    try{`
        : ''
    }if((${mode}==='steer'${
      thread && row ? `||${mode}==='start'` : ''
    })&&${request}?.message?.responsesapiClientMetadata?.['cordisx.queue_intent']!==void 0){
    if(typeof globalThis.__cordisxNativeQueuePromote!=='function')throw new Error('Queue promotion unavailable');
    ${request}=await globalThis.__cordisxNativeQueuePromote(${request},${mode}${
      thread && row ? ',__cxActionThread,__cxActionRow?.id' : ''
    });
  }${
      thread && row
        ? `else if((${mode}==='start'||${mode}==='steer')
    &&${request}?.message?.responsesapiClientMetadata?.['cordisx.queue_intent']===void 0
    &&typeof globalThis.__cordisxNativeQueueRetry==='function'){
    ${request}=await globalThis.__cordisxNativeQueueRetry(${request},${mode},__cxActionThread,__cxActionRow?.id);
  }`
        : ''
    }`,
  )
  if (thread && row) plan.insert(callback.body.end - 1, '}finally{__cxRelease?.()}')
  // Observe only the already-proved native action's two pre-dispatch
  // availability checks. Missing rows otherwise return without a signal.
  const entry = action?.value
  const declaration = entry?.type === 'ArrowFunctionExpression' && entry.params.length === 1
      && entry.params[0]?.type === 'Identifier' && entry.body?.type === 'BlockStatement'
    ? entry.body.body[0]
    : undefined
  const local = declaration?.type === 'VariableDeclaration' && declaration.declarations.length === 1
    ? declaration.declarations[0]
    : undefined
  const lookup = local?.init
  const source = entry?.params?.[0]?.name
  const check = entry?.body?.body?.[1]?.expression?.left
  const threadCheck = check?.type === 'LogicalExpression' && check.operator === '&&' ? check.left : undefined
  const rowCheck = check?.right
  if (
    local?.id?.type === 'Identifier' && lookup?.type === 'CallExpression' && lookup.arguments.length === 1
    && member(lookup.arguments[0], 'messageId') && lookup.arguments[0].object?.name === source
    && threadCheck?.type === 'BinaryExpression' && threadCheck.operator === '!='
    && threadCheck.left?.type === 'Literal' && threadCheck.left.value === null
    && threadCheck.right?.type === 'Identifier'
    && rowCheck?.type === 'BinaryExpression' && rowCheck.operator === '!='
    && rowCheck.left?.type === 'Literal' && rowCheck.left.value === null && rowCheck.right?.name === local.id.name
  ) {
    plan.insert(
      declaration.end,
      `;try{if(typeof globalThis.__cordisxNativeQueueRetryAction==='function')
        globalThis.__cordisxNativeQueueRetryAction(${source}?.conversationId,${threadCheck.right.name}!=null,${local.id.name}!=null)}catch{}`,
    )
  }
  plan.capabilities.push('queue-send-now')
  plan.claimCapability('queue-send-now', callback)
}
