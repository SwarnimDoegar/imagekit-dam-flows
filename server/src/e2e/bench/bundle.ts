import { workflowBundle } from '../../engine/workflow-bundle'

export const BENCH_WORKFLOWS = workflowBundle(require.resolve('./workflows'), 'bench-workflow-bundle.js')
