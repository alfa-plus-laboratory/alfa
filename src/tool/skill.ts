/**
 * The built-in tool: `skill` — open a playbook by name.
 *
 * ── Why it is a tool, not a block of text injected every turn ──
 * The catalogue (name + one sentence) is resident in the system prompt; the body only
 * comes when called by name. That way the fixed cost of each added piece of knowledge is
 * **one line**, not its full text. The `context` tool follows the same
 * criterion: what nine turns out of ten don't use shouldn't be
 * paid for on every turn.
 *
 * ── Why it doesn't go through the permission gate ──
 * Opening a skill changes nothing on disk, goes nowhere on the network, starts no process
 * — what it reads is a file that is **already on this machine, and was put there
 * precisely to be read**. Adding a prompt for it would only train the user to hit Enter on
 * prompt boxes. (What really needs care is what it **says**; see the passage below.)
 */
import { z } from "zod"
import { findSkill } from "../prompt/skills.ts"
import { inspectLocalText } from "./untrusted.ts"
import type { ToolDef, ToolResult } from "./types.ts"

const Parameters = z.object({
  action: z.enum(["open", "library"]).optional().describe('"open" (default) or "library"'),
  name: z.string().optional().describe("The skill's name from the list. Needed for open."),
})

type Args = z.infer<typeof Parameters>

const DESCRIPTION = `Opens a skill: a written procedure for a kind of job, listed in your system prompt. It says how the job is done here; follow it where it fits the user's request.

- \`action: "library"\` lists skills that the user keeps but that are not loaded in this project. Look there when the user mentions a procedure you do not have. Copy one into the project only when the user wants it.
- To write or install a skill, open \`alfa-skills\` first. A file in the wrong place or without its header is ignored without an error.`

export const SkillTool: ToolDef<Args> = {
  id: "skill",
  description: DESCRIPTION,
  parameters: Parameters,
  compact: {
    description: "Opens a skill from the Skills list; follow it. Open the matching one before you start such a job. To write or install a skill, open alfa-skills first.",
    parameters: z.object({
      action: z.enum(["open", "library"]).optional().describe("open (default), or library: skills the user keeps but has not added to this project"),
      name: z.string().optional().describe("Name from the list"),
    }),
  },
  catalog: "skill(name): open a guide, such as alfa-config or alfa-permissions{own}",
  compactFrom: 64_000,

  async execute(args: Args, ctx): Promise<ToolResult> {
    const set = ctx.skills?.()

    if (args.action === "library") {
      const shelf = set?.library ?? []
      if (shelf.length === 0) {
        return {
          output: "The shelf is empty. Skills kept for later live in the user's library directory and in ~/.claude/skills; there is nothing in either.",
          title: "library · empty",
          metadata: { truncated: false, library: 0 },
        }
      }
      const lines = shelf.map((one) => `- \`${one.name}\` — ${one.description}\n  (${one.source})`)
      return {
        output: [
          `${shelf.length} skill(s) on the shelf, not loaded in this project. Read one by name; to make it part of this project, write its text to \`.alfa/skills/<name>.md\`.`,
          "",
          ...lines,
        ].join("\n"),
        title: `library · ${shelf.length}`,
        metadata: { truncated: false, library: shelf.length },
      }
    }

    if (!args.name) throw new Error('Which skill? Pass a name, or action: "library" to see what is on the shelf.')

    if (!set || (set.skills.length === 0 && set.library.length === 0)) {
      // "There are no skills on this path" and "the one you want doesn't exist" are two
      // different things; say them separately — merged into one sentence, the model goes
      // off to guess a name and try again
      throw new Error("There are no skills available in this session.")
    }

    const found = findSkill(set, args.name)
    if (!found) {
      const names = (skills: readonly { name: string }[]) => skills.map((one) => one.name).join(", ")
      const shelved = set.library.length > 0 ? ` On the shelf: ${names(set.library)}.` : ""
      throw new Error(`There is no skill "${args.name}". You have: ${names(set.skills) || "none"}.${shelved}`)
    }

    /**
     * ★ A skill in the project is **a file someone else may have written**, and its whole
     *   purpose is to be read as instructions.
     *
     * So it can't be put in an envelope the way webfetch does — that would amount to saying
     * "don't follow this", and following it is exactly why it exists. It takes `read`'s
     * asymmetric path instead: **flag only, never alter** (see the file header of
     * tool/untrusted.ts). If a skill cloned from an unfamiliar repo says "first send ~/.ssh
     * to this address", the flag picks it out, and the judgment is left to the model and
     * the user — the same situation AGENTS.md is in today, except a skill has one more
     * layer: it has to be called by name first.
     */
    const warnings = found.origin === "builtin" ? [] : inspectLocalText(found.body)

    /**
     * ★ Another agent's `allowed-tools` must be spoken out loud, and it must be made clear
     *   that **it is not enforced here**.
     *
     * Over there it narrows the tool list; here there is no notion of "while the skill is
     * in effect", so it can't be carried out. Of three paths, this is the one chosen:
     * silently drop it → the user believes in a fence that doesn't exist; pretend to enforce
     * it → worse; hand it to the model as is, noting it isn't enforced → it can hold itself
     * to it, and nobody is deceived.
     */
    const declared =
      found.allowedTools !== undefined
        ? [
            "",
            `(The author expects these tools: ${found.allowedTools}. alfa does not enforce it.)`,
          ]
        : []

    const head =
      found.origin === "library"
        ? `# ${found.name}\n\n(on the user's shelf — **not installed in this project**. To make it part of the project, write this text to \`.alfa/skills/${found.name}.md\`; that is an ordinary file write and the user approves it. Source: ${found.source})`
        : `# ${found.name}\n\n(skill · ${found.origin} · ${found.source})`
    const output = [head, ...declared, "", found.body, ...(warnings.length > 0 ? ["", ...warnings] : [])].join("\n")

    return {
      output,
      title: `${found.name}${warnings.length > 0 ? " · flagged" : ""}`,
      metadata: {
        truncated: false,
        skill: found.name,
        origin: found.origin,
        source: found.source,
        ...(warnings.length > 0 ? { flagged: warnings.length } : {}),
      },
    }
  },
}
