/** Read-only capabilities the service can authorize while a Web graph is staged. */
export const serviceRendererReviewedReadCapabilities: ReadonlySet<string> = new Set([
  'models.read',
  'tasks.catalog.read',
])

/** These operations are available to an admitted Web graph through the service. */
export const serviceRendererReviewedInstallCapabilities: ReadonlySet<string> = new Set([
  ...serviceRendererReviewedReadCapabilities,
  'tasks.content.read',
  'tasks.create',
  'tasks.control',
  'turns.submit',
  'turns.control',
])
