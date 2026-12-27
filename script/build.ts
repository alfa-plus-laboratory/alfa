/**
 * The one definition of how the shipped binary is built. `bun run build`, the workflows and
 * the tests all go through this file: several of these flags are the only thing between a
 * user and a real failure, and a second copy of the list is how one of them goes missing.
 *
 *   bun script/build.ts [--target linux-x64] [--outfile path]     ALFA_AOT=0 turns AOT off
 *
 * Bun's ahead-of-time compiler halves start-up time and memory, but it is new and can only
 * build for the machine it runs on. Bytecode is the fallback for both cases.
 */
import { parseArgs } from "node:util"
import pkg from "../package.json"
import { assetName, currentPlatform } from "../src/update/release.ts"

/** The platforms a release carries */
export const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64"]

/**
 * Baked into the binary as if typed on its command line. Without --no-warnings Bun prints
 * process warnings straight to fd 2, over the input box (see src/util/warnings.ts).
 */
export const EXEC_ARGV = ["--no-warnings"]

/**
 * ★ Bun reads bunfig.toml and .env from the folder the program is started in unless told
 *   not to. A bunfig.toml can run a script inside this process before the trust question,
 *   and a .env can point a provider, and the user's key, at another server. AOT builds
 *   already default to off; bytecode builds do not, so both are always spelled out.
 */
const ALWAYS = [
  "--compile",
  "--no-compile-autoload-bunfig",
  "--no-compile-autoload-dotenv",
  `--compile-exec-argv=${EXEC_ARGV.join(" ")}`,
]

/** Extensions are imported from the user's disk; without the second flag that throws */
const AOT = ["--aot", "--aot-allow-code-from-disk"]

const BYTECODE = ["--minify", "--bytecode", "--format=esm"]

export function buildFlags(target: string, options: { aot: boolean; host: string | undefined }): string[] {
  if (options.aot && target === options.host) return [...ALWAYS, ...AOT]
  return [...ALWAYS, ...BYTECODE, `--target=bun-${target}`]
}

if (import.meta.main) {
  const host = currentPlatform()?.key
  const { values } = parseArgs({ options: { target: { type: "string" }, outfile: { type: "string" } } })
  const target = values.target ?? host
  if (!target || !TARGETS.includes(target)) {
    console.error(`cannot build for ${target ?? `${process.platform}/${process.arch}`} — pass --target ${TARGETS.join(" | ")}`)
    process.exit(1)
  }
  // An older Bun ignores the flags it doesn't know and quietly builds something else
  if (!Bun.semver.satisfies(Bun.version, pkg.engines.bun)) {
    console.error(`building needs bun ${pkg.engines.bun}, this is ${Bun.version}`)
    process.exit(1)
  }
  const outfile = values.outfile ?? "bin/alfa-bin"
  const flags = buildFlags(target, { aot: process.env["ALFA_AOT"] !== "0", host })
  console.log(`${assetName({ key: target, ext: "" })}: bun ${Bun.version} build ${flags.join(" ")}`)
  const { exitCode } = Bun.spawnSync(
    [process.execPath, "build", ...flags, `--outfile=${outfile}`, "src/cli/main.ts"],
    { cwd: `${import.meta.dir}/..`, stdio: ["ignore", "inherit", "inherit"] },
  )
  process.exit(exitCode)
}
