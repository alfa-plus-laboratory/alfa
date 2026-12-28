/**
 * The command line: what `alfa --help` says, and what is refused before anything is read,
 * sent or stored.
 */
import { parseArgs } from "node:util"
import { PRODUCT, programName } from "../env/program.ts"
import { isUUID } from "../host/stream-json.ts"
import { isReasoningEffort, REASONING_EFFORTS } from "../llm/types.ts"
import { MODE_NAMES, type ModeChoice, parseMode, WIRE_MODES } from "../permission/mode.ts"
import { VERSION } from "../update/release.ts"
import { setColorEnabled, theme } from "./theme.ts"

/**
 * Help is built on the fly rather than hard-coded as a constant: the name in the command
 * examples has to match the one the user just typed. See env/program.ts — it may be
 * invoked under another name.
 */
function usage(): string {
  const me = programName()
  return `${PRODUCT} ${VERSION}${me === PRODUCT ? "" : ` (as ${me})`}

Usage:
  ${me} [options]              start an interactive session
  ${me} -p "<prompt>"          run one prompt and exit; text piped in is added to it
  ${me} auth <cmd>             manage saved API credentials
  ${me} upgrade [--force]      replace this binary with the latest release
                              (also /upgrade inside a session)
  ${me} uninstall              remove alfa and everything it stored
                              (lists what goes first; add "confirm" to do it)
  ${me} host <op>              for programs that manage alfa: JSON in, JSON out

Options:
  -p, --prompt <text>   non-interactive: run once, print the answer, exit
  -m, --model <spec>    provider/model (default: $ALFA_MODEL)
  -c, --cwd <dir>       working directory (default: current)
      --continue        pick up the most recent session in this directory
      --resume [id]     go on with this session; without an id, choose from a list
      --session-id <id> id of the new session, a UUID
      --fork-session    with --resume or --continue: go on in a copy
      --report <path>   write the figures of this run to a JSON file
      --thinking        enable extended thinking where supported
      --effort <level>  none | low | medium | high | xhigh | max (default: the model's)
      --reasoning       show the model's reasoning as it streams
      --no-color        disable ANSI colors
      --no-markdown     print the model's replies as raw text
      --permission <m>  confirm | default | acceptEdits | plan | auto (shift-tab
                        switches between these), or bypass | dontAsk
      --permission-mode <m>
                        the same, by the names other programs use:
                        default | acceptEdits | plan | auto | bypassPermissions | dontAsk
      --trust           use this folder's instruction files, for this run
      --append-system-prompt <text>
                        added to the end of the system prompt
      --max-turns <n>   model requests per prompt at most
      --output-format <f>
                        with -p: text | json | stream-json
      --input-format <f>
                        text | stream-json (JSON lines from a program, both ways)
      --endpoint-stdin  the first line of stdin names the model server to use
  -h, --help            show this help
  -v, --version         print version

Interactive keys:
  enter                 send; while it works, it sees the message at its next step
  ctrl-j / alt-enter    newline
  ctrl-l                redraw the screen
  ctrl-v                paste an image from the clipboard (also: @image.png)
  esc                   interrupt the current turn
  /detail               show a tool call in full
  shift-tab             next permission mode
  /                     commands
  ctrl-c                clear input; twice on an empty line to exit

Credentials:
  ${me} auth login             save a provider and its key
  ${me} auth list              show the providers, keys masked

  Environment variables always override stored values:
    ANTHROPIC_API_KEY  [ANTHROPIC_BASE_URL]
    OPENAI_API_KEY     [OPENAI_BASE_URL]
    ALFA_KEY_<NAME>  [ALFA_BASE_URL_<NAME>]
    ALFA_MODEL
`
}

/** A wrong command line stops here: nothing is read, sent or stored */
export function refuse(why: string): number {
  process.stderr.write(theme.red(`${why}\n`) + theme.dim(`\n${programName()} --help\n`))
  return 2
}

/** The command line as main() needs it, or the exit code if there is nothing to start */
export function parseFlags(argv: string[]) {
  let parsed
  try {
    parsed = parseArgs({
      args: withOptionalValues(argv),
      options: {
        report: { type: "string" },
        prompt: { type: "string", short: "p" },
        model: { type: "string", short: "m" },
        cwd: { type: "string", short: "c" },
        thinking: { type: "boolean", default: false },
        effort: { type: "string" },
        reasoning: { type: "boolean", default: false },
        // ⚠ Node's parseArgs does **not support** automatic --no-xxx negation (with no hint
        //   whatsoever; it just reports "Unknown option"). To get --no-color you must
        //   declare a no-color explicitly. If help lists it but it isn't declared, a user
        //   typing it as shown gets an error — this project has been bitten once already.
        "no-color": { type: "boolean", default: false },
        // Same as above: every --no-xxx must be declared explicitly
        // Without effect since the full-screen view went. Accepted, because old aliases have them
        "no-mouse": { type: "boolean", default: false },
        plain: { type: "boolean", default: false },
        "no-markdown": { type: "boolean", default: false },
        // Both are long options only: -c is already --cwd, and making a -c mean --continue
        // would trade one letter for a whole class of "I thought it changed directory"
        // accidents
        continue: { type: "boolean", default: false },
        resume: { type: "string" },
        "session-id": { type: "string" },
        "fork-session": { type: "boolean", default: false },
        permission: { type: "string" },
        "permission-mode": { type: "string" },
        trust: { type: "boolean", default: false },
        "append-system-prompt": { type: "string" },
        "max-turns": { type: "string" },
        "input-format": { type: "string" },
        "output-format": { type: "string" },
        "endpoint-stdin": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
      allowPositionals: true,
    })
  } catch (error) {
    // The rest of parseArgs' sentence is about positional arguments, which there are none of
    return refuse((error as Error).message.split(". To specify")[0]!)
  }

  const flags = parsed.values
  if (flags.help) {
    process.stdout.write(usage())
    return 0
  }
  if (flags.version) {
    process.stdout.write(`${VERSION}\n`)
    return 0
  }

  // ★ A stray word is no detail to skip over. `alfa hots probe` used to start a session, and
  //   what the caller piped in, a key included, went to the model as the first message
  if (parsed.positionals.length > 0) return refuse(`Unknown command "${parsed.positionals[0]}".`)
  const inputFormat = flags["input-format"] ?? "text", outputFormat = flags["output-format"] ?? "text"
  if (!["text", "stream-json"].includes(inputFormat)) return refuse(`Unknown input format "${inputFormat}". Try: text, stream-json`)
  if (!["text", "json", "stream-json"].includes(outputFormat)) return refuse(`Unknown output format "${outputFormat}". Try: text, json, stream-json`)
  const driven = inputFormat === "stream-json"
  if (driven && outputFormat !== "stream-json") return refuse("--input-format stream-json needs --output-format stream-json.")
  if (driven && flags.prompt !== undefined) return refuse("--input-format stream-json takes its prompts from stdin, not from -p.")
  const newSession = flags["session-id"], resume = flags.resume, fork = flags["fork-session"] === true
  if (newSession !== undefined && !isUUID(newSession)) return refuse("--session-id must be a UUID.")
  if (fork && !resume && flags.continue !== true) return refuse("--fork-session needs --resume <id> or --continue.")
  if (newSession !== undefined && (resume !== undefined || flags.continue === true) && !fork) return refuse("--session-id with --resume or --continue needs --fork-session.")
  const maxTurns = flags["max-turns"] === undefined ? undefined : Number(flags["max-turns"])
  if (maxTurns !== undefined && !(Number.isSafeInteger(maxTurns) && maxTurns > 0)) return refuse("--max-turns must be a positive number.")

  // Color: an explicit --no-color wins; otherwise go with picocolors' NO_COLOR / TTY check
  if (flags["no-color"] === true) setColorEnabled(false)

  /** CLI flag > config (openSession). The config value is left by the last /permission or shift-tab */
  let startMode: ModeChoice | undefined
  for (const [value, names] of [[flags.permission, MODE_NAMES], [flags["permission-mode"], WIRE_MODES]] as const) {
    if (value === undefined) continue
    startMode = parseMode(value)
    if (!startMode) return refuse(`Unknown permission mode "${value}". Try: ${names.join(", ")}`)
  }
  // Checked here, before any config is read, for the same reason as --permission: a typo
  // must stop the run, not quietly fall back to the provider default and leave the user
  // believing they asked for max
  if (flags.effort !== undefined && flags.effort !== "default" && !isReasoningEffort(flags.effort)) {
    process.stderr.write(theme.red(`Unknown effort level "${flags.effort}".\n`))
    process.stderr.write(theme.dim(`Try: none, ${REASONING_EFFORTS.join(", ")}, default\n`))
    return 2
  }
  return { flags, outputFormat, driven, newSession, resume, fork, maxTurns, startMode }
}

/** parseArgs knows options with a value and options without. These two may have one */
function withOptionalValues(argv: string[]): string[] {
  return argv.map((arg, at) => {
    const next = argv[at + 1]
    if (next !== undefined && !next.startsWith("-")) return arg
    return arg === "--resume" ? "--resume=" : arg === "-p" || arg === "--prompt" ? "--prompt=" : arg
  })
}
