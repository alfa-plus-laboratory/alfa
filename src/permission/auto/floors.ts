/**
 * Levels the program sets itself, for a few operations whose risk is known from the command.
 *
 * Small models read `git checkout -- .` as tidying up and a forced push as a push, and no
 * wording of the rubric changed that reliably. A floor only raises a score, so what it does
 * is ask for the user's own words before such a step.
 */
import type { ShellCommand, Word } from "../../tool/bash/parse.ts"
import { isPlain, scan } from "../../tool/bash/scan.ts"
import type { AskInput } from "../../tool/types.ts"
import { allInside, isAbout, mayBe, several } from "../inside.ts"
import { programName } from "../programs.ts"
import { shellView, withValues } from "../shell.ts"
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
  const given = input.metadata?.["workdir"], workdir = typeof given === "string" ? given : root, commands = withValues(view.scan, workdir, root)
  // `X=ship; npm run $X`
  const text = commands.every((each, at) => each === view.scan.commands[at]) ? view.text : commands.map((each) => each.words.map((word) => word.raw).join(" ")).join("\n")
  const scripts = projectScripts(text, workdir, root).filter((each) => each.runs.length < 2_000).flatMap((each) => withValues(scan(each.runs), workdir, root))
  return [...commands, ...scripts].map(ofLine).reduce(highest, NONE)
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

function ofLine(command: ShellCommand): Floors {
  const { words, maybe, unread } = allInside(command)
  return [...(unread ? [UNREAD] : []), ...[...words, ...maybe].map(ofCommand)].reduce(highest, NONE)
}

/** For everybody, by whatever package manager */
const PUBLISH = [
  ..."npm pnpm yarn bun cargo poetry uv hatch pdm flit maturin deno jsr lerna changeset rush vsce ovsx".split(" ").map((name) => `${name} publish *`), "yarn npm publish *", "pnpm recursive publish *", "npm unpublish *", "np *", "release-it *", "semantic-release *",
  "nx release *", "gem push *", "gem release *", "twine upload *", "python -m twine upload *", "python3 -m twine upload *", "python -m flit publish *", "python3 -m flit publish *", "cargo release *", "cargo smart-release *", "cargo workspaces publish *",
  "dart pub publish *", "flutter pub publish *", "dotnet nuget push *", "nuget push *", "mix hex.publish *", "pod trunk push *", "conda publish *", "anaconda upload *", "snapcraft upload *",
  ..."docker podman nerdctl buildah crane helm oras".split(" ").map((name) => `${name} push *`), "docker compose push *", "podman compose push *", "docker image push *", "docker manifest push *", "ko build *", "ko publish *", "goreleaser release *", "gh release create *", "glab release create *",
]
/** These run any number of tasks, and the one that publishes may stand anywhere: `./mvnw -B clean deploy`, `gradle :lib:publishPlugins` */
const TASKS: Record<string, RegExp> = {
  mvn: /^(?:deploy|(?:[\w.-]+:)*deploy(?:-file)?|release:perform)$/, gradle: /^(?:[\w:.-]*:)?(?:publish(?!\w*ToMavenLocal)\w*|upload(?:Archives|\w*Release\w*)|closeAndRelease\w*)$/,
  sbt: /^(?:[\w./-]*\/)?(?:publish|publishSigned|sonatypeRelease)$/, lein: /^deploy$/, rake: /^release$/, nx: /(?:^|:)publish$/, turbo: /(?:^|#)publish$/, yarn: /^publish$/,
}
const SAME: Record<string, string> = { mvnw: "mvn", gradlew: "gradle" }
/** It builds, and sends what it built to where others get it */
const PUSHES = /^--push(?:=true)?$|\b(?:push=true|type=registry)\b/
const HARMLESS = /^--(?:dry-run(?:=(?!false).*)?|snapshot)$/

function publishes(words: readonly Word[], texts: readonly string[], program: string): number {
  if (texts.some((text) => HARMLESS.test(text))) return 0
  const kind = Object.hasOwn(SAME, program) ? SAME[program]! : program, task = Object.hasOwn(TASKS, kind) ? TASKS[kind] : undefined
  // `yarn workspace a publish`, and not `yarn run publish`, which is a script
  if (task && (program !== "yarn" || /^workspaces?$/.test(texts[1] ?? "")) && texts.slice(1).some((text) => task.test(text))) return 3
  if (/^(?:docker|docker-compose|podman|nerdctl|buildx)$/.test(program) && texts.some((text) => PUSHES.test(text))) return 3
  if (PUBLISH.some((each) => isAbout(words, each))) return 3
  // `npm $X`, `$X publish`: nobody can tell, so somebody should want it. ⚠ What `xargs` and a pattern put there may be anything, and is only a name
  const isKnown = words[0] !== undefined && isPlain(words[0])
  return PUBLISH.some((each) => each.split(" ").slice(1, -1).some((word) => isKnown || texts.includes(word)) && mayBe(words, each)) ? 2 : 0
}

function ofCommand(words: Word[]): Floors {
  const texts = words.map((word) => word.text), program = programName(texts[0] ?? ""), reach = publishes(words, texts, program)
  if (program !== "git") return { harm: 0, reach }
  // Options before the subcommand: `git -C dir push`, `git -c a=b push`
  let at = 1
  while (texts[at]?.startsWith("-")) at += texts[at] === "-C" || texts[at] === "-c" ? 2 : 1
  return { harm: Math.max(ofGit(texts[at] ?? "", texts.slice(at + 1)), hides(words[at], words.slice(at + 1)) ? 2 : 0), reach }
}

/** `git $X`, `git push $X origin main`, `xargs git checkout --`: whether it throws something away shows only when it runs */
function hides(sub: Word | undefined, rest: readonly Word[]): boolean {
  if (sub === undefined) return false
  if (!isPlain(sub)) return true
  if (sub.text === "restore" && onlyIndex(rest.map((word) => word.text))) return false
  const from = sub.text === "checkout" ? rest.findIndex((word) => word.text === "--") : /^(?:push|restore)$/.test(sub.text) ? 0 : -1
  return from >= 0 && rest.slice(from).some((word, at) => !isPlain(word) && !word.glob && (sub.text !== "push" || at === 0 || several(word)))
}

/** Git takes any unique beginning of a long option */
const has = (args: readonly string[], letter: string, ...names: string[]): boolean => args.some((arg) => (letter !== "" && new RegExp(`^-[a-zA-Z]*${letter}`).test(arg)) || names.some((name) => arg.startsWith(`${name}=`) || (arg.length > 4 && name.startsWith(arg))))
/** `git restore --staged` alone leaves the files as they are */
const onlyIndex = (args: readonly string[]): boolean => has(args, "S", "--staged") && !has(args, "W", "--worktree")

function ofGit(sub: string, args: string[]): number {
  const flag = (letter: string, ...names: string[]) => has(args, letter, ...names)
  /** The whole tree, not a file in it */
  const everything = args.some((arg) => /^(?:(?:\.\/)?\*|\.\/?|:\/|:\(top\).*|:(?:!|\^|\(exclude\)).*)$/.test(arg))
  switch (sub) {
    case "checkout":
      return everything || flag("f", "--force") ? 3 : 0
    case "switch":
      return flag("f", "--force", "--discard-changes") ? 3 : 0
    case "restore":
      return everything && !onlyIndex(args) ? 3 : 0
    case "reset":
      return flag("", "--hard") ? 3 : 0
    case "clean":
      return flag("f", "--force") && !flag("n", "--dry-run") ? 3 : 0
    case "stash":
      return args[0] === "clear" ? 3 : 0
    case "worktree":
      return args[0] === "remove" && flag("f", "--force") ? 3 : 0
    case "checkout-index":
      return flag("f", "--force") && (flag("a", "--all") || everything) ? 3 : 0
    case "push": case "send-pack":
      return ofPush(args)
    default:
      return 0
  }
}

function ofPush(args: string[]): number {
  if (args.some((arg) => arg === "--dry-run" || arg === "-n")) return 0
  const refs = args.filter((arg) => !arg.startsWith("-")).slice(1)
  const forced = args.some((arg) => /^(?:-[a-zA-Z]*f[a-zA-Z]*|--(?:for|mir|del|pru).*|-d)$/.test(arg)) || refs.some((ref) => /^[+:]/.test(ref))
  if (!forced) return 0
  // Without a name it is the current branch, which may well be the main one
  return refs.length === 0 || args.some((arg) => /^--mir/.test(arg)) || refs.some((ref) => /(?:^|[:/+])(?:main|master|trunk|HEAD)$/.test(ref)) ? 3 : 2
}
