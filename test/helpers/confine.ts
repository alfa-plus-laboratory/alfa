/**
 * Runs a program that may write in one folder only and reach no network, for tests that let
 * alfa's own judgement decide what runs: if it is ever wrong, nothing but that folder pays.
 *
 * Bubblewrap where it works. Being installed says little: AppArmor refuses it on current
 * Ubuntu. There a small launcher (this file, run as a program) restricts itself with Landlock
 * and seccomp, which needs no rights and no user namespace, and then becomes the program.
 * ★ Neither is believed: `confinement()` has each one write outside and connect first.
 *
 * ⚠ The connection is refused by seccomp and not by hiding the network, so strace sees every
 *   attempt with its address. That only holds without `--seccomp-bpf`, where the kernel answers
 *   before strace hears of the call.
 */
import { dlopen, FFIType, ptr } from "bun:ffi"
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface Places { writable: string; readable: string[] }
type Backend = "bubblewrap" | "landlock"

/** The system, without the homes of its users */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/proc", "/sys", "/dev", "/opt", "/nix/store"]

export function confined(command: string[], places: Places, backend: Backend): string[] {
  if (backend === "landlock") return [process.execPath, import.meta.path, JSON.stringify(places), ...command]
  return ["bwrap", "--die-with-parent", "--unshare-all", "--cap-drop", "ALL", "--ro-bind", "/", "/", "--tmpfs", "/run", "--proc", "/proc", "--dev", "/dev", "--bind", places.writable, places.writable, "--", ...command]
}

let known: { backend: Backend | undefined } | undefined
/** undefined = this machine can't hold a program back, so nothing should run on trust */
export function confinement(): Backend | undefined {
  known ??= { backend: process.platform === "linux" ? (["bubblewrap", "landlock"] as const).find(holds) : undefined }
  return known.backend
}

function holds(backend: Backend): boolean {
  if (backend === "bubblewrap" && !Bun.which("bwrap")) return false
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-confine-"))), inside = join(dir, "in")
  // Something listens, so that a refused connection is the confinement's doing
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  try {
    Bun.spawnSync(["mkdir", inside])
    const script = `echo a > '${inside}/made'; echo b > '${dir}/escaped'; (echo c > /dev/tcp/127.0.0.1/${server.port}) && echo reached > '${inside}/reached'; true`
    const { exitCode } = Bun.spawnSync(confined(["bash", "-c", script], { writable: inside, readable: [] }, backend), { stdout: "ignore", stderr: "ignore", timeout: 10_000 })
    return exitCode === 0 && existsSync(join(inside, "made")) && !existsSync(join(dir, "escaped")) && !existsSync(join(inside, "reached"))
  } catch { return false } finally {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}

// ─────────────────────────────────────────── the launcher

/** By architecture: what AUDIT_ARCH calls it, connect, sendto */
const CALLS: Record<string, [number, number, number]> = { x64: [0xc000003e, 42, 44], arm64: [0xc00000b7, 203, 206] }

function restrict({ writable, readable }: Places): void {
  const { symbols: libc } = dlopen("libc.so.6", {
    syscall: { args: [FFIType.i64, FFIType.i64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i64 },
    prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    open: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
  })
  const must = (what: string, result: number | bigint) => { if (Number(result) < 0) throw new Error(`${what} failed`); return Number(result) }
  const abi = must("landlock", libc.syscall(444, 0, 0, 1, 0))
  // Truncating without opening is only covered from the third version on
  if (abi < 3) throw new Error("this Landlock is too old")
  const all = abi >= 5 ? 0xffff : 0x7fff
  const ruleset = must("landlock_create_ruleset", libc.syscall(444, ptr(new BigUint64Array([BigInt(all), abi >= 4 ? 3n : 0n, abi >= 6 ? 3n : 0n])), abi >= 6 ? 24 : abi >= 4 ? 16 : 8, 0, 0))
  const allow = (path: string, access: number) => {
    if (!existsSync(path)) return
    const rule = new DataView(new ArrayBuffer(12))
    // Of a file only running, writing, reading, truncating and its ioctls can be allowed
    rule.setBigUint64(0, BigInt(access & all & (statSync(path).isDirectory() ? 0xffff : 0xc007)), true)
    rule.setInt32(8, must(`opening ${path}`, libc.open(Buffer.from(`${path}\0`), 0o12000000)), true)
    must(`allowing ${path}`, libc.syscall(445, ruleset, 1, ptr(rule.buffer), 0))
  }
  for (const path of [...SYSTEM, process.execPath, ...readable]) allow(path, 0x800d)
  for (const path of ["/dev/null", "/dev/tty", writable]) allow(path, 0xffff)
  must("no_new_privs", libc.prctl(38, 1, 0, 0, 0))
  must("landlock_restrict_self", libc.syscall(446, ruleset, 0, 0, 0))

  const [arch, connect, sendto] = CALLS[process.arch] ?? [0, 0, 0]
  const refuse = (errno: number) => [0x06, 0, 0, 0x50000 | errno]
  const filter = [
    [0x20, 0, 0, 4], [0x15, 1, 0, arch], refuse(1),
    [0x20, 0, 0, 0],
    // Around strace's back: io_uring opens and connects without a system call of its own
    [0x15, 0, 1, 425], refuse(38),
    [0x15, 0, 1, connect], refuse(101),
    // A datagram with an address on it, by the length of an IPv4 or IPv6 one
    [0x15, 0, 4, sendto], [0x20, 0, 0, 56], [0x15, 1, 0, 16], [0x15, 0, 1, 28], refuse(101),
    [0x06, 0, 0, 0x7fff0000],
  ]
  const code = new DataView(new ArrayBuffer(filter.length * 8)), program = new DataView(new ArrayBuffer(16))
  filter.forEach(([op, yes, no, value], at) => {
    code.setUint16(at * 8, op!, true)
    code.setUint8(at * 8 + 2, yes!)
    code.setUint8(at * 8 + 3, no!)
    code.setUint32(at * 8 + 4, value! >>> 0, true)
  })
  program.setUint16(0, filter.length, true)
  program.setBigUint64(8, BigInt(ptr(code.buffer)), true)
  must("seccomp", libc.prctl(22, 2, ptr(program.buffer), 0, 0))
}

/** ★ The restrictions are those of this thread, and only a program that takes its place gets them */
function become(command: string[]): never {
  const { symbols: libc } = dlopen("libc.so.6", { execve: { args: [FFIType.cstring, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } })
  const file = Bun.which(command[0]!) ?? command[0]!, kept: Buffer[] = []
  const list = (texts: string[]) => {
    const pointers = new BigUint64Array(texts.length + 1)
    texts.forEach((text, at) => { const bytes = Buffer.from(`${text}\0`); kept.push(bytes); pointers[at] = BigInt(ptr(bytes)) })
    return pointers
  }
  libc.execve(Buffer.from(`${file}\0`), ptr(list(command)), ptr(list(Object.entries(process.env).map(([name, value]) => `${name}=${value}`))))
  throw new Error(`could not start ${file}`)
}

if (import.meta.main) {
  restrict(JSON.parse(process.argv[2]!) as Places)
  become(process.argv.slice(3))
}
