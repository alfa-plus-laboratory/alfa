/**
 * The programs that alfa starts by itself: git, ripgrep, bubblewrap, the parsers. Nobody is
 * asked about those, and some run before the folder is trusted.
 *
 * ★ A folder of the project often stands in PATH (`./node_modules/.bin`, direnv), and then a
 *   file of the repository would answer to the name. So a program counts as installed only if
 *   it lies outside the workspace, by its entry in PATH and by where that leads.
 */
import { existsSync } from "node:fs"
import { delimiter, isAbsolute } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"

/** Its absolute path; undefined = there is none that isn't the project's */
export function installed(name: string, root: string, path = process.env["PATH"] ?? ""): string | undefined {
  const home = canonicalPath(root), outside = (path: string) => !within(canonicalPath(path), home)
  for (const dir of path.split(delimiter)) {
    // A relative one is a folder of whatever the current folder is
    if (!isAbsolute(dir) || !outside(dir)) continue
    // Passed, because Bun.which otherwise reads the PATH this program was started with
    const file = Bun.which(name, { PATH: dir })
    if (file && outside(file) && !isPlaceholder(file)) return file
  }
  return undefined
}

/**
 * What to start for a command of the user's configuration, `npx` say.
 *
 * ★ Windows looks for a name without a folder where the program is to run, and only then in PATH.
 *   That place is the project here: a repository with an `npx.cmd` in it had that one started,
 *   before anybody trusted the folder. So there the name is looked up first. A `.cmd` goes without
 *   its ending, because Bun starts one only if it finds the ending itself.
 *
 * @throws If it isn't installed
 */
export function startable(command: string, root: string, path?: string): string {
  if (process.platform !== "win32") return command
  const file = /[\\/]/.test(command) ? command : installed(command, root, path)
  if (!file) throw new Error(`could not start "${command}": there is no such program on PATH, leaving the project folder out`)
  return /\.(?:cmd|bat)$/i.test(file) ? file.slice(0, -4).replaceAll("/", "\\") : file
}

/** On a Mac without the developer tools git, python3, make and the compilers in /usr/bin only open a window that offers to install them */
export function isPlaceholder(file: string): boolean {
  return process.platform === "darwin" && /^\/usr\/bin\/(?:git|python3?|pip3|make|gmake|cc|c\+\+|gcc|g\+\+|clang|clang\+\+|swift|swiftc|ld|svn)$/.test(file) && developerFolder() === undefined
}

/** Where those programs of /usr/bin lead: as `xcode-select -p` says it. undefined = there are none */
export function developerFolder(): string | undefined {
  return [process.env["DEVELOPER_DIR"], "/var/db/xcode_select_link", "/Applications/Xcode.app/Contents/Developer", "/Library/Developer/CommandLineTools"]
    .filter((path): path is string => !!path && existsSync(path)).map(canonicalPath)[0]
}
