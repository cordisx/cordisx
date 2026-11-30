const { EVENT, BROWSER, FULL, NODE_ALL } = process.env
const projects = ['core', 'renderer', 'integration']
if (EVENT === 'push' || BROWSER === 'true') projects.push('browser')

const matrix = { project: projects }
// Affected PRs use Vitest's dynamic test selection and remain unsharded.
// Full suites have a stable file set that Vitest can partition across runners.
if (EVENT === 'push' || FULL === 'true' || NODE_ALL === 'true') {
  matrix.exclude = [{ project: 'integration' }]
  matrix.include = [
    { project: 'integration', shard: '1/4', shard_id: '1' },
    { project: 'integration', shard: '2/4', shard_id: '2' },
    { project: 'integration', shard: '3/4', shard_id: '3' },
    { project: 'integration', shard: '4/4', shard_id: '4' },
  ]
}

console.log(`matrix=${JSON.stringify(matrix)}`)
