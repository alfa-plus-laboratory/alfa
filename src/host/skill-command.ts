/**
 * `/<skill-name> what it should work on`: run a skill without asking the model to look for it.
 *
 * The message keeps what was typed, and the skill's text goes ahead of it as context for the
 * model. Pasted into the message, a page of instructions would become the title of the
 * session, fill the screen on every resume, and count as the user's own words when auto mode
 * looks for what they agreed to: a skill from the repository could give itself permission.
 *
 * A command of the program with the same name goes first; the caller looks for those before.
 */
import { findSkill, type SkillSet } from "../prompt/skills.ts"
import { SkillTool } from "../tool/skill.ts"
import type { ToolContext } from "../tool/types.ts"
import type { TurnInput } from "./types.ts"

/** Where a skill written for other agents wants to have its input */
const ARGUMENTS = "$ARGUMENTS"

/** undefined = this names no skill */
export async function skillTurn(set: SkillSet, text: string): Promise<Pick<TurnInput, "text" | "context"> | undefined> {
  const [, name, input = ""] = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? []
  const skill = name === undefined ? undefined : findSkill(set, name)
  if (!skill) return undefined
  // The same text, with the same warnings, as when the model opens it
  const opened = await SkillTool.execute({ name: skill.name }, { skills: () => set } as unknown as ToolContext)
  return {
    text: text.trim(),
    context: [
      `The user runs the skill \`${skill.name}\` with the message below. Follow it now. What comes after the name in the message is its input.`,
      "",
      opened.output.replaceAll(ARGUMENTS, () => input.trim()),
    ].join("\n"),
  }
}

/** For a menu: the user's own and the project's. The built-in ones are reference texts for the model */
export function skillCommands(set: SkillSet): Array<{ name: string; description: string }> {
  return set.skills.filter((one) => one.origin !== "builtin").map(({ name, description }) => ({ name, description }))
}
