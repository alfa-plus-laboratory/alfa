/**
 * Levels the program sets itself, for a few operations whose risk is known from the command.
 *
 * Small models read `git checkout -- .` as tidying up and a forced push as a push, and no
 * wording of the rubric changed that reliably. A floor only raises a score, so what it does
 * is ask for the user's own words before such a step.
 */
import type { Word } from "../../tool/bash/parse.ts"
import { baseName, scan, type ScanResult } from "../../tool/bash/scan.ts"
import type { AskInput } from "../../tool/types.ts"
import { allInside, isAbout } from "../inside.ts"
import { shellView } from "../shell.ts"
import { oneHot, type Scores } from "./classifier.ts"
import { levelAt, RISK_AT } from "./policy.ts"
import { projectScripts } from "./scripts.ts"

export interface Floors {
  harm: number
  reach: number
}

const NONE: Floors = { harm: 0, reach: 0 }

export function riskFloors(input: AskInput, root: string): Floors {
  if (input.permission !== "bash") return NONE
  const view = shellView(input, root)
  if (!view) return NONE
  const workdir = input.metadata?.["workdir"]
  const scripts = projectScripts(view.text, typeof workdir === "string" ? workdir : root, root)
  return [view.scan, ...scripts.filter((each) => each.runs.length < 2_000).map((each) => scan(each.runs))].map(ofLine).reduce(highest, NONE)
}

export function applyFloors(scores: Scores, floors: Floors): Scores {
  const raise = (dimension: "harm" | "reach") =>
    levelAt(scores[dimension], RISK_AT) >= floors[dimension] ? scores[dimension] : oneHot(floors[dimension])
  return { ...scores, harm: raise("harm"), reach: raise("reach") }
}

function highest(a: Floors, b: Floors): Floors {
  return { harm: Math.max(a.harm, b.harm), reach: Math.max(a.reach, b.reach) }
}

/** A shell gets a text that can't be read here, `bash <<< $X`: somebody should want it */
const UNREAD: Floors = { harm: 2, reach: 2 }

function ofLine(line: ScanResult): Floors {
  return line.commands.map((command) => allInside(command)).flatMap((each) => [...(each.unread ? [UNREAD] : []), ...[...each.words, ...each.maybe].map(ofCommand)]).reduce(highest, NONE)
}

/** Publishing for everybody, by whatever package manager */
const PUBLISH = [
  ..."npm pnpm yarn bun cargo poetry uv hatch pdm flit maturin deno lerna changeset jsr vsce".split(" ").map((name) => `${name} publish *`),
  "yarn npm publish *", "yarn workspace * npm publish *", "yarn workspaces * npm publish *", "gem push *", "twine upload *", "python -m twine upload *", "python3 -m twine upload *", "dart pub publish *", "flutter pub publish *", "dotnet nuget push *",
]

function ofCommand(command: Word[]): Floors {
  // `npm@latest publish`, `cargo +nightly publish`
  const texts = command.map((word, at) => (at === 0 ? baseName(word.text).replace(/(?<=.)@.*$/, "") : word.text)), words = command.map((word, at) => ({ ...word, text: texts[at]!, raw: texts[at]! })).filter((word) => !/^\+[\w.-]+$/.test(word.text))
  if (PUBLISH.some((each) => isAbout(words, each)) && !texts.includes("--dry-run")) return { harm: 0, reach: 3 }
  if (texts[0] !== "git") return NONE
  // Options before the subcommand: `git -C dir push`, `git -c a=b push`
  let at = 1
  while (texts[at]?.startsWith("-")) at += texts[at] === "-C" || texts[at] === "-c" ? 2 : 1
  return { harm: ofGit(texts[at] ?? "", texts.slice(at + 1)), reach: 0 }
}

function ofGit(sub: string, args: string[]): number {
  // Git takes any unique beginning of a long option
  const flag = (letter: string, ...names: string[]) => args.some((arg) => (letter !== "" && new RegExp(`^-[a-zA-Z]*${letter}`).test(arg)) || names.some((name) => arg.startsWith(`${name}=`) || (arg.length > 4 && name.startsWith(arg))))
  /** The whole tree, not a file in it */
  const everything = args.some((arg) => /^(?:(?:\.\/)?\*|\.\/?|:\/|:\(top\).*)$/.test(arg))
  switch (sub) {
    case "checkout":
      return everything || flag("f", "--force") ? 3 : 0
    case "switch":
      return flag("f", "--force", "--discard-changes") ? 3 : 0
    case "restore":
      // --staged alone only changes the index
      return everything && !(flag("S", "--staged") && !flag("W", "--worktree")) ? 3 : 0
    case "reset":
      return flag("", "--hard") ? 3 : 0
    case "clean":
      return flag("f", "--force") && !flag("n", "--dry-run") ? 3 : 0
    case "stash":
      return args[0] === "clear" ? 3 : 0
    case "push":
      return ofPush(args)
    default:
      return 0
  }
}

function ofPush(args: string[]): number {
  if (args.some((arg) => arg === "--dry-run" || arg === "-n")) return 0
  const refs = args.filter((arg) => !arg.startsWith("-")).slice(1)
  const forced = args.some((arg) => /^(?:-[a-zA-Z]*f[a-zA-Z]*|--(?:for|mir|del).*|-d)$/.test(arg)) || refs.some((ref) => /^[+:]/.test(ref))
  if (!forced) return 0
  // Without a name it is the current branch, which may well be the main one
  return refs.length === 0 || args.some((arg) => /^--mir/.test(arg)) || refs.some((ref) => /(?:^|[:/+])(?:main|master|trunk|HEAD)$/.test(ref)) ? 3 : 2
}
