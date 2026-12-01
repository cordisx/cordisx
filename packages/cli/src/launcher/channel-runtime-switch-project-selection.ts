import type { ChannelNativeSessions } from './channel-native-sessions.js'

const projectWord = '(?:项目|工程|工作区|仓库|project|workspace|repository)'
const projectMarker = new RegExp(projectWord, 'iu')
const beforeName = new RegExp(`${projectWord}\\s*(?:名为|为|是|[:：])?\\s*["'“‘「『]?\\s*$`, 'iu')
const afterName = new RegExp(`^\\s*["'”’」』]?\\s*${projectWord}`, 'iu')
const negated =
  /(?:不|没|无|非|别|勿|排除|避免|拒绝|忽略|跳过|\b(?:no|not|without|except|exclude|avoid|never|neither|nor|skip|ignore|omit|reject|decline|don['’]?t|isn['’]?t)\b|\b(?:instead|rather)\s+of\b)/iu
const noFurtherQuestion =
  /(?:(?:不需要|不必|无需|不用|不要)(?:再)?(?:问我|询问(?:我)?|向我确认|确认(?:我)?)|\b(?:no\s+need\s+to|do\s+not|don['’]?t)\s+ask(?:\s+me)?\b)(?=\s*(?:[，。；,.!?！？;:\n\r]|$))/giu
const quotedExample =
  /(?:他说|她说|别人说|有人(?:说|提到)|消息(?:中|里)?(?:写|提|说|显示)|内容(?:中|里)?(?:写|提|说)|引用|例如|比如|示例|例子|举例|example|for\s+instance|e\.g\.|someone\s+said|the\s+message\s+said)/iu
const quotedProject = new RegExp(`[“"'「『][^”"'」』\\r\\n]{0,256}${projectWord}[^”"'」』\\r\\n]*[”"'」』]`, 'iu')
const word = /[\p{L}\p{N}._-]/u
const chinesePrefix = /(?:在|用|至|到|为|是|选|项目|工程|工作区|仓库)$/u
const specifiedProject = new RegExp(
  `(?:在|去|到|选择|使用|进入)\\s*["“「『]?([\\p{L}\\p{N}._-]{1,80})["”」』]?\\s*${projectWord}`
    + `|(?:选择|指定|使用|进入|use|in|to)\\s*${projectWord}\\s*["“「『]?([\\p{L}\\p{N}._-]{1,80})`,
  'iu',
)
const inheritedName = /^(?:当前|原|原来|原本|原有|现有|目前|这个|该|此|同一|current|existing|same)$/iu
const inheritedProject = new RegExp(
  `(?:当前|原来|原本|原有|现有|目前|这个|该|此|同一|current|existing|same)\\s*${projectWord}`,
  'giu',
)
const explicitProjectId = new RegExp(
  `${projectWord}\\s*(?:id|标识|编号)\\s*(?:是|为|等于|is|[:：=])?\\s*["“「『]?([\\p{L}\\p{N}._:/-]{1,256})`,
  'giu',
)

function occurrences(request: string, value: string, includeAmbiguous = false) {
  const text = request.normalize('NFKC').toLocaleLowerCase(), name = value.normalize('NFKC').trim().toLocaleLowerCase()
  if (!name || name.length > 512 || /[\r\n\0]/u.test(name)) return []
  const result: { before: string; after: string }[] = []
  for (let index = text.indexOf(name); index !== -1; index = text.indexOf(name, index + 1)) {
    const before = text.slice(0, index), after = text.slice(index + name.length)
    const first = Array.from(name)[0]!, last = Array.from(name).at(-1)!
    const previous = Array.from(before).at(-1), next = Array.from(after)[0]
    if (previous && word.test(previous) && word.test(first) && !chinesePrefix.test(before)) continue
    if (next && word.test(last) && word.test(next) && !afterName.test(after)) continue
    // A later clause can negate a previously mentioned project through a pronoun.
    // When the intent is ambiguous, keep the existing binding and ask for an explicit selection.
    const context = (before + after).replace(noFurtherQuestion, '')
    if (!includeAmbiguous && (negated.test(context) || quotedExample.test(text) || quotedProject.test(text))) {
      continue
    }
    result.push({ before, after })
  }
  return result
}

/** An opaque ID may be explicit; a display name also needs project context. */
export function channelSwitchProjectIdMentioned(request: string, projectId: string) {
  return occurrences(request, projectId).length > 0
}

export function channelSwitchProjectNameMentioned(request: string, name: string, includeAmbiguous = false) {
  return occurrences(request, name, includeAmbiguous).some(({ before, after }) =>
    beforeName.test(before) || afterName.test(after)
  )
}

/** Resolve a user-mentioned name against the live project authority, never directory order. */
export async function validateChannelSwitchProjectIntent(
  native: Pick<ChannelNativeSessions, 'projects'>,
  sourceSessionId: string,
  projectId: string | undefined,
  sourceProjectId: string | undefined,
  request: string | undefined,
) {
  if (!request) return projectId ?? sourceProjectId
  if (!projectMarker.test(request)) {
    if (projectId && channelSwitchProjectIdMentioned(request, projectId)) return projectId
    if (projectId && projectId !== sourceProjectId) throw new Error('EXPLICIT_PROJECT_SELECTION_REQUIRED')
    return projectId ?? sourceProjectId
  }
  const idHints = new Set([...request.matchAll(explicitProjectId)].map(match => match[1]!))
  if (idHints.size > 1) throw new Error('AMBIGUOUS_PROJECT_SELECTION')
  if (
    !idHints.size
    && (!projectId || projectId === sourceProjectId)
    && !projectMarker.test(request.replace(inheritedProject, ''))
  ) return projectId ?? sourceProjectId
  const projects = await native.projects(sourceSessionId)
  const idHint = [...idHints][0]
  const matches = new Set(
    projects.filter(project => channelSwitchProjectNameMentioned(request, project.name)).map(
      project => project.projectId,
    ),
  )
  if (matches.size > 1) throw new Error('AMBIGUOUS_PROJECT_SELECTION')
  const namedProject = [...matches][0]
  const proposedName = projectId?.normalize('NFKC').trim().toLocaleLowerCase()
  const nameMatches = proposedName
    && projects.some(project =>
      project.projectId === namedProject && project.name.normalize('NFKC').trim().toLocaleLowerCase() === proposedName
    )
  if (nameMatches && projects.some(project => project.projectId === projectId && project.projectId !== namedProject)) {
    throw new Error('AMBIGUOUS_PROJECT_SELECTION')
  }
  if (idHint) {
    if (namedProject && namedProject !== idHint) throw new Error('AMBIGUOUS_PROJECT_SELECTION')
    if (
      !channelSwitchProjectIdMentioned(request, idHint)
      || !projects.some(project => project.projectId === idHint)
      || projectId && projectId !== sourceProjectId && projectId !== idHint && !nameMatches
    ) throw new Error('EXPLICIT_PROJECT_SELECTION_REQUIRED')
    return idHint
  }
  if (namedProject) {
    if (projectId && projectId !== sourceProjectId && projectId !== namedProject && !nameMatches) {
      throw new Error('EXPLICIT_PROJECT_SELECTION_REQUIRED')
    }
    return namedProject
  }
  if (projects.some(project => channelSwitchProjectNameMentioned(request, project.name, true))) {
    throw new Error('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  }
  const explicitName = specifiedProject.exec(request)?.slice(1).find(Boolean)
  if (explicitName && !inheritedName.test(explicitName) && explicitName !== projectId) {
    throw new Error('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  }
  if (projectId && channelSwitchProjectIdMentioned(request, projectId)) return projectId
  if (explicitName && !inheritedName.test(explicitName)) throw new Error('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  if (projectId && projectId !== sourceProjectId) throw new Error('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  return projectId ?? sourceProjectId
}
