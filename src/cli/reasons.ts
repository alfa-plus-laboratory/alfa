/**
 * Why an approval is asked for, in words for somebody deciding about one command.
 *
 * The code that reads a command (tool/bash/scan.ts, tool/web/url.ts) says what it found in
 * English, for the model and for a host program. The person gets that said shorter and in
 * their language. The English sentence is the key, as in gettext: one that isn't here is
 * shown as it is, and test/reasons.test.ts keeps this table and the reader together.
 */
import type { PromptRequest } from "../permission/gate.ts"
import { uiText } from "../i18n/index.ts"

const nested = () => uiText("runs one command inside another", "命令里嵌套了另一条命令", "コマンドの中で別のコマンドを実行します")

/** `what` is the command, option or file in question: the group, or the part after the colon */
const PLAIN: ReadonlyArray<[RegExp, (what: string) => string]> = [
  [/^contains a block of text/, () => uiText("has a block of text in it (<<) that alfa did not check", "含有一段内嵌文本（<<），alfa 没有检查其中的内容", "埋め込みテキスト（<<）を含み、alfa はその中身を確認していません")],
  [/^contains (?:process|command) substitution/, nested],
  [/could not split into sub-commands/, () => unclear()],
  [/^runs in the background/, () => uiText("keeps running in the background", "会在后台继续运行", "バックグラウンドで動き続けます")],
  [/^contains arithmetic/, () => uiText("has a calculation in it, $((…))", "含有算式 $((…))", "計算式 $((…)) を含みます")],
  [/^contains \$'/, () => uiText("writes characters as codes, $'…'", "用转义码书写字符 $'…'", "文字をコードで書いています（$'…'）")],
  [/^defines a function$/, () => uiText("defines a function", "定义了一个函数", "関数を定義します")],
  [/^contains a loop, a condition or a group$/, () => uiText("has a loop, a condition or a group in it", "含有循环、条件或命令组", "ループ・条件・グループを含みます")],
  [/^redirects a file/, () => uiText("reads or writes a file with < or >", "用 < 或 > 读写文件", "< や > でファイルを読み書きします")],
  [/^the command's name is only known/, (what) => uiText(`which command this is shows only when it runs: ${what}`, `运行时才能确定是哪条命令：${what}`, `どのコマンドかは実行時に決まります：${what}`)],
  [/^invoked by path/, (what) => uiText(`runs a program by its path: ${what}`, `按路径运行程序：${what}`, `パスを指定してプログラムを実行します：${what}`)],
  [/^elevates privileges or runs/, (what) => /^(?:sudo|doas|su|pkexec|run0)$/.test(what)
    ? uiText(`runs with the rights of another user: ${what}`, `以其他用户的权限运行：${what}`, `別のユーザーの権限で実行します：${what}`)
    : uiText(`runs another command: ${what}`, `会运行另一条命令：${what}`, `別のコマンドを実行します：${what}`)],
  [/^invokes a shell directly/, (what) => uiText(`starts another shell: ${what}`, `启动另一个 shell：${what}`, `別のシェルを起動します：${what}`)],
  [/^reaches the network/, (what) => uiText(`uses the network: ${what}`, `访问网络：${what}`, `ネットワークを使います：${what}`)],
  [/^pushes to a remote$/, () => uiText("pushes to a remote repository", "推送到远程仓库", "リモートリポジトリへ push します")],
  [/^runs another program or writes files/, (what) => uiText(`can run other programs or write files: ${what}`, `可以运行其他程序或写入文件：${what}`, `別のプログラムの実行やファイルの書き込みができます：${what}`)],
  [/^package manager write/, (what) => uiText(`installs packages, and their scripts run too: ${what}`, `安装软件包，其中的脚本也会运行：${what}`, `パッケージを導入し、そのスクリプトも実行されます：${what}`)],
  [/is on this machine or this private network$|^this address is on the local machine/, () => uiText("an address on this machine or in your own network", "地址在本机或内网", "このマシンまたは内部ネットワークのアドレスです")],
  [/^unreadable answer/, () => uiText("the check answered in a way alfa can't read", "检查的回答无法识别", "判定の回答を読み取れませんでした")],
  // The reasons of env/git.ts
  [/^alfa doesn't know the setting (\S+) /, (what) => uiText(`the repository has a git setting that alfa doesn't know: ${what}`, `仓库里有 alfa 不认识的 git 设置：${what}`, `リポジトリに alfa の知らない git 設定があります：${what}`)],
  [/^next to another command git runs with your settings/, (what) => uiText(`git may start a program of this repository next to another command: ${what}`, `与其他命令同行时，git 可能启动这个仓库指定的程序：${what}`, `他のコマンドと並ぶと、git がこのリポジトリのプログラムを起動する可能性があります：${what}`)],
  [/^(?:the repository is not an ordinary one|git finds no repository|alfa can't read the repository)/, () => uiText("this isn't an ordinary repository, so git may look elsewhere", "这不是普通的 git 仓库，git 可能读取别处的内容", "通常のリポジトリではないため、git が別の場所を参照する可能性があります")],
  [/^git (?:takes too long|doesn't say|would show|shows more)|^a file was renamed in a merge|^it names a commit by/, () => uiText("alfa can't tell which files git would show", "alfa 无法确定 git 会显示哪些文件", "git がどのファイルを表示するか alfa には分かりません")],
  // The reasons of permission/quiet.ts that are about a file
  [/^(?:it would also search files, and )?(.+) may hold a secret$/, (what) => uiText(`may hold passwords or keys: ${what}`, `可能含有密码或密钥：${what}`, `パスワードや鍵を含む可能性があります：${what}`)],
  [/^(?:it would also search files, and )?a rule of the user is about (.+)$/, (what) => uiText(`one of your rules is about this file: ${what}`, `你的规则涉及这个文件：${what}`, `あなたのルールの対象です：${what}`)],
  [/^it names another computer/, () => uiText("reaches another computer, and Windows signs in to it with your account", "会访问另一台计算机，Windows 会用你的账户登录", "別のコンピューターに接続し、Windows があなたのアカウントでサインインします")],
  [/^a command in front of it may change which files it shows$/, () => uiText("a command before it may change which files this one shows", "前面的命令可能改变它会显示哪些文件", "前のコマンドによって、表示されるファイルが変わる可能性があります")],
  [/^(.+) is a file that other programs run or trust$/, (what) => uiText(`other programs run or trust this file: ${what}`, `其他程序会运行或信任这个文件：${what}`, `他のプログラムが実行または信頼するファイルです：${what}`)],
  [/^plain http /, () => uiText("http without encryption: the page can be changed on its way here", "未加密的 http，内容可能在途中被改动", "暗号化されない http です。途中で改変される可能性があります")],
]

function unclear(): string {
  return uiText("alfa can't tell the parts of this command apart", "alfa 分不清这行命令由哪几部分组成", "コマンドの区切りを alfa が判別できません")
}

export function plainReason(reason: string): string {
  const entry = PLAIN.find(([known]) => known.test(reason))
  return entry ? entry[1](entry[0].exec(reason)![1] ?? reason.slice(reason.indexOf(": ") + 2)) : reason
}

/** A refusal by a mode or a rule, whose text tells the model what to do next */
const REFUSED: ReadonlyArray<[RegExp, () => string]> = [
  [/^Blocked by the auto-mode classifier/, () => uiText("auto held this back: it has a risk that your request does not cover", "auto 拦下了这一步：有风险，且不在你的要求之内", "auto が止めました：依頼の範囲を超えるリスクがあります")],
  [/^Blocked for now: the auto-mode classifier/, () => uiText("auto held this back: its risk check gave no usable answer", "auto 拦下了这一步：风险检查没有给出可用的结果", "auto が止めました：リスク判定の結果が得られませんでした")],
  [/^Permission denied by rule/, () => uiText("your rules deny this", "你的规则禁止此操作", "あなたのルールで禁止されています")],
  [/^Permission denied: plan mode is on/, () => uiText("not run: plan mode changes nothing", "未执行：plan 模式不做任何改动", "未実行：plan モードでは変更しません")],
  [/ needs approval, and nobody can give it in this run/, () => uiText("not run: this needs your approval, and nobody can be asked here", "未执行：需要你确认，而这里无法询问", "未実行：承認が必要ですが、ここでは確認できません")],
]

/** A failed call's error for the person at the screen; undefined = it is a plain error */
export function refusal(error: string): string | undefined {
  return REFUSED.find(([known]) => known.test(error))?.[1]()
}

/** What was found about this operation, each thing once */
export function findings(request: PromptRequest): string[] {
  return [...new Set((request.reasons ?? []).map(plainReason))]
}

/** The one line of the card that says why there is a card */
export function approvalReason(request: PromptRequest): string {
  if (request.cause === "auto") return uiText(
    "auto held back several steps in a row, so you decide this one. Allowing it lets auto go on.",
    "auto 连续拦下了几步操作，这一步由你决定。放行后 auto 继续。",
    "auto が続けて操作を止めたため、これはあなたが判断します。許可すると auto が再開します。",
  )
  if (request.cause === "auto-failed") return uiText(
    "auto's risk check failed twice in a row, so you decide this one.",
    "auto 的风险检查连续两次没有结果，这一步由你决定。",
    "auto のリスク判定が 2 回続けて失敗したため、これはあなたが判断します。",
  )
  const found = findings(request)
  if (found.length) return found.join(uiText("; ", "；", "／"))
  if (request.cause === "mode") return uiText("confirm mode asks about every step", "confirm 模式下每一步都会询问", "confirm モードでは毎回確認します")
  if (request.cause === "structure") return unclear()
  switch (request.permission) {
    case "bash": return uiText("may change something", "可能会改动文件或系统", "ファイルやシステムを変更する可能性があります")
    case "edit": return uiText("changes a file", "会修改文件", "ファイルを変更します")
    case "read": return uiText("may hold passwords or keys", "可能含有密码或密钥", "パスワードや鍵を含む可能性があります")
    case "webfetch":
    case "websearch": return uiText("uses the network", "访问网络", "ネットワークを使います")
    case "mcp": return uiText("a tool of an MCP server; alfa can't tell what it does", "MCP 服务器的工具，alfa 无法判断它会做什么", "MCP サーバーのツールです。何をするかは alfa には分かりません")
    default: return uiText("this mode asks first", "当前模式下需要先询问", "このモードでは先に確認します")
  }
}

/** The permission's name in the rules is `path.read`; on the card it is what happens */
export function operationName(permission: string): string {
  switch (permission) {
    case "path.read": return uiText("read outside the workspace", "读取工作区外的内容", "作業範囲外の読み取り")
    case "path.write": return uiText("write outside the workspace", "写入工作区外", "作業範囲外への書き込み")
    case "ssh.host": return "ssh"
    default: return permission
  }
}
