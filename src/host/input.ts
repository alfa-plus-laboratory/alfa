/** stdin of a run that isn't a terminal: lines from a driver, or text to go with a prompt */

/** Longer than any message with pictures. A line without an end must not eat the memory */
const MAX_LINE = 64_000_000
/** Some callers leave a pipe open that nobody ever writes to */
const FIRST_BYTE_MS = 3_000
const MAX_TEXT = 10_000_000

/** @param dropped told about a line that was too long to keep */
export async function* inputLines(input: AsyncIterable<Uint8Array | string>, dropped: () => void = () => {}): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let pieces: string[] = [], size = 0
  for await (const chunk of input) {
    let text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
    for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n")) {
      pieces.push(text.slice(0, at))
      size += at
      text = text.slice(at + 1)
      const line = pieces.join("")
      pieces = []
      if (size > MAX_LINE) dropped()
      else yield line
      size = 0
    }
    size += text.length
    // Past the limit only the length counts
    if (size <= MAX_LINE) pieces.push(text)
  }
  const rest = pieces.join("") + decoder.decode()
  if (size > MAX_LINE) dropped()
  else if (rest.length > 0) yield rest
}

/** Everything that was piped in; "" for a terminal, and for a pipe that stays silent */
export async function pipedText(input: NodeJS.ReadStream): Promise<string> {
  if (input.isTTY) return ""
  const chunks: string[] = []
  let size = 0
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder()
    const done = () => {
      clearTimeout(timer)
      input.pause()
      input.removeAllListeners("data").removeAllListeners("end").removeAllListeners("error")
      // Or the open pipe keeps the process alive after the answer
      input.unref?.()
      resolve(chunks.join(""))
    }
    const timer = setTimeout(done, FIRST_BYTE_MS)
    input.on("data", (chunk: Uint8Array | string) => {
      clearTimeout(timer)
      size += chunk.length
      if (size > MAX_TEXT) {
        reject(new Error(`More than ${MAX_TEXT / 1_000_000} MB on stdin. Save it to a file and name the file in the prompt.`))
        input.destroy()
        return
      }
      chunks.push(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }))
    })
    input.on("end", done)
    input.on("error", done)
  })
}
