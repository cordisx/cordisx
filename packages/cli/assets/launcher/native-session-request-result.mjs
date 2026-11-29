const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const keys = (value, allowed) => Object.keys(value).every(key => allowed.includes(key))
const same = (left, right) => {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((value, index) => same(value, right[index]))
  }
  const a = record(left), b = record(right)
  if (a || b) {
    return !!a && !!b && Object.keys(a).length === Object.keys(b).length
      && Object.keys(a).every(key => Object.hasOwn(b, key) && same(a[key], b[key]))
  }
  return left === right
}
const subset = (value, offered) => {
  if (Array.isArray(value)) {
    return Array.isArray(offered) && value.every(item => offered.some(other => same(item, other)))
  }
  const a = record(value), b = record(offered)
  if (a) return !!b && Object.keys(a).every(key => Object.hasOwn(b, key) && subset(a[key], b[key]))
  if (value === false && offered === true) return true
  return same(value, offered)
}

/** Validate a response against both its method and the exact still-pending request. */
export function validSessionRequestResult(method, params, value) {
  const result = record(value)
  if (!result || Buffer.byteLength(JSON.stringify(result)) > 128 * 1024) return false
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    if (!keys(result, ['decision']) || !Object.hasOwn(result, 'decision')) return false
    const standard = ['accept', 'acceptForSession', 'decline', 'cancel']
    const decision = result.decision
    if (typeof decision === 'string') {
      if (!standard.includes(decision)) return false
      return !Array.isArray(params.availableDecisions) || params.availableDecisions.some(item => same(item, decision))
    }
    return method === 'item/commandExecution/requestApproval' && Array.isArray(params.availableDecisions)
      && params.availableDecisions.some(item => same(item, decision))
  }
  if (method === 'item/tool/requestUserInput') {
    const answers = record(result.answers)
    if (!keys(result, ['answers']) || !answers || !Array.isArray(params.questions)) return false
    return Object.entries(answers).every(([id, answer]) => {
      const question = params.questions.find(item => item?.id === id)
      const reply = record(answer)
      return question && reply && keys(reply, ['answers']) && Array.isArray(reply.answers)
        && reply.answers.every(item => typeof item === 'string')
    })
  }
  if (method === 'item/permissions/requestApproval') {
    return keys(result, ['permissions', 'scope', 'strictAutoReview']) && !!record(result.permissions)
      && subset(result.permissions, params.permissions)
      && (result.scope === undefined || ['turn', 'session'].includes(result.scope))
      && (result.strictAutoReview === undefined || result.strictAutoReview === null
        || typeof result.strictAutoReview === 'boolean')
  }
  if (method === 'mcpServer/elicitation/request') {
    return keys(result, ['action', 'content', '_meta']) && ['accept', 'decline', 'cancel'].includes(result.action)
  }
  return false
}
