import { member, properties, type SyntaxNode } from './native-source-structure.js'

interface EditPlan {
  readonly functions: readonly SyntaxNode[]
  readonly capabilities: string[]
  text(node: SyntaxNode): string
  nodes(root: SyntaxNode, predicate: (node: SyntaxNode, parents: readonly SyntaxNode[]) => boolean): SyntaxNode[]
  replace(node: SyntaxNode, text: string): void
  claimCapability(capability: string, fn: SyntaxNode): void
}

/** The audited RPC owner edits destructively. Let the Host preflight before
 * entering it, preserving the native follow-up/permission/disposal lifecycle. */
export function editLastUserTurnSubmission(plan: EditPlan): void {
  for (const fn of plan.functions) {
    if (
      !fn.async || fn.params.length < 4
      || fn.params.slice(0, 4).some((p: SyntaxNode) => p.type !== 'Identifier')
    ) continue
    const [scope, host, thread, options] = fn.params
    const calls = plan.nodes(fn.body, node => {
      if (
        node.type !== 'CallExpression' || !member(node.callee, 'editLastUserTurn')
        || node.arguments.length < 2 || node.arguments[0]?.name !== thread.name
      ) return false
      const argument = node.arguments[1]
      const fields = properties(argument)
      return argument?.type === 'ObjectExpression'
        && ['clientUserMessageId', 'writingBlockContextPrepared', 'additionalContext'].every(key => fields.has(key))
        && argument.properties.some((p: SyntaxNode) => p.type === 'SpreadElement' && p.argument?.name === options.name)
    })
    if (calls.length !== 1) continue
    const call = calls[0]!, manager = call.callee.object
    if (manager.type !== 'Identifier') continue
    const reads = plan.nodes(fn.body, node =>
      node.type === 'CallExpression'
      && member(node.callee, 'getFollowUpContext') && node.callee.object?.name === manager.name
      && node.arguments[0]?.name === thread.name && node.start < call.start)
    if (reads.length !== 1) continue
    const extraArgs = (call.arguments.slice(2) as SyntaxNode[]).map(arg => plan.text(arg))
    const extraArgList = extraArgs.length > 0 ? `,${extraArgs.join(',')}` : ''
    plan.replace(
      call,
      `(async (__cxManager,__cxScope,__cxHost,__cxThread,__cxOptions,...__cxRest)=>{
      const __cxEdit=globalThis.__cordisxNativeEditLastUserTurn;
      if(__cxHost!=='local') return __cxManager.editLastUserTurn(__cxThread,__cxOptions,...__cxRest);
      if(typeof __cxEdit!=='function'){
        try{console.warn?.('[cordisx] edit owner unavailable; passing through to native Codex')}catch{}
        return __cxManager.editLastUserTurn(__cxThread,__cxOptions,...__cxRest);
      }
      return __cxEdit({scope:__cxScope,hostId:__cxHost,threadId:__cxThread,options:__cxOptions,manager:__cxManager},
        ()=>__cxManager.editLastUserTurn(__cxThread,__cxOptions,...__cxRest));
    })(${plan.text(manager)},${plan.text(scope)},${plan.text(host)},${plan.text(thread)},${
        plan.text(call.arguments[1])
      }${extraArgList})`,
    )
    plan.capabilities.push('edit-last-user-turn-submission')
    plan.claimCapability('edit-last-user-turn-submission', fn)
  }
}
