/** Retire idle sessions before admitting another page, preserving safe recovery when enabled. */
export async function makeManagerSessionRoom(
  sessions: ReadonlyMap<string, { readonly deadline: number }>,
  retire: (token: string, preserveResume: boolean) => Promise<boolean>,
  preserveResume: boolean,
): Promise<void> {
  for (const [token, session] of sessions) {
    if (session.deadline <= Date.now()) await retire(token, preserveResume)
  }
  while (sessions.size >= 16) await retire(sessions.keys().next().value!, preserveResume)
}
