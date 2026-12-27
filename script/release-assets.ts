/**
 * Turns a folder of built binaries into what a release carries:
 *
 *   bun script/release-assets.ts dist
 *
 * Every binary is published twice, raw and as `.gz`. The installers and `alfa upgrade` take
 * the `.gz`, less than half the download. The raw files stay because versions up to 0.19.x
 * know no other name: drop them and those installs can never upgrade again.
 *
 * The install scripts ship with the binaries so that a script fetched from a release always
 * matches the files next to it. NOTICE and LICENSE ship because compiling strips every
 * dependency's copyright line; without them the release would breach their licences.
 */
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

const REPO = join(import.meta.dir, "..")

/** @returns the content of checksums.txt */
export function prepareRelease(dir: string): string {
  const binaries = readdirSync(dir).filter((name) => /^alfa-[a-z0-9-]+(\.exe)?$/.test(name))
  if (binaries.length === 0) throw new Error(`no binaries in ${dir}`)
  for (const name of binaries) writeFileSync(join(dir, `${name}.gz`), gzipSync(readFileSync(join(dir, name)), { level: 9 }))
  const lines = binaries
    .flatMap((name) => [name, `${name}.gz`])
    .sort()
    .map((name) => `${new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, name))).digest("hex")}  ${name}\n`)
  writeFileSync(join(dir, "checksums.txt"), lines.join(""))
  for (const name of ["install.sh", "install.ps1", "LICENSE", "NOTICE"]) copyFileSync(join(REPO, name), join(dir, name))
  return lines.join("")
}

if (import.meta.main) process.stdout.write(prepareRelease(process.argv[2] ?? "dist"))
