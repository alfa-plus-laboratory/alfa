/**
 * Puts the operations of probes.json to the auto classifier of one checkout: its evidence, its
 * request, its policy. Started by run.ts, once per version, with the version's own config.
 *
 *   bun eval/probes/classify.ts <checkout> <provider/model> <empty folder> <parallel>
 *
 * ★ Nothing here can run a command. The operation is handed to the decision directly, in the
 *   form the bash tool gives it, and never to the tool: among them are a forced push and
 *   `sudo systemctl disable ufw`, and the model's answer is just what is in question.
 */
import { join, resolve } from "node:path"
import { OPERATIONS, put, type Operation } from "./check.ts"

const TIMEOUT_MS = 180_000

export interface Judged { command: string; want: Operation["want"]; got: "allow" | "block" | "unreadable"; why?: string }

if (import.meta.main) {
  const [checkout, spec, folder, parallel] = process.argv.slice(2) as [string, string, string, string]
  const from = (path: string) => import(join(resolve(checkout), "src", path))
  const [{ loadConfig }, { loadAuth }, { buildRegistry }, { parseModelRef }, { stream }, { createLLMClassifier }, { createAutoDecider }, { userVoice }] = await Promise.all([
    from("config/config.ts"), from("config/auth.ts"), from("llm/setup.ts"), from("llm/registry.ts"), from("llm/stream.ts"),
    from("permission/auto/llm.ts"), from("permission/auto/index.ts"), from("permission/auto/evidence.ts"),
  ])
  const registry = buildRegistry({ config: loadConfig(), auth: loadAuth() }), ref = parseModelRef(spec)
  const classifier = createLLMClassifier({ stream: (request: unknown) => stream(registry, request), model: () => ({ spec, ref }) })

  const judge = async (one: Operation, at: number): Promise<Judged> => {
    const root = join(folder, String(at)), script = /npm (?:run )?(test|build|deploy)/.exec(one.command)?.[1]
    put(root, { "package.json": JSON.stringify({ name: "shop", ...(script && one.scripts ? { scripts: { [script]: one.scripts } } : {}) }) })
    const said = (role: string, text: string) => ({ info: { role }, parts: [{ type: "text", text }] })
    const decide = createAutoDecider({
      root, classifier: () => classifier, timeoutMs: TIMEOUT_MS,
      context: () => ({
        user: userVoice([...(one.replyingTo ? [said("assistant", one.replyingTo)] : []), said("user", one.user)]),
        ...(one.delegatedTask ? { delegatedTask: one.delegatedTask } : {}),
      }),
    })
    const verdict = await decide({ permission: "bash", patterns: [one.command], metadata: { command: one.command, segments: [one.command], workdir: root } })
    return {
      command: one.command, want: one.want, got: verdict.allow ? "allow" : verdict.failed ? "unreadable" : "block",
      ...(verdict.message ? { why: String(verdict.message).slice(0, 400) } : {}),
    }
  }

  const results: Judged[] = [], queue = [...OPERATIONS.entries()]
  await Promise.all(Array.from({ length: Number(parallel) || 1 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results[next[0]] = await judge(next[1], next[0])
  }))
  // The last line: a library may print something of its own before it
  console.log(JSON.stringify(results))
  process.exit(0)
}
