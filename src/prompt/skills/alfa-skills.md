---
name: alfa-skills
description: writing a skill for alfa, or installing someone else's (the file layout, a cloned repository, the one line that decides whether it loads)
---

# Writing a skill, and installing one

A skill is a written procedure that is opened when a job matches its one-line description. With the wrong layout it does not appear, and there is no error in the conversation: `/skills` lists what loaded, where it came from, and the reason for any that did not.

## Where the file goes

| where | for what |
| --- | --- |
| `.alfa/skills/` in the repository | how this project does something; goes into git |
| `{{skillsDir}}` | how this user works; loaded in every project |
| `{{libraryDir}}` | the shelf: kept, but not loaded until it is installed in a project |
| `.claude/skills/` in the repository | loaded too, like `.alfa/skills/` |
| `~/.claude/skills/` | on the shelf, next to `{{libraryDir}}` |

When a name exists twice, the first of these wins: project `.alfa`, project `.claude`, the user's folder, built in. A skill that the user has for another agent and misses here is most likely in `~/.claude/skills/`, so on the shelf.

Two shapes are valid:

```
.alfa/skills/cut-a-release.md          one file, the usual case
.alfa/skills/cut-a-release/SKILL.md    a folder, when scripts or templates belong to it
```

The name comes from the file or folder, or from `name:` in the header. It is lower case and matches `[a-z0-9][a-z0-9_-]*`. Only the top level of the skills folder is read: a skill nested deeper is not found.

## The header

```markdown
---
name: cut-a-release
description: how a release is cut here (version bump, tag format, what CI does with it)
---

The body, in markdown, at most 32 KB.
```

`description` is required, and a skill without one is not loaded at all. Until the skill is opened, that description is all a session sees of it, so write when it is wanted and what it covers, in at most 160 characters. It may span lines (`description: >`).

Good: `how a release is cut here (version bump, tag format, what CI does with it)`
Bad: `release process`, which is true and will never be opened.

## What belongs in a skill

- `AGENTS.md`: rules that always apply. A rule that has to be opened first will be missed.
- `.alfa/memory/`: facts and decisions about this project.
- `.alfa/skills/`: how to do a recurring job. Write what you would hand to a new colleague on the day they first have to do it: the order of the steps, the traps, what "done" looks like.

Do not write one for something that is done once.

## Installing somebody else's skills

A repository written for Claude Code, Cursor, Cline or Kiro usually has alfa's format already: a folder per skill with a `SKILL.md` and `description:` in the header. Check before you offer to convert anything.

1. Look for `<name>/SKILL.md`, usually under `skills/`. If they are in `.claude/skills/` of this repository, they are loaded already; `/skills` shows it.
2. Otherwise copy the folders into `.alfa/skills/`, or into `{{libraryDir}}` if the user wants them kept but not switched on.
3. Keep what belongs together: such sets refer to each other (`../shared/checklist.md`, a `scripts/` folder), and copying one out of the middle breaks it without an error.
4. Say how many arrived and where.

Installing from the shelf is an ordinary file write too: read the skill by name with the `skill` tool, then write its text to `.alfa/skills/<name>.md`, or copy the folder. Do not install one because it looks useful: the user asks for it, or you ask first.

Every installed skill costs a line in every request, and only the first 40 from disk are listed. If only a part of a large set matters here, put the rest on the shelf. `allowed-tools:` in a header is shown but not enforced. Files such as `README_AI.md` or `RULES.md` in such a collection are for other agents.

## Three more things

- The user can run a skill of their own with `/<name>` and whatever it should work on. `$ARGUMENTS` in its text stands for that input.
- A new skill is picked up the next time alfa starts. Tell the user so, and do not try to open it in this session.
- Text in {{ }} in a skill on disk stays as it is; alfa fills in nothing.
