import type { ConditionOperator } from './flow'

export const OPERATOR_VALUES: ConditionOperator[] = ['equals', 'not_equals', 'greater_than', 'less_than', 'contains', 'exists']

export function compareValues(operator: ConditionOperator, left: unknown, right: unknown): boolean {
  switch (operator) {
    case 'equals':
      return String(left) === String(right)
    case 'not_equals':
      return String(left) !== String(right)
    case 'greater_than':
      return Number(left) > Number(right)
    case 'less_than':
      return Number(left) < Number(right)
    case 'contains':
      return Array.isArray(left) ? left.map(String).includes(String(right)) : String(left ?? '').includes(String(right))
    case 'exists':
      return left !== undefined && left !== null && left !== ''
    default:
      throw new Error(`Unknown operator ${String(operator)}`)
  }
}
