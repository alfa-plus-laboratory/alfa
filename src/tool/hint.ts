/**
 * How a text tells the model to call a tool.
 *
 * Which tools are declared depends on the model's window (see toolset.ts). A text that says
 * "use the `job` tool" where job sits behind more_tools costs a call to a tool that isn't
 * there, so every text that names a tool gets the words from here.
 *
 * The main agent and its subagents have different tools and run at the same time. Texts
 * written while a tool runs, or while descriptions are rendered, take the scope they run in;
 * all others belong to the main agent.
 */
import { AsyncLocalStorage } from "node:async_hooks"

/** The tools one agent has: in its tool list, or only through more_tools */
export interface Reach {
  declared: ReadonlySet<string>
  deferred: ReadonlySet<string>
}

const scope = new AsyncLocalStorage<Reach>()
let mainAgent: Reach | undefined

export function setMainReach(reach: Reach | undefined): void {
  mainAgent = reach
}

export function withReach<T>(reach: Reach, run: () => T): T {
  return scope.run(reach, run)
}

const current = (): Reach | undefined => scope.getStore() ?? mainAgent

/** False = leave the sentence out: this agent has no such tool. Without a session, everything counts as there */
export function canCall(name: string): boolean {
  const reach = current()
  return reach === undefined || reach.declared.has(name) || reach.deferred.has(name)
}

/** Whether it is in the tool list itself. Without a session, everything counts as there */
export function isDeclared(name: string): boolean {
  const reach = current()
  return reach === undefined || reach.declared.has(name)
}

/** `job`, or `job` in more_tools, or with the arguments of the call to make */
export function callHint(name: string, args?: Record<string, unknown>): string {
  const direct = isDeclared(name) || !canCall(name)
  if (args === undefined) return direct ? `\`${name}\`` : `\`${name}\` in more_tools`
  const json = JSON.stringify(args)
  return direct ? `\`${name}\` with ${json}` : `more_tools with name ${name} and arguments ${json}`
}
