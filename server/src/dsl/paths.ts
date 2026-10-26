const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const WHOLE_TEMPLATE = /^\{\{\s*([^{}]+?)\s*\}\}$/
const EMBEDDED_TEMPLATE = /\{\{\s*([^{}]+?)\s*\}\}/g
const SEGMENT = /^[A-Za-z0-9_$-]+$/

export function pathSegments(path: string): string[] {
  return path.split('.').flatMap((segment) => segment.split(/\[(\d+)\]/).filter(Boolean))
}

export function checkPath(path: string): string | undefined {
  const segments = pathSegments(path)
  if (segments.length === 0) return 'The path is empty'
  const bad = segments.find((segment) => FORBIDDEN_KEYS.has(segment) || !SEGMENT.test(segment))
  return bad === undefined ? undefined : `"${bad}" cannot be used in a data path`
}

export function lookupPath(root: unknown, path: string): unknown {
  let current: unknown = root
  for (const segment of pathSegments(path)) {
    if (FORBIDDEN_KEYS.has(segment)) {
      throw new Error(`Forbidden key "${segment}" in template path "${path}"`)
    }
    if (current === null || typeof current !== 'object') {
      return undefined
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) {
    return ''
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

export function wholeTemplatePath(value: unknown): string | undefined {
  return typeof value === 'string' ? value.match(WHOLE_TEMPLATE)?.[1] : undefined
}

export function resolveTemplates(value: unknown, context: unknown): unknown {
  if (typeof value === 'string') {
    const whole = wholeTemplatePath(value)
    if (whole) {
      return lookupPath(context, whole)
    }
    return value.replace(EMBEDDED_TEMPLATE, (_, path: string) => stringify(lookupPath(context, path)))
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplates(item, context))
  }
  if (value !== null && typeof value === 'object') {
    const resolved: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Forbidden key "${key}" in step input`)
      }
      resolved[key] = resolveTemplates(item, context)
    }
    return resolved
  }
  return value
}

export function renameStepReferences(value: string, from: string, to: string): string {
  return value.replace(new RegExp(`(\\{\\{\\s*steps\\.)${from}(?=[.\\s}\\[])`, 'g'), `$1${to}`)
}
