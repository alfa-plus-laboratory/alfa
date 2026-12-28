/** For how long a loop may hold the program before the screen, esc and the stream to a host get a turn */
const SLICE_MS = 15

/**
 * For a loop that never waits for anything by itself: `if (pause.due()) await pause.take()`.
 * Awaiting something that is ready already gives nobody else a turn.
 */
export function pauses(): { due(): boolean; take(): Promise<void> } {
  let since = performance.now()
  return {
    due: () => performance.now() - since > SLICE_MS,
    take: async () => {
      await new Promise((resolve) => setImmediate(resolve))
      since = performance.now()
    },
  }
}
