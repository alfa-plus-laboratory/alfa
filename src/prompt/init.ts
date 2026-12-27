/**
 * `/init`: turns "how this project gets work done" into a file.
 *
 * ── Why it's needed ──
 * The instructions.ts machinery (AGENTS.md / CLAUDE.md) is the **reading** half, and for
 * a long time it was the only half: if the file is there it goes into the prompt, if not
 * it's as if it didn't exist. And in the vast majority of repos it simply isn't there —
 * so every new session starts from scratch, guessing how this project builds, how it
 * tests, which conventions must not be broken, and the cost of guessing wrong repeats
 * itself more thoroughly with every session.
 *
 * `/init` is the **writing** half. In one go it pins down on disk what the last session
 * pieced together, so the next one already knows it from its first message. Only once
 * that loop is closed does the prompt start growing with the project, instead of being
 * reset to factory settings every time.
 *
 * ── Two jobs: one done by code, one by the model ──
 * The folder is created by code: it looks exactly the same every time and shouldn't be
 * laid out by a model that might change its mind halfway through.
 * AGENTS.md is written by the model: its content can only be answered by reading this
 * repo, and no template can stand in for that.
 *
 * ── Why the conventions file lives at the root and not in .alfa/ ──
 * AGENTS.md is a **cross-tool** convention; Cursor, Codex and Claude Code all read it.
 * Putting it in our own folder would make it private — whatever the user wrote for this
 * project would have to be written again the moment they switch tools. `.alfa/` only
 * holds what genuinely belongs to alfa itself.
 */
import { existsSync, writeFileSync } from "node:fs"
import { ensureDirSync } from "../fs/dir.ts"
import { join } from "node:path"

/** alfa's home base inside the project. */
export const ALFA_DIR = ".alfa"

/** Name of the conventions file. Same thing as PROJECT_FILENAMES[0] in instructions.ts. */
export const AGENTS_FILE = "AGENTS.md"

/**
 * The full text of `.alfa/README.md`.
 *
 * ── Why an empty folder isn't enough ──
 * An empty dot-directory that pops up out of nowhere in `git status` only gets deleted —
 * and rightly so. The folder has to explain for itself what it's for, and **what it
 * doesn't do**: `memory/`, `skills/` and `mcp.json` are read (prompt/memory.ts,
 * prompt/skills.ts, mcp/config.ts), while nothing reads `config.json` — there is no
 * project-level config (prompt/skills/alfa-config.md), and its row says "no" so it
 * reads as a roadmap entry, not a feature. Docs that describe what wasn't done as done
 * cost more than no docs at all.
 */
export const ALFA_README = `# .alfa

alfa's folder for this project, created by \`/init\`.

Project conventions do **not** live here — they live in \`AGENTS.md\` at the
repository root, because every other coding agent reads that file too. This
folder is only for the things that are alfa's own.

| path          | what goes here                                              | live? |
| ------------- | ----------------------------------------------------------- | ----- |
| \`memory/\`     | what alfa has worked out about this project over time      | yes   |
| \`skills/\`     | playbooks — how *this* project does a recurring job          | yes   |
| \`mcp.json\`    | which MCP servers this project uses                          | yes   |
| \`config.json\` | project-level settings (model, check command, and the like)  | no    |

\`memory/\` is one markdown file per note, written by alfa through its \`memory\`
tool and loaded automatically at the start of every later session in this project.
They are ordinary files: read them, and delete one you disagree with — that is the
intended way to correct it.

\`skills/\` is one playbook per file (\`<name>.md\`, or \`<name>/SKILL.md\` when it needs
to carry scripts or templates alongside it). Start each one with a \`---\` block giving
a one-line \`description\`: that line is all alfa sees until it opens the skill, and
opening it is a deliberate step it takes when the work matches. Write the playbook you
would give a new colleague — the sequence, the gotchas, what "done" looks like — not
things that belong in \`AGENTS.md\` (rules that always apply) or \`memory/\` (facts).

\`mcp.json\` names the MCP servers this project uses. A server defined here does not
start until you allow it once with \`/mcp trust <name>\` — it names a command to run.

\`config.json\` is listed so that a file appearing in \`git status\` is not a mystery.
Nothing reads it yet.

Commit this folder if you want your team to share what ends up in it.
`

export interface InitScaffold {
  /**
   * What was **actually created** this time, relative to the project root. Things that
   * already existed aren't listed.
   *
   * Reporting an action that didn't happen is lying: if a second `/init` says "created
   * .alfa/README.md", the user will think what they wrote in it has been overwritten.
   */
  created: string[]
  /** Why creation failed (read-only mount, no permission). If set, don't claim it's done */
  failed?: string
}

/**
 * Create `.alfa/`. Whatever is already there is left exactly as is.
 *
 * If the README exists it is **not overwritten** — the user having added text to it is
 * perfectly normal, and a command that wipes it out is one the user only meets once,
 * after which they never dare press it again.
 */
export function initScaffold(root: string): InitScaffold {
  const created: string[] = []
  try {
    const dir = join(root, ALFA_DIR)
    ensureDirSync(dir)
    const readme = join(dir, "README.md")
    if (!existsSync(readme)) {
      writeFileSync(readme, ALFA_README)
      created.push(`${ALFA_DIR}/README.md`)
    }
  } catch (error) {
    return { created, failed: (error as Error).message }
  }
  return { created }
}

export interface InitPromptInput {
  /** Project root. The conventions file is written under it */
  root: string
  /**
   * One already exists. The wording has to change with it — "write one" and "improve the
   * existing one" are two different jobs
   */
  existing: boolean
  /** The text following `/init`. What the user wants it to focus on */
  note?: string
}

/**
 * The text handed to the model.
 *
 * Every line in it answers a bad AGENTS.md that was really written: the directory tree
 * copied out, advice true of any repository, script names guessed, the user's own paragraphs
 * wiped out. No template to fill in: a project without CI then grows an empty CI section,
 * and what is special about this one is crowded out.
 */
export function initPrompt(input: InitPromptInput): string {
  const path = join(input.root, AGENTS_FILE)
  const existing = input.existing
    ? "The file exists. Read it first and improve it in place: keep every line that is still true, correct what is wrong, add what is missing. If you did not check a line, keep it."
    : "The file does not exist yet; write it from scratch."
  return `Write the project instructions for this repository: ${path}

The file is loaded at the start of every later session here, and other coding agents read it too. Write it for a capable engineer who has never seen this repository, and keep a line only if leaving it out would cause a mistake.

${existing}

Read first: the README, the build and test configuration (package.json scripts, Makefile, pyproject.toml, Cargo.toml, go.mod, CI workflows), the folders, and enough source and tests to see which conventions the code really follows. Read instructions for other agents too (CLAUDE.md, .cursorrules, .cursor/rules/, .github/copilot-instructions.md) and take over what is worth keeping.

Include, and leave out a part that has nothing in it:
- The exact commands to install, build, run, test (all tests and a single one), lint and type-check, copied from the configuration. Run the cheap ones to see that they work, and mark one you could not run.
- What the project is, and how its main parts fit together where the file tree does not show it.
- Conventions a newcomer would break, above all unusual ones, with the reason if you can find it.
- Traps: a setup step that is easy to miss, something that looks broken but is not, a command that must not be run here.

Leave out what a file listing shows and advice that is true of any repository. A small project needs a short file; stay under 60 lines unless the project really needs more.

Do not change the \`${ALFA_DIR}/\` folder, and do not commit.${input.note ? `\n\nThe user asked you to keep this in mind: ${input.note}` : ""}`
}
