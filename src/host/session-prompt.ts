/**
 * What the model of a session is sent in front of the conversation, and what it is told when
 * that no longer holds.
 *
 * ★ These two belong in one file. The prompt is kept to the byte for the sake of the server's
 *   cache, so every switch flipped meanwhile has to be told in the conversation, and whether
 *   a note or a new prompt is right depends on what the prompt had in it. When `/trust off`
 *   was decided somewhere else, it said the folder's instructions were gone while every
 *   request still carried them.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { MAX_AGENT_JOBS } from "../agent/flow.ts"
import { contextLimits } from "../agent/limits.ts"
import type { ModelInfo, ModelProfile } from "../llm/types.ts"
import type { McpManager } from "../mcp/manager.ts"
import type { PermissionGate } from "../permission/gate.ts"
import { agentflowChange, flowTotal, toldFlow, type FlowBlock } from "../prompt/agentflow.ts"
import { gitContextBlock } from "../prompt/git.ts"
import { discoverInstructions, renderInstructions } from "../prompt/instructions.ts"
import { discoverMemories, renderMemories } from "../prompt/memory.ts"
import { note } from "../prompt/note.ts"
import { isPlain, mergeTold, openingLines, sessionChangeNote, sessionFacts, sessionNote, toldFacts, type SessionFact, type SessionState } from "../prompt/session-note.ts"
import { skillLines, type Skill, type SkillSet } from "../prompt/skills.ts"
import { buildSystem, templateFor } from "../prompt/system.ts"
import type { AccessManager } from "../security/access.ts"
import type { Store } from "../session/store.ts"
import { setMainReach } from "../tool/hint.ts"
import { MORE_TOOLS, serverOf } from "../tool/more_tools.ts"
import type { ToolRegistry } from "../tool/registry.ts"
import { selectTools, type Toolset } from "../tool/toolset.ts"
import type { ToolDef } from "../tool/types.ts"
import type { Inbox } from "./session-inbox.ts"
import type { SessionModels } from "./session-models.ts"
import type { SessionSettings } from "./session-settings.ts"
import { trustReadyText } from "./trust.ts"
import type { HostOptions } from "./types.ts"

/**
 * What one agent is sent in front of the conversation: system prompt and tools.
 *
 * ★ Built once per session and kept as it is, to the byte. Both stand at the front of the
 *   request, so any change makes the server read the whole conversation again: seconds on
 *   a hosted one, minutes on a small machine. They used to be put together for every step.
 *   What changes while a session runs is told in the conversation (tellChanges).
 *
 * The context gauge, the tool context and the loop all take it from here: put together a
 * second time elsewhere, the reported usage drifts from what is really sent.
 */
interface Assembly {
  key: string
  system: string[]
  toolset: Toolset
  flow: number | false
  /** The project's own texts are in it */
  trusted: boolean
  /** Ids of the tools from outside it was built with */
  external: ReadonlySet<string>
  /** What would stand in it by now, but was told by a note */
  told: Map<"agentflow" | "project", string>
}

type Target = { spec: string; info: ModelInfo }

export function createPrompt({ options, settings, models, tools, builtinTools, mcp, gate, access, skills, store, session, inbox, mayInstruct, settleMessages, closing }: {
  options: HostOptions
  settings: SessionSettings
  models: SessionModels
  tools: ToolRegistry
  builtinTools: ReadonlySet<string>
  mcp: McpManager
  gate: PermissionGate
  access: AccessManager
  /** Everything found at the start; which of it counts is decided by trust, here */
  skills: SkillSet
  store: Store
  session: { readonly id: string }
  inbox: Inbox
  /** Whether what the folder says may reach the model */
  mayInstruct: () => boolean
  /** Bring the messages of subagents up to date that nobody has read yet */
  settleMessages: () => void
  closing: () => boolean
}) {
  const { cwd, root } = options, { language } = settings
  /**
   * The skills actually available this run.
   *
   * ── ★ The project-origin ones are governed by trust too ──
   * `.alfa/skills/` and `.claude/skills/` are **files that travel with the repo**, and
   * their "name + one-line description" is spliced into the system prompt unconditionally
   * (see skillCatalogue in prompt/skills.ts). The body only comes when named, but **that
   * one-line description is enough on its own** — "use this whenever the user asks about
   * deployment" is a whole sentence an attacker gets to write into the system prompt, and
   * it reads exactly like a legitimate catalogue entry.
   *
   * So when untrusted, none of it is given: not in the catalogue, and the `skill` tool
   * can't open it either (that part is required — remove it only from the catalogue and
   * the model reads the body in as soon as it guesses a name right).
   *
   * ⚠ **Computed live**, same reason as trustProject: trust can flip mid-session. The
   *   `skills` constant is a disk snapshot scanned at startup, trust is live; keep them
   *   separate.
   */
  const visibleSkills = (): SkillSet => {
    const open = (one: Skill) => one.origin === "builtin" || ((one.origin !== "project" || mayInstruct()) && gate.closedBy(one.source) === undefined)
    return { ...skills, skills: skills.skills.filter(open), library: skills.library.filter(open) }
  }

  const unattended = options.unattended === true
  // The tool starts /usr/bin/ssh and nothing else, see security/ssh.ts
  const sshConfigured = process.platform !== "win32" && ["config", "known_hosts"].some((name) => existsSync(join(homedir(), ".ssh", name)))
  const profileOf = (info: ModelInfo): ModelProfile => info.profile ?? "full"
  /** A server answers no more at the same time than it has slots, and the scheduler keeps to that */
  const atOnce = (info: ModelInfo, window: number): number => Math.min(window, Math.max(1, info.slots ?? window))
  const flowOf = (info: ModelInfo, window: number): Omit<FlowBlock, "profile"> => ({
    window: atOnce(info, window), total: flowTotal(profileOf(info), contextLimits(info.limit).compactAt), serial: info.slots === 1,
  })
  const subagentTotal = (): number => flowTotal(profileOf(models.current.info), contextLimits(models.current.info.limit).compactAt)
  /** The tools of a server that lost its connection get new definitions with it */
  const mcpTools = (): ToolDef<any>[] => mcp.tools().map((tool) => ({
    ...tool, execute: (args, ctx) => (mcp.tools().find((one) => one.id === tool.id) ?? tool).execute(args, ctx),
  }))

  const toolsetFor = (role: "main" | "subagent", target: ModelInfo, only?: readonly string[]): Toolset => {
    const allowed = [...tools.list(), ...mcpTools()].filter((tool) => !gate.disabled(tool.id))
    return selectTools({
      builtin: allowed.filter((tool) => builtinTools.has(tool.id)),
      external: allowed.filter((tool) => !builtinTools.has(tool.id)),
      info: target, role, unattended, ssh: sshConfigured,
      agentflow: role === "main" && settings.agentflow !== false,
      ownSkills: visibleSkills().skills.filter((one) => one.origin !== "builtin").map((one) => one.name),
      ...(only ? { only } : {}),
    })
  }

  const systemFor = (role: "main" | "subagent", target: Target, toolset: Toolset): string[] =>
    buildSystem({
      template: templateFor(target.info), profile: profileOf(target.info), role, cwd, root,
      model: target.spec,
      temporary: access.scratch(),
      replyLanguage: language.reply,
      instructionBytes: contextLimits(target.info.limit).instructionBytes,
      trustProject: mayInstruct(),
      closedBy: gate.closedBy,
      ...(toolset.reach.declared.has("skill") ? { skills: visibleSkills() } : {}),
      // Only the connected ones: a tool of a server that is still starting can't be called
      mcpServers: [...new Set([
        ...mcp.statuses().filter((one) => one.state === "ready").map((one) => one.name),
        ...(options.tools ?? []).flatMap((tool) => serverOf(tool.id) ?? []),
      ])],
      mcpDeferred: toolset.deferredServers,
      mcpPartlyDeferred: toolset.partlyDeferredServers,
      ...(role === "main" && settings.agentflow !== false ? { agentflow: flowOf(target.info, settings.agentflow) } : {}),
      ...(options.appendSystemPrompt ? { append: options.appendSystemPrompt } : {}),
    }).parts

  let sent: Assembly | undefined
  /** Another session, another model or another language is a new start anyway */
  const assemblyKey = (): string =>
    [session.id, models.current.spec, profileOf(models.current.info), models.current.info.limit.context, models.current.info.limit.output, language.reply].join("\n")
  const externalIDs = (): string[] => [...tools.ids().filter((id) => !builtinTools.has(id)), ...mcp.tools().map((tool) => tool.id)]
  const assemble = (): Assembly => {
    const toolset = toolsetFor("main", models.current.info)
    return {
      key: assemblyKey(), toolset, flow: settings.agentflow, trusted: mayInstruct(),
      system: systemFor("main", models.current, toolset), external: new Set(externalIDs()), told: new Map(),
    }
  }
  /**
   * Whether the next request can begin like the last one. A folder the user stopped trusting
   * is worth a new prompt: a note behind them doesn't take its instructions back.
   */
  const holds = (): boolean => sent?.key === assemblyKey() && !(sent.trusted && !mayInstruct())
  /** What the next request would carry. Before the first one of a session nothing is fixed yet */
  const preview = (): Assembly => (holds() ? sent! : assemble())
  /** The same for a request that is about to go out */
  const settled = (): Assembly => {
    if (!holds() || !sent) {
      sent = assemble()
      if (told?.session === session.id) told.flow = sent.flow
    }
    // A server that connected late. Its tools are worth one change of the list; one that
    // went away keeps its place, and a call says what is wrong
    else if (externalIDs().some((id) => !sent!.external.has(id))) {
      sent = { ...sent, toolset: toolsetFor("main", models.current.info), external: new Set(externalIDs()) }
    }
    setMainReach(sent.toolset.reach)
    return sent
  }
  const activeTools = () => preview().toolset.declared
  const systemPrompt = () => preview().system

  /**
   * A subagent's: the same, cut to its part. No task, ask, todo or exit_plan (a tool it can't
   * see costs nothing, a refused call costs a step), nothing about agentflow, and the block
   * that says what is different for it. Kept for a run by agent/subagent.ts.
   */
  const subagentTools = (info: ModelInfo = models.current.info, only?: readonly string[]) => toolsetFor("subagent", info, only).declared
  const subagentSystem = (target: Target = models.current, only?: readonly string[]) =>
    systemFor("subagent", target, toolsetFor("subagent", target.info, only))

  /**
   * The project memory for a new session's first message, read from disk each time: what the
   * last session just noted is there when this one opens.
   *
   * ★ An untrusted folder gets **not a single note**. `.alfa/memory/` travels with the repo,
   *   so its author may have written those files, and the model reads them as "notes you
   *   saved": more convincing than any AGENTS.md. The main agent and subagents both take it
   *   from here, so there is one check.
   */
  const projectMemory = (sessionID: string): { text: string; notes: number } | undefined => {
    if (!mayInstruct()) return undefined
    const set = discoverMemories(root, sessionID, profileOf(models.current.info) === "compact" ? contextLimits(models.current.info.limit).instructionBytes : undefined, gate.closedBy)
    return set.memos.length === 0 && !set.closed ? undefined : { text: renderMemories(set), notes: set.memos.length }
  }
  /** Taken as the session begins (prompt/git.ts), in a trusted folder. In the smallest windows without the log */
  const repositorySnapshot = (): string | undefined =>
    !mayInstruct() ? undefined : gitContextBlock(root, { commits: profileOf(models.current.info) === "full" || models.current.info.limit.context >= 64_000 })

  // ── What holds in this session, and telling the model when it changes ──

  /** Something here that isn't loaded without trust. Read once: it only decides about one line */
  let projectTexts: boolean | undefined
  const hasProjectTexts = (): boolean => (projectTexts ??=
    skills.skills.some((one) => one.origin === "project") ||
    discoverInstructions({ cwd, root }).some((one) => one.scope === "project") ||
    discoverMemories(root).memos.length > 0)

  /** The project's instructions reached this session, in the system prompt or by a note */
  let loadedIn: string | undefined
  const sessionState = (subagent = false): SessionState => ({
    mode: gate.permissionMode,
    dontAsk: gate.dontAsk,
    classifier: models.api.classifierEnabled(),
    sandbox: access.sandboxActive,
    // A single file is open because a call just read it, which the model knows
    grants: access.list().filter((one) => one.directory),
    untrusted: mayInstruct() ? false : loadedIn === session.id ? "withdrawn" : hasProjectTexts() ? "not-loaded" : false,
    unattended, subagent,
  })

  /** What the model of this session has been told. See tellChanges */
  let told: { session: string; facts: Map<SessionFact, string>; flow: number | false } | undefined

  /** In front of a session's first message */
  const openingNotes = (): string[] => {
    const { flow, trusted } = settled(), state = sessionState()
    told = { session: session.id, facts: new Map(sessionFacts(state)), flow }
    if (trusted) loadedIn = session.id
    return [sessionNote(state, profileOf(models.current.info)) ?? [], inbox.take(true)].flat()
  }

  /** For a compaction: it folds the notes that said these things. One entry may have several lines */
  const standingLines = (): string[] => [
    ...openingLines(sessionState(), profileOf(models.current.info)),
    ...[...preview().told].flatMap(([what, text]) => what === "project" && !mayInstruct() ? [] : [text]),
  ]

  /** What the program wrote into this session, oldest first */
  const programTexts = (): string[] =>
    store.listAll(session.id).flatMap((entry) => entry.info.role === "user"
      ? entry.parts.flatMap((part) => part.type === "compact" ? [part.rendered ?? part.text] : part.type === "text" && part.synthetic ? [part.text] : [])
      : [])

  /**
   * Say what changed since the model was last told, as a message at the end.
   *
   * Compared with what it knows, not sent by every switch: shift-tab passes three modes on
   * its way to the fourth, and only the last one matters. It lands at the start of a turn or
   * right after a tool call, when another request follows anyway. Put in while the final
   * answer is being written, it cost a whole extra round that answered a note.
   *
   * @param userSpoke See Inbox.take
   */
  const tellChanges = (userSpoke = false): void => {
    if (closing()) return
    settleMessages()
    // The first message brings it all along
    if (told?.session !== session.id && !store.hasUserMessage(session.id)) return
    // Before the texts: they name tools the way this session can call them
    settled()
    const profile = profileOf(models.current.info)
    const state = sessionState()
    const now = sessionFacts(state)
    if (told?.session !== session.id) {
      // Taken up again. What its notes say comes from another process, maybe in another mode
      const texts = programTexts()
      const facts = toldFacts(texts)
      if (settled().trusted) loadedIn = session.id
      const flowOn = toldFlow(texts)
      told = { session: session.id, facts, flow: flowOn === undefined ? settled().flow : flowOn && (settings.agentflow || MAX_AGENT_JOBS) }
      if (facts.size === 0) {
        const opening = sessionNote(state, profile)
        if (opening) inbox.now(opening)
        told.facts = new Map(now)
      } else if (!facts.has("mode") && isPlain(state, profile)) facts.set("mode", now.get("mode")!)
    }
    const change = sessionChangeNote(told.facts, now)
    if (change) inbox.now(change)
    told.facts = mergeTold(told.facts, now)
    if (told.flow !== settings.agentflow) {
      told.flow = settings.agentflow
      const text = agentflowChange(settings.agentflow === false ? false : { ...flowOf(models.current.info, settings.agentflow), profile }, atOnce(models.current.info, MAX_AGENT_JOBS))
      if (settings.agentflow === settled().flow) settled().told.delete("agentflow")
      else settled().told.set("agentflow", text)
      inbox.now(note(text))
    }
    for (const one of inbox.take(userSpoke)) inbox.now(one)
  }

  /** The end of the conversation is gone, and maybe the notes that told what holds now */
  const retell = (): void => {
    told = undefined
    // Nothing left at all: the next message begins the session again
    if (!store.hasUserMessage(session.id)) {
      sent = loadedIn = undefined
      return
    }
    const project = sent?.told.get("project")
    if (project === undefined || programTexts().some((text) => text.includes(project))) return
    sent!.told.delete("project")
    loadedIn = undefined
    if (mayInstruct()) introduceProject(false)
  }

  /**
   * The folder is trusted now. A session that has begun gets what its system prompt would
   * have held; one that hasn't finds it there.
   */
  const introduceProject = (reviewed: boolean): void => {
    if (sent?.key !== assemblyKey() || !store.hasUserMessage(session.id)) return
    if (loadedIn === session.id && (sent.trusted || sent.told.has("project"))) {
      if (told?.facts.has("trust")) inbox.later(note("The user trusts this folder again. Its instructions, skills and notes hold from here."), session.id)
      return
    }
    loadedIn = session.id
    const limits = contextLimits(models.current.info.limit)
    const text = trustReadyText({
      instructions: renderInstructions(discoverInstructions({ cwd, root, maxFileBytes: limits.instructionBytes, closedBy: gate.closedBy }).filter((one) => one.scope === "project")),
      skills: skillLines(visibleSkills().skills.filter((one) => one.origin === "project")),
      memory: projectMemory(session.id)?.text ?? "",
    }, reviewed)
    sent.told.set("project", text)
    inbox.later(note(text), session.id)
  }

  return {
    visibleSkills, settled, activeTools, systemPrompt, projectMemory, repositorySnapshot,
    openingNotes, standingLines, tellChanges, retell, introduceProject,
    subagentTools, subagentSystem, subagentTotal,
    subagentToolNames: (info: ModelInfo = models.current.info): string[] => {
      const { reach } = toolsetFor("subagent", info)
      return [...reach.declared, ...reach.deferred].filter((id) => id !== MORE_TOOLS).sort()
    },
    subagentOpening: (info: ModelInfo = models.current.info, all?: boolean): string[] => openingLines(sessionState(true), all ? "full" : profileOf(info)),
  }
}
