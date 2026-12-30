import type { CordisXNativeGroupSummary, CordisXNativeProjectSummary } from '../platform-contracts.js'
import type { LocalIndexedSession } from './types.js'

export function isPinnedSectionLabel(name: string | undefined): boolean {
  if (!name) return false
  const lower = name.trim().toLocaleLowerCase()
  return lower === 'pinned' || lower === '置顶' || lower === 'starred'
}

export function mergeCompleteGroupsAndProjects(
  sessions: readonly LocalIndexedSession[],
  rawGroups: readonly CordisXNativeGroupSummary[],
  rawProjects: readonly CordisXNativeProjectSummary[],
): {
  readonly groups: readonly CordisXNativeGroupSummary[]
  readonly projects: readonly CordisXNativeProjectSummary[]
} {
  const seenGroupNames = new Set<string>()
  const groups: CordisXNativeGroupSummary[] = []
  for (const grp of rawGroups) {
    if (isPinnedSectionLabel(grp.name)) continue
    const lower = grp.name.trim().toLocaleLowerCase()
    if (!lower || seenGroupNames.has(lower)) continue
    seenGroupNames.add(lower)
    groups.push(grp)
  }

  const seenProjectNames = new Set<string>()
  const projects: CordisXNativeProjectSummary[] = []
  for (const proj of rawProjects) {
    const lower = proj.name.trim().toLocaleLowerCase()
    if (!lower || seenProjectNames.has(lower)) continue
    seenProjectNames.add(lower)
    projects.push(proj)
  }

  for (const session of sessions) {
    if (!session.topLevel || session.archived) continue
    if (session.groupName && !isPinnedSectionLabel(session.groupName)) {
      const lower = session.groupName.trim().toLocaleLowerCase()
      if (lower && !seenGroupNames.has(lower)) {
        seenGroupNames.add(lower)
        groups.push({
          id: session.groupId ?? `group:${lower}`,
          name: session.groupName.trim(),
          runtime: session.runtime,
        })
      }
    }
    if (session.projectName) {
      const lower = session.projectName.trim().toLocaleLowerCase()
      if (lower && !seenProjectNames.has(lower)) {
        seenProjectNames.add(lower)
        projects.push({
          id: session.projectId ?? `cwd:${session.cwd}`,
          name: session.projectName.trim(),
          ...(session.cwd && session.cwd !== '/' ? { rootPath: session.cwd } : {}),
        })
      }
    }
  }

  return { groups, projects }
}
