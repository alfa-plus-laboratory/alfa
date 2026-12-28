/**
 * Levels the program sets itself, for a few operations whose risk is known from the command.
 *
 * Small models read `git checkout -- .` as tidying up and a forced push as a push, and no
 * wording of the rubric changed that reliably. A floor only raises a score, so what it does
 * is ask for the user's own words before such a step.
 */
import { baseName, scan, type ScanResult } from "../../tool/bash/scan.ts"
import type { AskInput } from "../../tool/types.ts"
import { allInside } from "../inside.ts"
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

function ofLine(line: ScanResult): Floors {
  return line.commands.map((command) => allInside(command)).flatMap((each) => [...each.words, ...each.maybe]).map(([name, ...rest]) => ofCommand([baseName(name?.text ?? ""), ...rest.map((word) => word.text)])).reduce(highest, NONE)
}

/** Publishing for everybody, by whatever package manager */
const PUBLISH = [
  /^(?:npm|pnpm|yarn|bun|cargo|poetry|uv|hatch|flit|deno|lerna) (?:(?:-\S+|npm) )*publish\b/,
  /^gem push\b/, /^(?:python3? -m )?twine upload\b/, /^vsce publish\b/,
]

function ofCommand(words: string[]): Floors {
  const text = words.join(" ")
  if (PUBLISH.some((each) => each.test(text)) && !/(?:^| )--dry-run(?: |$)/.test(text)) return { harm: 0, reach: 3 }
  if (words[0] !== "git") return NONE
  // Options before the subcommand: `git -C dir push`, `git -c a=b push`
  let at = 1
  while (words[at]?.startsWith("-")) at += words[at] === "-C" || words[at] === "-c" ? 2 : 1
  return { harm: ofGit(words[at] ?? "", words.slice(at + 1)), reach: 0 }
}

function ofGit(sub: string, args: string[]): number {
  const flag = (letter: string, ...names: string[]) => args.some((arg) => new RegExp(`^-[a-zA-Z]*${letter}`).test(arg) || names.some((name) => arg === name || arg.startsWith(`${name}=`)))
  /** The whole tree, not a file in it */
  const everything = args.some((arg) => /^(?:\.\/?|:\/|\*|:\(top\).*)$/.test(arg))
  switch (sub) {
    case "checkout":
      return everything || flag("f", "--force") ? 3 : 0
    case "switch":
      return flag("f", "--force", "--discard-changes") ? 3 : 0
    case "restore":
      // --staged alone only changes the index
      return everything && !(args.includes("--staged") && !args.includes("--worktree")) ? 3 : 0
    case "reset":
      return args.includes("--hard") ? 3 : 0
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
  const forced = args.some((arg) => /^(?:-[a-zA-Z]*f[a-zA-Z]*|--force|--force-with-lease(?:=.*)?|--force-if-includes|--mirror|--delete|-d)$/.test(arg)) || refs.some((ref) => /^[+:]/.test(ref))
  if (!forced) return 0
  // Without a name it is the current branch, which may well be the main one
  return refs.length === 0 || args.includes("--mirror") || refs.some((ref) => /(?:^|[:/+])(?:main|master|trunk|HEAD)$/.test(ref)) ? 3 : 2
}
