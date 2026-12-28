/**
 * Deciding whether a file is binary.
 *
 * Two passes: an extension denylist (fast, catches the vast majority) + sampling the
 * first 4KB (the fallback, catches files without an extension). The aim isn't
 * precision, it's to keep a 50MB .so from being stuffed whole into the model's context.
 */
import { openSync, readSync, closeSync } from "node:fs"
import { extname } from "node:path"

const BINARY_EXTENSIONS = new Set([
  // executables and object files
  ".exe", ".dll", ".so", ".dylib", ".a", ".o", ".obj", ".bin", ".wasm", ".class", ".pyc", ".pyo",
  // archives
  ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war", ".zst",
  // images / audio and video
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".tiff", ".avif", ".heic",
  ".mp3", ".mp4", ".wav", ".flac", ".ogg", ".avi", ".mov", ".mkv", ".webm",
  // documents / fonts / databases
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".ttf", ".otf", ".woff", ".woff2", ".eot",
  ".db", ".sqlite", ".sqlite3", ".mdb",
])

const SAMPLE_BYTES = 4096
/** If the share of non-printable bytes exceeds this, it's judged binary. */
const NONPRINTABLE_RATIO = 0.3

/** Media type of an image from its first bytes. undefined = not one of the four that providers take */
export function imageType(bytes: Uint8Array): string | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png"
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
  if (ascii(0, 4) === "GIF8") return "image/gif"
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp"
  return undefined
}

export function isBinaryPath(path: string): boolean {
  return BINARY_EXTENSIONS.has(extname(path).toLowerCase())
}

/** ⚠ Only for a regular file: opening a named pipe waits for its other end, for ever. undefined = it can't be read */
export function firstBytes(path: string, count: number): Uint8Array | undefined {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return undefined
  }
  try {
    const bytes = Buffer.alloc(count)
    return bytes.subarray(0, readSync(fd, bytes, 0, count, 0))
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}

/** ⚠ As firstBytes: only for a regular file */
export function isBinaryFile(path: string): boolean {
  if (isBinaryPath(path)) return true
  const sample = firstBytes(path, SAMPLE_BYTES)
  if (!sample || sample.length === 0) return false

  let nonPrintable = 0
  for (const byte of sample) {
    if (byte === 0) return true // a NUL is an instant veto
    // Allow \t \n \r and printable ASCII; >=0x80 is taken as UTF-8 multibyte and
    // not counted
    const printable = byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127) || byte >= 128
    if (!printable) nonPrintable++
  }
  return nonPrintable / sample.length > NONPRINTABLE_RATIO
}
