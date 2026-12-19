import { createHash } from 'node:crypto'
import type { DegradedAdapterCapability, NativeResourceTransform } from './contracts.js'
import { modelReasoningEfforts } from './reasoning.js'
import { resolveNativeVariable } from './native-source-bindings.js'
import { assertPreparedOperationOrigin } from './native-prepared-operation.js'
import { indirectTurnDispatch } from './native-indirect-turn-dispatch.js'
import { nativeLazyRequestSource, resolveNativeLazyWireRequest } from './native-lazy-wire-request.js'
import { nativeModuleFactories } from './native-chunk-structure.js'
import { continuationComposerSend, continuationLocalSend } from './native-provider-continuation-structure.js'
import {
  queueLocalSubmission,
  queueRetryButtonObservation,
  queueSendNowSubmission,
} from './native-queue-submission-structure.js'
import { directAnnotationSubmission } from './native-direct-annotation-structure.js'
import { asyncQuestionSubmission } from './native-async-question-submission.js'
import {
  interruptedResumeCarrier,
  interruptedResumeRpcDispatch,
  interruptedResumeSubmission,
} from './native-interrupted-resume-structure.js'
import { editLastUserTurnSubmission } from './native-edit-submission-structure.js'
import { nativeQueueMetadataFactory } from './native-queue-metadata-structure.js'
import {
  applySourceEdits,
  literal,
  member,
  one,
  parseNativeSource,
  properties,
  type SourceEdit,
  type SyntaxNode,
  visitSyntax,
} from './native-source-structure.js'

export interface NativeScriptResource {
  readonly url: string
  readonly source: string
}
export interface NativeSubmissionTransformAnalysis {
  readonly transforms: readonly NativeResourceTransform[]
  readonly syntaxByResource: ReadonlyMap<NativeScriptResource, SyntaxNode>
  readonly degraded: readonly DegradedAdapterCapability[]
}
const TOKEN = 'cordisx.operation_token'
const carrier = '__cordisxOperationToken'
const reasoningCarrier = '__cordisxReasoningEffort'
const decision = '__cordisxAdmissionDecision'
const tier = 'globalThis.__cordisxNativeServiceTierOverride'
const hash = (source: string): string => createHash('sha256').update(source).digest('hex')
const valid = (value: string): string =>
  `(typeof ${value}==='string'&&${value}.length>=16&&${value}.length<=256&&!/[\\0\\r\\n]/u.test(${value})?${value}:void 0)`
const config = (value: string, base = 'void 0'): string =>
  `(${value}===void 0?${base}:{...${base},${JSON.stringify(TOKEN)}:${value}})`
const isFunction = (node: SyntaxNode | undefined | null): boolean =>
  /^(?:FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(node?.type ?? '')
const has = (node: SyntaxNode | undefined, keys: readonly string[]): boolean =>
  keys.every(key => properties(node).has(key))
const uniqueBinding = (plan: ResourcePlan, root: SyntaxNode, base: string): string => {
  const names = new Set(plan.nodes(root, node => node.type === 'Identifier').map(node => node.name))
  let binding = base
  for (let suffix = 2; names.has(binding); suffix++) binding = `${base}${suffix}`
  return binding
}

/** Parameter destructuring and a local destructuring of that parameter have the same authority. */
function inputPattern(plan: ResourcePlan, fn: SyntaxNode, keys: readonly string[]): SyntaxNode | undefined {
  const parameter = fn.params[0]?.type === 'AssignmentPattern' ? fn.params[0].left : fn.params[0]
  if (has(parameter, keys)) return parameter
  if (parameter?.type !== 'Identifier') return undefined
  const patterns = (plan.declarations.get(fn) ?? []).filter(declaration =>
    declaration.init?.type === 'Identifier' && declaration.init.name === parameter.name && has(declaration.id, keys)
  )
  if (patterns.length === 0) return undefined
  return one(patterns, 'submission-input').id
}

class ResourcePlan {
  readonly ast: SyntaxNode
  readonly edits: SourceEdit[] = []
  readonly capabilities: string[] = []
  readonly functions: SyntaxNode[] = []
  readonly declarations = new Map<SyntaxNode, SyntaxNode[]>()
  readonly owners = new Map<SyntaxNode, string>()
  readonly factoriesByFunction = new Map<SyntaxNode, SyntaxNode>()
  readonly metadataReaders = new Map<SyntaxNode, string>()
  readonly capabilityOwners = new Map<string, string>()
  constructor(readonly resource: NativeScriptResource) {
    this.ast = parseNativeSource(resource.source)
    const factories = nativeModuleFactories(this.ast)
    visitSyntax(this.ast, (node, parents) => {
      if (isFunction(node)) {
        this.functions.push(node)
        const factory = parents.find(parent => factories.has(parent))
        if (factory) {
          this.owners.set(node, factories.get(factory)!)
          this.factoriesByFunction.set(node, factory)
        }
      }
      if (node.type !== 'VariableDeclarator') return
      const fn = parents.findLast(isFunction)
      if (!fn) return
      const entries = this.declarations.get(fn) ?? []
      entries.push(node)
      this.declarations.set(fn, entries)
    })
  }

  claimCapability(capability: string, fn: SyntaxNode): void {
    if (this.capabilityOwners.has(capability)) {
      throw new Error(`Native capability ${capability}: duplicate structure`)
    }
    this.capabilityOwners.set(
      capability,
      this.owners.has(fn) ? `factory:${this.owners.get(fn)}` : this.resource.url,
    )
  }
  text(node: SyntaxNode): string {
    return this.resource.source.slice(node.start, node.end)
  }
  replace(node: SyntaxNode, text: string): void {
    this.edits.push({ start: node.start, end: node.end, text })
  }
  insert(at: number, text: string): void {
    this.edits.push({ start: at, end: at, text })
  }
  nodes(root: SyntaxNode, predicate: (node: SyntaxNode, parents: readonly SyntaxNode[]) => boolean): SyntaxNode[] {
    const result: SyntaxNode[] = []
    visitSyntax(root, (node, parents) => {
      if (predicate(node, parents)) result.push(node)
    })
    return result
  }
  require(root: SyntaxNode, predicate: (node: SyntaxNode) => boolean, name: string): SyntaxNode {
    return one(this.nodes(root, predicate), name)
  }
  binding(pattern: SyntaxNode, name: string): string {
    let node = properties(pattern).get(name)
    if (node?.type === 'AssignmentPattern') node = node.left
    if (node?.type !== 'Identifier') throw new Error(`Native capability ${name}: missing local binding`)
    return node.name
  }
  serviceTier(object: SyntaxNode, context?: string): void {
    const value = properties(object).get('serviceTier')
    const selectedTier = context === undefined
      ? tier
      : `(${context}.__cordisxServiceTier==='priority'||${context}.__cordisxServiceTier==='default'?${context}.__cordisxServiceTier:${tier})`
    if (!value) {
      this.insert(
        object.end - 1,
        `,...(${selectedTier}==='priority'?{serviceTier:'priority'}:${selectedTier}==='default'?{serviceTier:null}:{})`,
      )
      return
    }
    this.replace(
      value,
      `(${selectedTier}==='priority'?'priority':${selectedTier}==='default'?null:${this.text(value)})`,
    )
  }
  addConfig(object: SyntaxNode, token: string): void {
    const value = properties(object).get('config')
    if (value) this.replace(value, config(token, this.text(value)))
    else this.insert(object.end - 1, `,...(${token}===void 0?{}:{config:${config(token)}})`)
  }
}

function queueMetadataReader(
  plan: ResourcePlan,
  fn: SyntaxNode,
  helper: ReturnType<typeof nativeQueueMetadataFactory>,
): string | undefined {
  const factory = plan.factoriesByFunction.get(fn)
  const loader = factory?.params[2]?.type === 'Identifier' ? factory.params[2].name : undefined
  if (!factory || !loader || !helper) return undefined
  let reader = plan.metadataReaders.get(factory)
  if (!reader) {
    reader = uniqueBinding(plan, factory, '__cordisxQueueMetadata')
    plan.insert(
      factory.body.start + 1,
      `const ${reader}=(scope,host)=>${loader}(${JSON.stringify(helper.moduleId)})[${
        JSON.stringify(helper.exportName)
      }](scope,host,void 0);`,
    )
    plan.metadataReaders.set(factory, reader)
  }
  return reader
}

function hasEditOverlap(edits: readonly SourceEdit[]): boolean {
  let boundary = Number.POSITIVE_INFINITY
  for (const edit of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (edit.end > boundary) return true
    boundary = edit.start
  }
  return false
}

function runOptionalCapability<T>(
  plan: ResourcePlan,
  capability: string,
  run: () => T,
  degraded: DegradedAdapterCapability[],
): T | undefined {
  const editsLen = plan.edits.length
  const capsLen = plan.capabilities.length
  const ownersSnapshot = new Map(plan.capabilityOwners)
  const readersSnapshot = new Map(plan.metadataReaders)
  try {
    const value = run()
    if (plan.edits.length > editsLen && hasEditOverlap(plan.edits)) {
      throw new Error(`Native capability ${capability}: edits overlap`)
    }
    return value
  } catch (error) {
    plan.edits.length = editsLen
    plan.capabilities.length = capsLen
    plan.capabilityOwners.clear()
    for (const [key, owner] of ownersSnapshot) plan.capabilityOwners.set(key, owner)
    plan.metadataReaders.clear()
    for (const [key, reader] of readersSnapshot) plan.metadataReaders.set(key, reader)
    degraded.push({
      capability,
      module: 'submission',
      url: plan.resource.url,
      reason: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

function submitGuard(
  plan: ResourcePlan,
  fn: SyntaxNode,
  metadataHelper: ReturnType<typeof nativeQueueMetadataFactory>,
  degraded: DegradedAdapterCapability[],
): void {
  const input = inputPattern(plan, fn, ['submitTarget', 'isResponseInProgress', 'options'])!
  const bind = (name: string): string => plan.binding(input, name)
  const options = bind('options')
  const declaration = plan.require(fn.body, n =>
    n.type === 'VariableDeclarator'
    && has(n.id, ['promptRawOverride', 'persistedPromptRawOverride'])
    && n.init?.type === 'Identifier' && n.init.name === options, 'submit-options')
  // Bind admission to normalized options, not adjacency to a later native effect.
  if (!fn.async) throw new Error('Native capability submit guard requires asynchronous admission')
  const block = plan.require(
    fn.body,
    n =>
      n.type === 'BlockStatement'
      && n.body.some((statement: SyntaxNode) =>
        statement.type === 'VariableDeclaration' && statement.declarations.includes(declaration)
      ),
    'submit-options-block',
  )
  const optionsStatement = one<SyntaxNode>(
    block.body.filter((statement: SyntaxNode) =>
      statement.type === 'VariableDeclaration' && statement.declarations.includes(declaration)
    ),
    'submit-options-statement',
  )
  const prefix = block.body.slice(0, block.body.indexOf(optionsStatement)) as SyntaxNode[]
  const effectfulPrefix = prefix.some(statement =>
    plan.nodes(statement, (node, parents) =>
      !parents.some(parent => parent !== statement && isFunction(parent))
      && (node.type === 'ExpressionStatement' || node.type === 'AwaitExpression' || node.type === 'NewExpression'))
      .length > 0
  )
  if (effectfulPrefix) throw new Error('Native capability submit guard ordering changed')
  const follow = bind('followUp')
  const raw = plan.binding(declaration.id, 'promptRawOverride')
  const persisted = plan.binding(declaration.id, 'persistedPromptRawOverride')
  const composer = properties(input).has('composerController') ? plan.binding(input, 'composerController') : undefined
  const followUpIntent = `${raw}==null&&${persisted}==null&&(${bind('editingQueuedMessagePosition')}!=null
    ||['queue','steer'].includes(${options}.followUpSubmitAction)
    ||${options}.followUpSubmitAction===void 0&&${bind('isResponseInProgress')}===true
      &&['queue','steer'].includes(${bind('defaultFollowUpSubmitAction')}))`
  const factory = plan.factoriesByFunction.get(fn)
  const loader = factory?.params[2]?.type === 'Identifier' ? factory.params[2].name : undefined
  let metadata = ''
  if (metadataHelper && factory && loader && has(input, ['scope', 'threadReferenceHostId'])) {
    let reader = plan.metadataReaders.get(factory)
    if (!reader) {
      reader = uniqueBinding(plan, factory, '__cordisxQueueMetadata')
      plan.insert(
        factory.body.start + 1,
        `const ${reader}=(scope,host)=>${loader}(${JSON.stringify(metadataHelper.moduleId)})[${
          JSON.stringify(metadataHelper.exportName)
        }](scope,host,void 0);`,
      )
      plan.metadataReaders.set(factory, reader)
    }
    metadata = `,queueMetadata:(${followUpIntent}?(()=>{try{return ${reader}(${bind('scope')},${
      bind('threadReferenceHostId')
    })}catch{return null}})():void 0)`
  }
  const continuationContext = runOptionalCapability(
    plan,
    'continuation-composer-send',
    () => continuationComposerSend(plan, fn, input, decision),
    degraded,
  )
  plan.insert(
    optionsStatement.end,
    `;let ${decision}={allow:true};if(typeof globalThis.__cordisxNativeSubmitHook==='function'){
    ${decision}=await globalThis.__cordisxNativeSubmitHook({target:${bind('submitTarget')}.type,thread:${
      bind('conversationId')
    },response:${
      bind('isResponseInProgress')
    },followUp:${follow}?.type,followUpThread:${follow}?.type==='local'?${follow}.localConversationId:void 0,defaultAction:${
      bind('defaultFollowUpSubmitAction')
    },explicitAction:${options}.followUpSubmitAction,edit:${
      bind('editingQueuedMessagePosition')
    },promptOverride:${raw}!=null||${persisted}!=null${
      composer === undefined ? '' : `,queueText:(
      ${followUpIntent}&&typeof ${composer}?.getText==='function'?(()=>{const __cxFmt=${options}?.submittedDocumentFormat??${composer}.persistedTextFormat,__cxDoc=${options}?.submittedDocument??${composer}.dictation?.document;return __cxFmt==='markdown'&&__cxDoc!=null?${composer}.getText(__cxDoc,{preserveLiteralMarkdown:true,format:__cxFmt}):${composer}.getText()})():void 0)${metadata}`
    },continuationAvailable:${continuationContext !== undefined}
      &&globalThis.__cordisxNativeContinuationLocalSendReady===true
      &&typeof globalThis.__cordisxNativeContinuationComplete==='function'});
    if(${decision}?.allow!==true)return;if(${decision}.operationToken!==void 0&&${
      valid(`${decision}.operationToken`)
    }===void 0)return;
    if(${decision}.queueAdmission!==void 0&&(${valid(`${decision}.queueAdmission`)}===void 0
      ||!['queue','steer'].includes(${decision}.queueKind)
      ||globalThis.__cordisxNativeQueueCarrierReady!==true
      ||typeof globalThis.__cordisxNativeQueueBind!=='function'))return;
    if(${decision}.continuation!==void 0&&(${continuationContext === undefined}
      ||${decision}.continuation.sourceThreadId!==${bind('conversationId')}
      ||typeof ${decision}.continuation.threadId!=='string'||!${decision}.continuation.threadId
      ||${decision}.continuation.threadId.length>512||/[\\0\\r\\n]/u.test(${decision}.continuation.threadId)
      ||${decision}.continuation.threadId===${bind('conversationId')}||${decision}.operationToken===void 0))return;
  }`,
  )
  const context = plan.require(fn.body, n =>
    n.type === 'ObjectExpression'
    && has(n, ['threadReferences', 'openingPromptForHistory']) && n.properties.some((p: SyntaxNode) =>
      p.type === 'SpreadElement'
    ), 'submit-context')
  plan.insert(
    context.end - 1,
    `,...(${decision}.serviceTier==='priority'||${decision}.serviceTier==='default'?{__cordisxServiceTier:${decision}.serviceTier}:{}),...(${decision}.operationToken===void 0?{}:{${carrier}:${decision}.operationToken,...(${
      JSON.stringify(modelReasoningEfforts)
    }.includes(${decision}.reasoningEffort)?{${reasoningCarrier}:${decision}.reasoningEffort}:{})})${
      continuationContext ?? ''
    },...(${decision}.queueAdmission===void 0?{}:{__cordisxQueueAdmission:${decision}.queueAdmission,__cordisxQueueKind:${decision}.queueKind})`,
  )
  plan.capabilities.push('submit-guard')
}

function draftRequest(plan: ResourcePlan, fn: SyntaxNode): void {
  const input = inputPattern(plan, fn, ['context', 'prompt', 'serviceTier'])!
  const context = plan.binding(input, 'context')
  const prompt = plan.binding(input, 'prompt')
  const opening = properties(input).has('openingInput') ? plan.binding(input, 'openingInput') : undefined
  const openingInputBranch = (branch: SyntaxNode | undefined): boolean => {
    if (!branch || opening === undefined) return false
    if (
      branch.type === 'ConditionalExpression'
      && branch.consequent?.type === 'Identifier' && branch.consequent.name === opening
      && branch.alternate?.type === 'CallExpression'
      && branch.alternate.arguments[0]?.type === 'Identifier' && branch.alternate.arguments[0].name === context
      && branch.alternate.arguments[1]?.type === 'Identifier' && branch.alternate.arguments[1].name === prompt
      && plan.nodes(branch.test, item => item.type === 'Identifier' && item.name === opening).length > 0
    ) return true
    return branch.type === 'LogicalExpression' && branch.operator === '??'
      && branch.left?.type === 'Identifier' && branch.left.name === opening
      && branch.right?.type === 'CallExpression'
      && branch.right.arguments[0]?.type === 'Identifier' && branch.right.arguments[0].name === context
      && branch.right.arguments[1]?.type === 'Identifier' && branch.right.arguments[1].name === prompt
  }
  const request = plan.require(fn.body, n =>
    n.type === 'ObjectExpression'
    && has(n, ['configOverrides', 'requiresThreadReferences', 'serviceTier'])
    && (has(n, ['input']) || (
      opening !== undefined
      && has(n, ['responsesapiClientMetadata', 'turnTrigger'])
      && n.properties.some((property: SyntaxNode) => {
        const branch = property.type === 'SpreadElement' ? property.argument : undefined
        if (openingInputBranch(branch)) return true
        if (branch?.type !== 'Identifier') return false
        try {
          const binding = resolveNativeVariable(fn, branch, 'draft-opening-input')
          const reassigned = plan.nodes(
            fn.body,
            node =>
              node.type === 'AssignmentExpression' && node.left?.type === 'Identifier'
                && node.left.name === branch.name
              || node.type === 'UpdateExpression' && node.argument?.type === 'Identifier'
                && node.argument.name === branch.name,
          ).length > 0
          return !reassigned && binding.end < branch.start && openingInputBranch(binding.init)
        } catch {
          return false
        }
      })
    )), 'draft-request')
  const overrides = properties(request).get('configOverrides')!
  const token = valid(`${context}.${carrier}`)
  const effort = `${context}.${reasoningCarrier}`
  plan.replace(
    overrides,
    `(${token}===void 0?${plan.text(overrides)}:{...${plan.text(overrides)},${JSON.stringify(TOKEN)}:${token},...(${
      JSON.stringify(modelReasoningEfforts)
    }.includes(${effort})?{model_reasoning_effort:${effort}}:{})})`,
  )
  const admittedEffort = `${token}!==void 0&&${JSON.stringify(modelReasoningEfforts)}.includes(${effort})`
  const nativeEffort = properties(request).get('reasoningEffort')
  if (nativeEffort) plan.replace(nativeEffort, `(${admittedEffort}?${effort}:${plan.text(nativeEffort)})`)
  const nativeMode = properties(request).get('collaborationMode')
  if (nativeMode) {
    plan.replace(
      nativeMode,
      `(${admittedEffort}?((mode)=>mode?.settings==null?mode:{...mode,settings:{...mode.settings,reasoning_effort:${effort}}})(${
        plan.text(nativeMode)
      }):${plan.text(nativeMode)})`,
    )
  }
  // Main-process first-turn builders retain client metadata but drop config.
  // Carry the original admitted Send token; the intermediary removes it.
  const metadata = properties(request).get('responsesapiClientMetadata')
  if (metadata) plan.replace(metadata, config(token, plan.text(metadata)))
  else plan.insert(request.end - 1, `,...(${token}===void 0?{}:{responsesapiClientMetadata:${config(token)}})`)
  plan.serviceTier(request, context)
  plan.capabilities.push('draft-request')
}

function existingRequest(plan: ResourcePlan, fn: SyntaxNode): void {
  const context = plan.binding(inputPattern(plan, fn, ['context', 'targetConversationId', 'serviceTier'])!, 'context')
  const request = plan.require(
    fn.body,
    n =>
      n.type === 'ObjectExpression'
      && has(n, ['threadId', 'turnTrigger', 'clientUserMessageId', 'input']),
    'existing-request',
  )
  const token = valid(`${context}.${carrier}`)
  plan.addConfig(request, token)
  // The primary runtime rebuilds follow-up config too. Its retained metadata
  // carries this exact admission through either native execution owner.
  const metadata = properties(request).get('responsesapiClientMetadata')
  if (metadata) plan.replace(metadata, config(token, plan.text(metadata)))
  else plan.insert(request.end - 1, `,...(${token}===void 0?{}:{responsesapiClientMetadata:${config(token)}})`)
  plan.serviceTier(request, context)
  plan.capabilities.push('existing-request')
}

function draftConfigForward(plan: ResourcePlan, fn: SyntaxNode): void {
  const declaration = plan.require(fn.body, n =>
    n.type === 'VariableDeclarator'
    && has(n.id, ['configOverrides', 'input', 'threadStartKind', 'requiresThreadReferences']), 'draft-config-input')
  const binding = plan.binding(declaration.id, 'configOverrides')
  plan.require(fn.body, n =>
    n.type === 'ObjectExpression'
    && has(n, ['config', 'input', 'threadStartKind', 'requiresThreadReferences'])
    && properties(n).get('config')?.type === 'Identifier'
    && properties(n).get('config')?.name === binding, 'draft-config-forward')
  plan.capabilities.push('draft-config-forward')
}

function normalizedRequest(plan: ResourcePlan, fn: SyntaxNode, degraded: DegradedAdapterCapability[]): void {
  const declaration = plan.require(fn.body, n =>
    n.type === 'VariableDeclarator'
    && has(n.id, ['inheritThreadSettings', 'usePermissionSelection', 'useAppServerPermissionDefault'])
    && !has(n.id, ['localTurnMetadata']), 'normalized-context')
  if (declaration.init?.type !== 'LogicalExpression' || !member(declaration.init.left, 'context')) {
    throw new Error('Native capability normalized-context: expected operation context')
  }
  const operation = plan.text(declaration.init.left.object)
  const request = plan.require(
    fn.body,
    n =>
      n.type === 'ObjectExpression'
      && has(n, ['input'])
      && !has(n, ['approvalPolicy'])
      && !has(n, ['sandboxPolicy'])
      && (has(n, ['model', 'effort']) || n.properties.some((property: SyntaxNode) => {
        const branch = property.type === 'SpreadElement' ? property.argument : undefined
        return branch?.type === 'ConditionalExpression'
          && (has(branch.consequent, ['model', 'effort']) && has(branch.alternate, ['collaborationMode'])
            || has(branch.alternate, ['model', 'effort']) && has(branch.consequent, ['collaborationMode']))
      })),
    'normalized-request',
  )
  const token = valid(`${operation}.request.config?.[${JSON.stringify(TOKEN)}]`)
  plan.addConfig(request, token)
  const metadata = properties(request).get('responsesapiClientMetadata')
  if (metadata) plan.replace(metadata, config(token, plan.text(metadata)))
  else plan.insert(request.end - 1, `,...(${token}===void 0?{}:{responsesapiClientMetadata:${config(token)}})`)
  // Desktop may construct metadata after the request initializer. Preserve that
  // native metadata, but do not let its later assignment erase the Send carrier.
  const owner = plan.nodes(fn.body, n => n.type === 'VariableDeclarator' && n.init === request)[0]
  for (
    const assignment of plan.nodes(
      fn.body,
      (node, parents) =>
        node.type === 'AssignmentExpression' && node.operator === '='
        && member(node.left, 'responsesapiClientMetadata')
        && node.left.object.type === 'Identifier' && owner?.id.type === 'Identifier'
        && node.left.object.name === owner.id.name
        && !parents.some(parent => parent !== fn && isFunction(parent)),
    )
  ) {
    plan.replace(assignment.right, config(token, plan.text(assignment.right)))
  }
  plan.serviceTier(request, `(${operation}.context??{})`)
  runOptionalCapability(
    plan,
    'normalized-params',
    () => {
      const params = plan.require(
        fn.body,
        n =>
          n.type === 'ObjectExpression' && n !== request
          && has(n, ['model', 'effort', 'serviceTier']),
        'normalized-params',
      )
      plan.serviceTier(params, `(${operation}.context??{})`)
    },
    degraded,
  )
  plan.capabilities.push('normalized-request')
}

function wireRequestInputs(expression: SyntaxNode, local = false): SyntaxNode[] {
  const request = (node: SyntaxNode | undefined): boolean =>
    member(node, 'request') || (local && node?.type === 'Identifier')
  if (request(expression)) return [expression]
  if (
    expression.type === 'CallExpression' && request(expression.arguments[0])
    && expression.arguments[1]?.type === 'CallExpression'
    && member(expression.arguments[1].callee, 'getAppServerVersion')
  ) return [expression.arguments[0]]
  if (expression.type === 'ConditionalExpression') {
    return [...wireRequestInputs(expression.consequent, local), ...wireRequestInputs(expression.alternate, local)]
  }
  if (local && expression.type === 'SequenceExpression') {
    return wireRequestInputs(expression.expressions.at(-1), local)
  }
  throw new Error('Native capability wire-normalizer: unsupported request source')
}

function sameRequestReference(left: SyntaxNode, right: SyntaxNode): boolean {
  if (left.type === 'Identifier' && right.type === 'Identifier') return left.name === right.name
  return left.type === 'MemberExpression' && right.type === 'MemberExpression'
    && !left.computed && !right.computed && left.property.name === right.property.name
    && sameRequestReference(left.object, right.object)
}

function finalDispatch(plan: ResourcePlan, fn: SyntaxNode, helperCall?: SyntaxNode): void {
  const operation = plan.binding(inputPattern(plan, fn, ['manager', 'operation'])!, 'operation')
  const call = helperCall ?? plan.require(fn.body, n =>
    n.type === 'CallExpression'
    && member(n.callee, 'sendRequest') && literal(n.arguments[0]) === 'turn/start', 'turn-dispatch')
  const argument = call.arguments[1]
  if (argument?.type === 'CallExpression') {
    const lazy = resolveNativeLazyWireRequest(fn, argument)
    const requests = wireRequestInputs(lazy.expression, true)
    const origins = requests.map(request => nativeLazyRequestSource(lazy.factory, lazy.statement, request))
    if (helperCall) { for (const origin of origins) assertPreparedOperationOrigin(fn, origin, operation) }
    if (
      !requests.every(request => sameRequestReference(requests[0]!, request))
      || !origins.every(origin => sameRequestReference(origins[0]!, origin))
    ) {
      throw new Error('Native capability lazy-wire-request: branches use different request sources')
    }
    const capturedRequest = uniqueBinding(plan, fn, '__cordisxOperationRequest')
    const wire = uniqueBinding(plan, fn, '__cordisxNormalizedWire')
    plan.insert(lazy.statement.start, `let ${capturedRequest};`)
    for (const request of requests) plan.replace(request, `(${capturedRequest}=${plan.text(request)})`)
    const token = valid(`${capturedRequest}.config?.[${JSON.stringify(TOKEN)}]`)
    // Keep normalization lazy and run it once after native workspace/permission
    // checks. Forwarding inside the factory covers every existing native caller.
    plan.insert(
      lazy.expression.start,
      `((${wire})=>(${token}===void 0?${wire}:{...${wire},config:${config(token, `${wire}.config`)}}))((`,
    )
    plan.insert(lazy.expression.end, '))')
    plan.capabilities.push('final-dispatch')
    return
  }
  if (argument?.type !== 'Identifier') throw new Error('Native capability turn-dispatch: expected normalized request')
  const wire = resolveNativeVariable(fn, argument, 'wire-normalizer')
  if (wire.end > call.start) throw new Error('Native capability turn-dispatch: invalid normalization order')
  const requests = wireRequestInputs(wire.init)
  if (!requests.every(request => sameRequestReference(requests[0]!, request))) {
    throw new Error('Native capability wire-normalizer: branches use different request sources')
  }
  const capturedRequest = uniqueBinding(plan, fn, '__cordisxOperationRequest')
  const statement = plan.require(
    fn.body,
    n => n.type === 'VariableDeclaration' && n.declarations.includes(wire),
    'wire-declaration',
  )
  plan.require(fn.body, n => n.type === 'BlockStatement' && n.body.includes(statement), 'wire-declaration-block')
  plan.insert(statement.start, `let ${capturedRequest};`)
  // Capture only the selected branch, preserving guard order and getter evaluation count.
  for (const request of requests) plan.replace(request, `(${capturedRequest}=${plan.text(request)})`)
  const token = valid(`${capturedRequest}.config?.[${JSON.stringify(TOKEN)}]`)
  // Preserve every normalized field and native permission check, carrying only the transaction token.
  plan.replace(
    argument,
    `(${token}===void 0?${argument.name}:{...${argument.name},config:${config(token, `${argument.name}.config`)}})`,
  )
  plan.capabilities.push('final-dispatch')
}

function firstTurn(plan: ResourcePlan, fn: SyntaxNode): void {
  const declaration = plan.require(fn.body, n =>
    n.type === 'VariableDeclarator'
    && has(n.id, [
      'projectAssignment',
      'threadStartKind',
      'input',
      'localTurnMetadata',
      'attachments',
    ]), 'first-turn-input')
  const incomingConfig = properties(declaration.id).has('config')
    ? plan.binding(declaration.id, 'config')
    : declaration.init?.type === 'Identifier'
    ? `${plan.text(declaration.init)}.config`
    : undefined
  if (incomingConfig === undefined) throw new Error('Native capability first-turn-input: missing config source')
  const request = plan.require(fn.body, n =>
    n.type === 'ObjectExpression'
    && has(n, ['model', 'input', 'collaborationMode']), 'first-turn-request')
  const token = valid(`${incomingConfig}?.[${JSON.stringify(TOKEN)}]`)
  const receipt = plan.require(fn.body, n =>
    n.type === 'VariableDeclarator' && has(n.id, ['conversationResponse'])
    && n.init?.type === 'AwaitExpression', 'first-turn-receipt')
  const response = plan.binding(receipt.id, 'conversationResponse')
  const model = properties(request).get('model')!
  if (!plan.nodes(model, n => member(n, 'model') && n.object.name === response).length) {
    throw new Error('Native capability first-turn-receipt: model is not bound to the creation response')
  }
  const mode = properties(request).get('collaborationMode')!
  const requestEffort = properties(request).get('effort')
  const effort = `${incomingConfig}?.model_reasoning_effort`
  const validEffort = `${token}!==void 0&&${JSON.stringify(modelReasoningEfforts)}.includes(${effort})`
  // The intermediary already routes this first turn to the receipt's model. Seed the
  // native turn state too, before idle control synchronization can look like a switch.
  plan.replace(
    mode,
    `(${token}===void 0?${plan.text(mode)}:((mode,model,effort)=>
      mode!=null&&mode.settings!=null&&typeof model==='string'&&model.length>0&&model.length<=512
      ?{...mode,settings:{...mode.settings,model,...(effort===void 0?{}:{reasoning_effort:effort})}}:mode)(${
      plan.text(mode)
    },${response}.model,${validEffort}?${effort}:void 0))`,
  )
  if (requestEffort) plan.replace(requestEffort, `(${validEffort}?${effort}:${plan.text(requestEffort)})`)
  plan.addConfig(request, token)
  // Native task first turns can skip the renderer wire normalizer. The
  // main-process builder retains client metadata while dropping config.
  const metadata = properties(request).get('responsesapiClientMetadata')
  if (metadata) plan.replace(metadata, config(token, plan.text(metadata)))
  else plan.insert(request.end - 1, `,...(${token}===void 0?{}:{responsesapiClientMetadata:${config(token)}})`)
  plan.serviceTier(request)
  plan.capabilities.push('first-turn')
}

function modelCompletion(plan: ResourcePlan): void {
  const menus: Array<{ binding: string; owner: SyntaxNode | undefined }> = []
  const inlineCallbacks: SyntaxNode[] = []
  visitSyntax(plan.ast, (node, parents) => {
    if (
      node.type === 'ObjectExpression'
      && has(node, ['onSelectModel', 'onSelectModelOption'])
      && (has(node, ['onSelectReasoningEffort'])
        || has(node, ['onSelectComplete', 'onBeforeSelectModel', 'onSelectDefault', 'model', 'reasoningEffort']))
    ) {
      const binding = properties(node).get('onSelectModel')
      if (binding?.type === 'Identifier') menus.push({ binding: binding.name, owner: parents.findLast(isFunction) })
      // Newer native composers pass the forwarding callback directly in menu props.
      // Its completion contract is the same as the owner-local binding below.
      else if (isFunction(binding)) inlineCallbacks.push(binding!)
    }
  })
  if (menus.length === 0 && inlineCallbacks.length === 0) return
  // Minified names are local bindings, not unique identifiers across the asset.
  const callbacks = plan.nodes(
    plan.ast,
    (node, parents) =>
      (node.type === 'AssignmentExpression' || node.type === 'VariableDeclarator')
      && isFunction(node.right ?? node.init)
      && menus.some(menu =>
        menu.binding === (node.left ?? node.id)?.name && menu.owner === parents.findLast(isFunction)
      ),
  )
  const fn = one([
    ...inlineCallbacks,
    ...callbacks.map(callback => callback.right ?? callback.init),
  ], 'model-completion')
  const body = fn.body
  const isUndefinedLiteral = (node: SyntaxNode | undefined): boolean =>
    node?.type === 'Identifier' && node.name === 'undefined'
    || node?.type === 'UnaryExpression' && node.operator === 'void' && literal(node.argument) === 0
  const isBooleanConstant = (node: SyntaxNode | undefined): boolean =>
    typeof literal(node) === 'boolean'
    || node?.type === 'UnaryExpression' && node.operator === '!'
      && (literal(node.argument) === 0 || literal(node.argument) === 1)
  const isPureOptionValue = (node: SyntaxNode | undefined): boolean => {
    if (!node) return false
    if (literal(node) !== undefined || isUndefinedLiteral(node) || isBooleanConstant(node)) return true
    if (node.type === 'Identifier') return true
    if (node.type === 'MemberExpression' && !node.computed) return isPureOptionValue(node.object)
    if (node.type === 'ObjectExpression') {
      return (node.properties as SyntaxNode[]).every(prop =>
        prop.type === 'Property' && !prop.computed && prop.kind === 'init' && isPureOptionValue(prop.value)
      )
    }
    return false
  }
  const isPersistOptions = (node: SyntaxNode | undefined): boolean => {
    if (!node) return false
    if (node.type === 'ObjectExpression') {
      const fields = properties(node)
      return fields.has('persistAsDefault') && isBooleanConstant(fields.get('persistAsDefault'))
        && (node.properties as SyntaxNode[]).every(prop =>
          prop.type === 'Property' && !prop.computed && prop.kind === 'init' && isPureOptionValue(prop.value)
        )
    }
    if (
      node.type === 'ConditionalExpression'
      && node.test?.type === 'BinaryExpression'
      && (node.test.operator === '===' || node.test.operator === '!==' || node.test.operator === '=='
        || node.test.operator === '!=')
      && (node.test.left?.type === 'Identifier' && node.test.left.name === fn.params[0].name
          && node.test.right?.type === 'Identifier'
        || node.test.right?.type === 'Identifier' && node.test.right.name === fn.params[0].name
          && node.test.left?.type === 'Identifier')
    ) {
      return isUndefinedLiteral(node.consequent) && isPersistOptions(node.alternate)
        || isPersistOptions(node.consequent) && isUndefinedLiteral(node.alternate)
    }
    return false
  }
  const validForwardedArgs = (args: readonly SyntaxNode[] | undefined): boolean =>
    args !== undefined
    && (args.length === 2 || args.length === 3 && isPersistOptions(args[2]))
    && args.slice(0, 2).every((arg: SyntaxNode, i: number) =>
      arg.type === 'Identifier' && arg.name === fn.params[i]?.name
    )
  if (fn.params.length < 2 || fn.params[0]?.type !== 'Identifier' || fn.params[1]?.type !== 'Identifier') {
    throw new Error('Native capability model-completion: unsupported callback shape')
  }
  if (body.type !== 'BlockStatement') {
    if (
      body.type !== 'CallExpression'
      || (!validForwardedArgs(body.arguments)
        && !plan.nodes(body.callee, n => member(n, 'selectModelAndReasoningEffort')).length)
    ) {
      throw new Error('Native capability model-completion: unsupported callback shape')
    }
  } else {
    if (body.body.length !== 1) {
      throw new Error('Native capability model-completion: unsupported callback shape')
    }
    const statement = body.body[0]
    const forwardedArgs = statement.type === 'ExpressionStatement' && statement.expression.type === 'CallExpression'
      ? statement.expression.arguments
      : undefined
    if (validForwardedArgs(forwardedArgs)) {
      plan.insert(statement.start, 'return ')
    } else if (
      statement.type !== 'ReturnStatement' || statement.argument?.type !== 'CallExpression'
      || (!plan.nodes(statement.argument.callee, n => member(n, 'selectModelAndReasoningEffort')).length
        && !validForwardedArgs(statement.argument.arguments))
    ) {
      throw new Error('Native capability model-completion: native update completion is unavailable')
    }
  }
  plan.capabilities.push('model-completion')
  plan.claimCapability('model-completion', fn)
}

/** Compatibility is a complete set of structural capabilities, never an App identity. */
export function analyzeNativeSubmissionTransforms(
  resources: readonly NativeScriptResource[],
): NativeSubmissionTransformAnalysis {
  const degraded: DegradedAdapterCapability[] = []
  const plans = resources.map(resource => new ResourcePlan(resource))
  let metadataHelper: ReturnType<typeof nativeQueueMetadataFactory>
  try {
    metadataHelper = nativeQueueMetadataFactory(
      plans.map(plan => ({ source: plan.resource.source, ast: plan.ast })),
    )
  } catch (error) {
    degraded.push({
      capability: 'queue-metadata-factory',
      module: 'submission',
      reason: error instanceof Error ? error.message : String(error),
    })
  }
  for (const plan of plans) {
    // Secondary / enhancement capabilities are strictly isolated and fail-open:
    // a mismatch or unexpected AST shape in any secondary feature rolls back only
    // its own edits and never cascades to break core model selection & routing.
    runOptionalCapability(plan, 'continuation-local-send', () => continuationLocalSend(plan), degraded)
    runOptionalCapability(plan, 'queue-local-submission', () => queueLocalSubmission(plan), degraded)
    runOptionalCapability(plan, 'queue-send-now', () => queueSendNowSubmission(plan), degraded)
    runOptionalCapability(plan, 'queue-retry-button-observation', () => queueRetryButtonObservation(plan), degraded)
    runOptionalCapability(
      plan,
      'async-question-submission',
      () => asyncQuestionSubmission(plan, fn => queueMetadataReader(plan, fn, metadataHelper)),
      degraded,
    )
    runOptionalCapability(plan, 'edit-last-user-turn-submission', () => editLastUserTurnSubmission(plan), degraded)
    runOptionalCapability(plan, 'interrupted-resume-submission', () => interruptedResumeSubmission(plan), degraded)
    runOptionalCapability(plan, 'interrupted-resume-carrier', () => interruptedResumeCarrier(plan), degraded)
    runOptionalCapability(plan, 'interrupted-resume-rpc-dispatch', () => interruptedResumeRpcDispatch(plan), degraded)
    runOptionalCapability(
      plan,
      'direct-annotation-submission',
      () =>
        directAnnotationSubmission(plan, fn => {
          const input = inputPattern(plan, fn, ['scope'])
          const reader = queueMetadataReader(plan, fn, metadataHelper)
          if (!input || !reader) return undefined
          return `${reader}(${plan.binding(input, 'scope')},'local')`
        }),
      degraded,
    )
    for (const fn of plan.functions) {
      const before = plan.capabilities.length
      if (inputPattern(plan, fn, ['submitTarget', 'isResponseInProgress', 'options'])) {
        submitGuard(plan, fn, metadataHelper, degraded)
      }
      if (inputPattern(plan, fn, ['context', 'prompt', 'serviceTier'])) {
        draftRequest(plan, fn)
      }
      if (
        inputPattern(plan, fn, [
          'context',
          'targetConversationId',
          'clientUserMessageId',
          'serviceTier',
        ])
      ) {
        existingRequest(plan, fn)
      }
      const dispatchInput = inputPattern(plan, fn, ['manager', 'operation'])
      if (dispatchInput) {
        const direct = plan.nodes(fn.body, node =>
          node.type === 'CallExpression' && member(node.callee, 'sendRequest')
          && literal(node.arguments[0]) === 'turn/start')
        const helper = indirectTurnDispatch(plan, fn, plan.binding(dispatchInput, 'manager'))
        if (direct.length > 0 && helper) throw new Error('Native capability turn-dispatch: ambiguous dispatch paths')
        if (direct.length > 0 || helper) finalDispatch(plan, fn, helper)
      }
      const declarations = plan.declarations.get(fn) ?? []
      if (
        declarations.some(n => has(n.id, ['configOverrides', 'input', 'threadStartKind', 'requiresThreadReferences']))
      ) {
        draftConfigForward(plan, fn)
      }
      if (
        declarations.some(n =>
          n.type === 'VariableDeclarator'
          && has(n.id, ['inheritThreadSettings', 'usePermissionSelection', 'useAppServerPermissionDefault'])
          && !has(n.id, ['localTurnMetadata'])
        )
      ) normalizedRequest(plan, fn, degraded)
      if (
        declarations.some(n =>
          n.type === 'VariableDeclarator'
          && has(n.id, [
            'projectAssignment',
            'threadStartKind',
            'input',
            'localTurnMetadata',
            'attachments',
          ])
        )
      ) firstTurn(plan, fn)
      for (const capability of plan.capabilities.slice(before)) {
        plan.claimCapability(capability, fn)
      }
    }
    if (plan.resource.source.includes('onSelectModelOption')) modelCompletion(plan)
  }
  const mandatoryCore = ['submit-guard', 'final-dispatch'] as const
  const degradableCore = [
    'model-completion',
    'draft-request',
    'draft-config-forward',
    'existing-request',
    'normalized-request',
    'first-turn',
  ] as const
  const ownersFor = (capability: string) => [
    ...new Set(plans.flatMap(plan =>
      plan.capabilities.filter(c => c === capability)
        .map(c => plan.capabilityOwners.get(c) ?? plan.resource.url)
    )),
  ]
  for (const capability of mandatoryCore) {
    one(ownersFor(capability), capability)
  }
  const hasModelOptionHint = plans.some(plan => plan.resource.source.includes('onSelectModelOption'))
  for (const capability of degradableCore) {
    const owners = ownersFor(capability)
    if (owners.length > 1) {
      one(owners, capability)
    } else if (owners.length === 0) {
      if (capability === 'model-completion' && hasModelOptionHint) {
        one(owners, capability)
      }
      degraded.push({
        capability,
        module: 'submission',
        reason: `Native capability ${capability}: not matched; degraded to native behavior`,
      })
    }
  }
  const transforms = plans.filter(plan => plan.edits.length > 0).map(plan => {
    const sha256 = hash(plan.resource.source)
    const marker = `__cordisxNativeStructure_${sha256.slice(0, 16)}`
    const source = applySourceEdits(plan.resource.source, plan.edits)
      + `\n;globalThis.${marker}=true;${
        plan.capabilities.includes('submit-guard') ? 'globalThis.__cordisxNativeSubmissionActivate?.(true);' : ''
      }${
        plan.capabilities.includes('continuation-local-send')
          ? 'globalThis.__cordisxNativeContinuationLocalSendReady=true;'
          : ''
      }${
        plan.capabilities.includes('queue-local-submission')
          ? 'globalThis.__cordisxNativeQueueCarrierReady=true;'
          : ''
      }${
        plan.capabilities.includes('interrupted-resume-rpc-dispatch')
          ? 'globalThis.__cordisxNativeInterruptedResumeCarrierReady=true;'
          : ''
      }`
    return Object.freeze({
      url: plan.resource.url,
      sha256,
      requiredForDocumentReady: plan.capabilities.includes('submit-guard') && plan.owners.size === 0,
      taskFirstTurnCarrier: plan.capabilities.includes('first-turn'),
      transform: (observed: string) => {
        if (hash(observed) !== sha256) {
          throw new Error(`Native resource changed after capability discovery: ${plan.resource.url}`)
        }
        return {
          source,
          anchorMatches: 1,
          acknowledgementExpression: `globalThis.${marker}===true`,
          fenceExpression:
            `(delete globalThis.${marker},delete globalThis.__cordisxNativeSubmitHook,delete globalThis.__cordisxNativeContinuationLocalSendReady,delete globalThis.__cordisxNativeQueueCarrierReady,delete globalThis.__cordisxNativeInterruptedResumeCarrierReady,true)`,
        }
      },
    })
  })
  return {
    transforms,
    syntaxByResource: new Map(plans.map(plan => [plan.resource, plan.ast])),
    degraded,
  }
}

/** Compatibility is a complete set of structural capabilities, never an App identity. */
export function discoverNativeSubmissionTransforms(
  resources: readonly NativeScriptResource[],
): readonly NativeResourceTransform[] {
  return analyzeNativeSubmissionTransforms(resources).transforms
}
