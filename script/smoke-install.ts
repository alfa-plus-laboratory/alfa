/**
 * Runs the install scripts against a release folder served from this machine.
 *
 *   bun script/smoke-install.ts dist       after script/release-assets.ts dist
 *
 * install.ps1 has no other coverage: it was once broken for every user, and only a real
 * Windows machine could have shown it. On Windows both shells run it, because Windows
 * PowerShell 5.1 (what a stock machine has) and PowerShell 7 differ in how they download.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { assetName, currentPlatform } from "../src/update/release.ts"

export interface Installed {
  code: number | null
  output: string
  /** Files the script asked for, in order */
  asked: string[]
  /** The installed program, or undefined if nothing was installed */
  file: Buffer | undefined
}

/**
 * Serve `dir` and run one installer against it.
 *
 * @param answer changes what the server says for a file: a status instead of the file, or
 *   other content. undefined = serve it as it is.
 */
export async function install(options: {
  dir: string
  shell: string[]
  answer?: (name: string) => number | Uint8Array | undefined
  env?: Record<string, string>
}): Promise<Installed> {
  const root = mkdtempSync(join(tmpdir(), "alfa-install-"))
  const asked: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const name = new URL(request.url).pathname.slice(1)
      asked.push(name)
      const other = options.answer?.(name)
      const headers = { "content-type": "application/octet-stream" }
      if (typeof other === "number") return new Response("", { status: other })
      if (other) return new Response(other as Uint8Array<ArrayBuffer>, { headers })
      const file = join(options.dir, name)
      return existsSync(file) ? new Response(Bun.file(file), { headers }) : new Response("", { status: 404 })
    },
  })
  try {
    const env: Record<string, string | undefined> = { ...process.env }
    for (const key of Object.keys(env)) if (key.startsWith("ALFA_")) delete env[key]
    const child = Bun.spawn(options.shell, {
      env: { ...env, ALFA_BASE_URL: server.url.href, ALFA_INSTALL_DIR: join(root, "bin"), ...options.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    const program = join(root, "bin", process.platform === "win32" ? "alfa.exe" : "alfa")
    return { code: child.exitCode, output: out + err, asked, file: existsSync(program) ? readFileSync(program) : undefined }
  } finally {
    await server.stop(true)
    // Windows may still hold a program that has just run; a leftover in temp is no failure
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    } catch {}
  }
}

if (import.meta.main) {
  const dir = resolve(process.argv[2] ?? "dist")
  const repo = join(import.meta.dir, "..")
  const name = assetName(currentPlatform()!)
  const built = readFileSync(join(dir, name))
  const { version } = await Bun.file(join(repo, "package.json")).json()
  const ps = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(repo, "install.ps1")]
  const shells = process.platform === "win32" ? [["powershell", ...ps], ["pwsh", ...ps]] : [["sh", join(repo, "install.sh")]]

  const cases = [
    { what: "installs from the .gz", asked: `checksums.txt ${name}.gz`, good: true },
    { what: "falls back to the raw file", asked: `checksums.txt ${name}.gz ${name}`, good: true, answer: (file: string) => (file.endsWith(".gz") ? 404 : undefined) },
    { what: "refuses a damaged download", asked: `checksums.txt ${name}.gz`, good: false, answer: (file: string) => (file.endsWith(".gz") ? Buffer.from("damaged") : undefined) },
  ]
  for (const shell of shells) {
    for (const { what, asked, good, answer } of cases) {
      const result = await install({ dir, shell, ...(answer ? { answer } : {}) })
      const ok =
        result.asked.join(" ") === asked &&
        (good
          ? result.code === 0 && result.file?.equals(built) === true && new RegExp(`version\\s+${version}`).test(result.output)
          : result.code !== 0 && result.file === undefined && /checksum[\s|]+mismatch/.test(result.output))
      console.log(`  ${ok ? "ok " : "FAILED"}  ${shell[0]}: ${what}`)
      if (!ok) {
        console.error({ code: result.code, asked: result.asked, installed: result.file?.length }, `\n${result.output}`)
        process.exitCode = 1
      }
    }
  }
}
