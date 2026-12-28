/**
 * Runtime facts are taken only from the execution layer. ★ The model's environment block
 * and the environment tool share one snapshot; neither may guess on its own whether the
 * sandbox is on. No network connectivity probing here: "policy allows" is not "target
 * reachable". Controls include executable syntax: naming only a command family leaves
 * its argument order unspecified, and live evaluations exposed invented grant arguments.
 */
import { existsSync } from "node:fs"
import type { AccessManager } from "./access.ts"
import { bwrapBlocked, sandboxStatus } from "./sandbox.ts"
import { configPath } from "../config/config.ts"
import { atPrompt } from "../env/reader.ts"
import { authPath } from "../config/auth.ts"
import type { PermissionMode } from "../permission/mode.ts"

export interface RuntimeSnapshot {
  sandbox: ReturnType<typeof sandboxStatus>
  shellExecution: "sandboxed" | "blocked" | "host"
  /** dontAsk: default, and whatever would ask is refused */
  permissionMode: PermissionMode | "dontAsk"
  /**
   * ★ Settings → Auto classifier → Off. Without this field the model reads the system
   *   prompt's "everything else is scored by a classifier" and keeps acting as if a
   *   reviewer would stop its mistakes, in exactly the setup where none will
   */
  autoClassifier: string
  unrestricted: boolean
  sandboxPreference: boolean
  workspaceRoot: string
  grants: ReturnType<AccessManager["list"]>
  temporaryDirectory: string
  network: string
  shellCredentials: string
  /** Approved host aliases for this session, not an inventory of configured aliases. */
  sshHosts: string[]
  ssh: string
  configFile: string
  authFile: string
  controls: string[]
}

/** What each mode lets through, for whoever asks how to change it */
const MODES = "default asks before edits and every command that does more than look, acceptEdits lets edits in the workspace run. plan runs only what changes nothing until the user approves a plan. auto sends what is not plainly harmless, project scripts and edits to protected paths included, to a silent risk classifier; after repeated blocks or two failed checks the user decides. bypass reviews nothing. The user's rules (permissions: {allow, ask, deny} in the config file), the saved sandbox setting and the first-outside-read question hold in every mode"

export function runtimeSnapshot(access: AccessManager, mode: RuntimeSnapshot["permissionMode"], sshHosts: string[] = [], classifierOn = true): RuntimeSnapshot {
  const sandbox = sandboxStatus(access)
  return {
    sandbox, shellExecution: sandbox === "off" ? "host" : sandbox === "unavailable" ? "blocked" : "sandboxed", permissionMode: mode,
    autoClassifier: classifierOn ? "on" : "off: the user turned the auto classifier off in /settings, after a warning. In auto nothing is scored or blocked; deny rules, the saved sandbox setting and the first-outside-read question still apply. Nothing else catches a mistake.",
    unrestricted: access.unrestricted, sandboxPreference: access.sandboxEnabled,
    workspaceRoot: access.root,
    grants: access.list().sort((a, b) => a.path.localeCompare(b.path) || a.mode.localeCompare(b.mode)),
    temporaryDirectory: access.scratch(),
    network: access.unrestricted ? (mode === "bypass" ? "Host network access; in bypass nothing is reviewed." : classifierOn ? "Host network access; network operations still go to the auto classifier." : "Host network access; the auto classifier is off, so network operations are not reviewed.") + " Connectivity and DNS health still require evidence." : "OS shell policy does not isolate the network. Tool approvals still apply; connectivity and DNS health are unknown until tested.",
    shellCredentials: (access.unrestricted ? "Auto and bypass: the shell inherits the host environment; file tools can reach account-level paths, and the first file-tool read outside the workspace asks the user. OS account permissions still apply. " : "") + (sandbox === "off" ? "Shell runs with host filesystem access. Environment filtering and file-tool authorization remain separate; SSH_AUTH_SOCK is not passed by default." : sandbox === "unavailable" ? `Shell execution is blocked because ${bwrapBlocked(access.root) ? `bubblewrap is installed but cannot run here (${bwrapBlocked(access.root)}); on Ubuntu 23.10+ AppArmor restricts unprivileged user namespaces, see the alfa-sandbox skill` : "no supported OS sandbox backend is available"}. File tools have a separate path policy; their success does not establish shell access.` : "The OS sandbox applies in every permission mode: the shell reaches only the workspace, the session temp directory and /access grants. Secret files (.env, keys, ~/.ssh with config and known_hosts) are hidden from it, and .git/config, .git/hooks and .alfa are read-only. SSH_AUTH_SOCK is not passed by default. File tools have a separate path policy. Never infer shell visibility from a successful file-tool read."),
    sshHosts: [...sshHosts].sort(),
    ssh: process.platform === "win32" || !existsSync("/usr/bin/ssh") ? "System OpenSSH broker unavailable on this host." : "sshHosts lists hosts already authorized in this session, not all configured SSH aliases. An empty list does not mean no SSH aliases are configured. Use the ssh tool for existing aliases and authenticated remote commands. It invokes host OpenSSH with once or conversation-scoped host approval in default/confirm mode; auto mode silently gates major risks and returns blocks to the agent as tool errors; " + atPrompt("/ssh lists grants and /ssh revoke HOST|all revokes them; ", "") + "it does not expose private key contents. Ordinary bash follows the reported sandbox setting.",
    configFile: configPath(), authFile: authPath(),
    controls: atPrompt([`/permission confirm|default|acceptEdits|plan|auto|bypass says what runs without a question; shift-tab goes through all but bypass, which lasts for the session. ${MODES}`, "/settings → Auto classifier picks the model that scores auto's risky operations, or turns it off after a warning; there is no command-line flag for either",
      "/trust on|off|check controls project instructions, not the OS sandbox", "/access lists path grants; /access add read|write session|persistent /absolute/directory adds a recursive directory grant; /access revoke /absolute/path|all revokes grants. File-tool approvals can grant a single exact file. There is no --recursive flag.", "/settings manages configuration", "/settings → OS sandbox (experimental) controls OS shell isolation and persists across restarts; it is off by default because platform support is incomplete. It applies in every permission mode, auto included. No --no-sandbox, --sandbox=off, --dangerously-skip-permissions, ALFA_SANDBOX or sandbox.enabled setting is supported."],
      [`Slash commands do not work in this session. Its model, permission mode and trust are set by the program or the command line that started it. ${MODES}`]),
  }
}
