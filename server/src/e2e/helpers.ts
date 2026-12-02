export type Cell = string | number | undefined

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const range = (count: number) => Array.from({ length: count }, (_, index) => index)

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let offset = 0; offset < items.length; offset += size) out.push(items.slice(offset, offset + size))
  return out
}

export async function inChunks<T, R>(items: T[], size: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (const [chunkIndex, slice] of chunk(items, size).entries()) {
    out.push(...(await Promise.all(slice.map((item, index) => fn(item, chunkIndex * size + index)))))
  }
  return out
}

export const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0)

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

export const maxOf = (values: number[]) => values.reduce((max, value) => Math.max(max, value), values.length ? -Infinity : 0)
export const minOf = (values: number[]) => values.reduce((min, value) => Math.min(min, value), values.length ? Infinity : 0)
export const round = (value: number, digits = 2) => Number(value.toFixed(digits))
export const perSecond = (count: number, ms: number) => (ms > 0 ? round(count / (ms / 1000)) : 0)

export function table(title: string, headers: string[], rows: Cell[][]): void {
  const text = rows.map((row) => row.map((cell) => (cell === undefined ? '-' : typeof cell === 'number' ? (Number.isInteger(cell) ? String(cell) : cell.toFixed(2)) : cell)))
  const widths = headers.map((header, column) => Math.max(header.length, ...text.map((row) => (row[column] ?? '').length)))
  const line = (cells: string[]) => cells.map((cell, column) => cell.padEnd(widths[column])).join('  ')
  console.log(`\n${title}`)
  console.log(line(headers))
  console.log(widths.map((width) => '-'.repeat(width)).join('  '))
  for (const row of text) console.log(line(row))
}
