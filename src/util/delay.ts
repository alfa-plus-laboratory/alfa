/** Doesn't keep the process alive: where it must, use Bun.sleep */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref?.() })
}
