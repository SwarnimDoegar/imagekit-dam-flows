import { join } from 'node:path'

export const workflowBundle = (workflowsPath: string, file: string) => ({ workflowsPath, codePath: join(__dirname, '..', file) })

export const ENGINE_WORKFLOWS = workflowBundle(require.resolve('../orchestrator/workflows'), 'workflow-bundle.js')
