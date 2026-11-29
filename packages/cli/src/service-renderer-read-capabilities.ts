/** Read-only capabilities the service can authorize while a Web graph is staged. */
export const serviceRendererReviewedReadCapabilities: ReadonlySet<string> = new Set([
  'models.read',
  'tasks.catalog.read',
])
