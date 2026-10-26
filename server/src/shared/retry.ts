export async function retry<T>(label: string, fn: () => Promise<T>, attempts = 60, delayMs = 2000): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      console.log(`[${label}] not ready (attempt ${attempt}/${attempts}): ${error instanceof Error ? error.message : error}`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
  throw lastError
}
