# alfa

终端里的本地优先 coding agent。接上自己的 API 和模型，读对话、看改动、继续输入。

[English](README.md) · [日本語](README.ja.md)

```text
› 修复配置解析
  · read src/config.ts
  edit src/config.ts +2 -1
  - oldValue
  + newValue
  测试通过，现在保留空值。
›
```

## 安装与开始

一条命令安装最新版，无需先安装 Bun。

**macOS / Linux：**

```sh
curl -fsSL https://github.com/alfa-plus-laboratory/alfa/releases/latest/download/install.sh | sh
```

**Windows（PowerShell）：**

```powershell
irm https://github.com/alfa-plus-laboratory/alfa/releases/latest/download/install.ps1 | iex
```

安装脚本下载对应平台的压缩包，校验 SHA-256 后再解压。macOS/Linux 默认安装到 `~/.local/bin`，Windows 默认安装到 `%LOCALAPPDATA%\Programs\alfa`。若安装目录不在 `PATH` 中，按脚本打印的命令添加；脚本不会自动修改 shell 配置或环境变量。随后运行 `alfa` 配置模型。

也可以在 [Releases](https://github.com/alfa-plus-laboratory/alfa/releases/latest) 手动下载二进制（原始文件或 `.gz`）及校验文件。

**升级：**

```sh
alfa upgrade
```

**卸载：**先查看将删除的内容：

```sh
alfa uninstall
```

确认后，一条命令执行卸载：

```sh
alfa uninstall confirm
```

卸载会删除已安装的程序、全局配置、保存的凭据、会话数据，以及当前目录下存在的 `.alfa/`。其他项目的 `.alfa/` 和 `PATH` 设置保留。Windows 若提示可执行文件已改名，退出后按打印的清理命令删除残留文件。

Shell 命令可以用 macOS Seatbelt 或 Linux bubblewrap（通过系统包管理器安装 `bwrap`）隔离。这个沙盒是可选的，默认关闭，在 `/settings` → 沙盒 里打开。打开后如果没有可用的后端，shell 命令会被拒绝，文件工具仍可使用。Windows 可在装有 bubblewrap 的 WSL 中使用。

```sh
alfa
alfa -m gateway/model-id -p "说明这个项目"
git diff | alfa -p "检查这次改动"
alfa --continue
alfa --resume
```

配置使用五步向导：厂商 → 连接 → 凭据 → 模型 → 检查并连接。↑↓ 选择、Enter 确认，输入可搜索；模板预填端点和协议，高级鉴权设置按需展开，测试失败可返回修改草稿。日常对话保持单列简洁。

首次启动直接引导：厂商模板或自定义 API → 协议 → 地址 → 隐藏输入密钥 → 从列表选择模型或输入 ID → 真实请求测试，通过后设为默认模型。Esc 回到第一步；测试成功之前不保存任何内容。

`/setting` 的模型/厂商/凭据入口可添加、搜索、编辑、启用、禁用、删除厂商与模型记录、测试连接、切换模型。`/model provider/model` 保留，并在没有 `ALFA_MODEL` 覆盖时记住默认模型。不支持 `/models`、网络出错或列表不完整都不表示“没有模型”；始终支持手输 ID。本机或内网的端点可选择无密钥认证。

具名厂商共用三种协议适配器：`anthropic`、`openai-responses`（OpenAI-compatible Responses API）、`openai-chat`（OpenAI-compatible Chat Completions）。新的自定义端点默认走 Responses；不支持 `/responses` 的旧网关需显式选择 Chat Completions。模板只是预填值；支持自定义鉴权头和关闭模型发现。

普通设置在 `config.json`，凭据单独存在权限为 0600 的 `auth.json`。环境变量优先：`ALFA_MODEL`、`ALFA_KEY_<NAME>`、`ALFA_BASE_URL_<NAME>`，以及原有的 `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`、`OPENAI_API_KEY` / `OPENAI_BASE_URL`。设置里展示密钥和端点的生效来源。密钥隐藏或遮罩显示，没有完整显示密钥的命令。旧的 `alfa auth login/list/logout` 仍可使用。

### 使用本机模型

支持 Chat Completions 接口的服务都能用：llama.cpp、vLLM、SGLang、Ollama、LM Studio。在 `/settings` 里添加，协议选 Chat Completions，填地址即可，不需要密钥。

- alfa 会询问服务实际的上下文窗口并按它安排；设置里填了更小的数，就用更小的。至少需要 16K，不够时初始设置和 `/model` 不会接受这个模型；32K 以上比较宽裕。窗口大小由服务启动时决定，在 alfa 里填大一点并不会让它变大。
- 服务没有说明窗口大小时，alfa 按 32K 计算并提示你，实际数值在 `/settings` → 模型窗口 里填写。通过自己的网关使用已知的托管模型（Claude、GPT、Gemini 等）时，仍按它的完整窗口和完整提示词运行。
- 不需要密钥或使用内网地址的端点算本机端点，也可以在厂商上写 `"local": true` 或 `false` 指定。本机模型和 64K 以下的窗口使用精简的提示词和工具列表；在模型设置里写 `"profile": "full"` 或 `"compact"` 可以手动选择。
- 每个模型还可以设置 `sampling`、`thinkingBudget`、`extraBody`，`limit` 可以只填一半。服务支持时，`/effort none` 关闭思考。

## 对话与操作

只有一套单列时间线。回答、错误、审批、edit/write diff 留在终端原生滚动记录中；输入区只展示当前活动。`/detail` 找回最近一次完整工具记录，`/detail read` 或 `/detail <callID>` 按工具/调用查看。`/jobs`、`/agents` 查看后台任务。直接使用终端原生拖选与复制。

运行时，输入框上方一行显示它在做什么（思考、输出、哪个工具）、本回合用时和思考的尾巴；固定行显示计划进度、正在工作的子代理（结束的子代理保留记忆，主代理发消息即可让它接着干）和后台进程。底栏显示上下文占用、实际缓存命中率和输出速度。

- Enter 发送；运行中可补充或排队。Ctrl-J / Alt-Enter 换行。
- Esc 中断。Ctrl-C 清空或中断，空输入连续两次退出；Ctrl-D 退出。
- 输入 `/` 显示命令候选；↑↓ 选择、Tab 补全、Enter 执行。Shift-Tab 切换权限模式。
- 用 `@shot.png`、把文件拖进终端，或 Ctrl-V 粘贴剪贴板截图来附加图片。Cmd-V 只能粘贴文字，复制的图片要用 Ctrl-V；粘贴的 `data:image/…` 链接（Google 图片“复制图片地址”得到的就是它）也会作为图片附加。
- `/rewind` 把文件、对话或两者恢复到某条消息之前，不需要 git。Shell 命令造成的改动不在范围内。
- `/setting` 同时覆盖权限、外部路径、项目信任、语言、检查、子代理并发、思考、推理强度和压缩。
- 保留 `/context`、`/compact`、`/check`、`/trust`、`/language`、`/think`、`/effort`、`/agentflow`、`/resume`、`/clear`、`/skills`、`/mcp`、`/init`、`/history-clean`、`/reset`。

旧全屏界面留下的 `view` / `panels` 配置会被忽略，下次保存时移除。`-p` 和管道模式不会接管交互终端。

## 权限

alfa 默认自己干活（`auto`）。工作区里的读取和编辑直接执行；其余操作交给分类器判断：你要求得有多明确，对比可能造成的代价。你没要求过的高风险操作会退回给 alfa，让它换个办法，或者来问你。要碰工作区以外的目录时会先问你；授权过的目录用 `/access` 管理。如果你想不经分类器直接跑（比如在一次性容器里），可以在 `/settings` → auto 分类器 里关掉它，关之前会先警告。

按 Shift-Tab 切换模式，`--permission` 指定单次运行的模式。

| 模式 | 直接执行 | 需要你确认 |
|---|---|---|
| `confirm` | 无 | 所有操作，包括读取 |
| `default` | 读取、搜索、只查看的命令 | 编辑、其他所有命令、网络访问 |
| `acceptEdits` | 同上，加上工作区内的编辑 | 其他所有命令、网络访问 |
| `plan` | 不改动任何东西的操作 | 计划完成后是否执行 |
| `auto` | 通过上述检查的操作 | 你没有明确要求过的操作 |
| `bypass` | 所有操作，不做检查 | 无 |

只有一眼就能看出只做查看的命令，才算“只查看”：`ls`、`cat`、`grep`、`head`、`find -name`、`git log` 这类程序配常用选项，用 `|`、`&&`、`||` 或 `;` 连接。命令里有循环、变量、`$(…)`、`xargs`、`awk`，或有 alfa 不认识的选项时，按其他命令处理。工作区内的 `mkdir`、`touch`、`cp`、`mv` 算编辑。

会被其他程序执行或信任的文件（`.git`、CI 工作流、shell 启动文件），在 `acceptEdits` 下编辑仍要确认。`bypass` 不在 Shift-Tab 的循环里：只能用 `--permission bypass`、`/permission bypass` 或由宿主程序开启，且只在当前会话有效。要一直开启，只能在设置里选，并会先警告。

`--permission dontAsk` 等于 `default`，但原本要询问的一律拒绝。你写在 `config.json` 里的规则在所有模式下都生效：

```json
{ "permission": "default", "permissionModes": 2,
  "permissions": {
    "allow": ["Bash(npm test)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)"]
} }
```

`permission` 是启动时的模式。请同时保留 `"permissionModes": 2`：没有它时，alfa 按 0.20 之前的含义理解 `"default"`，也就是 `acceptEdits`，并会给出提示。

这是判断，不是隔离：alfa 执行的命令拥有你这个账户的权限。Shell 命令的 OS 沙盒是实验功能，可以在 `/settings` 里打开。打开后，命令只能写入工作区、临时目录和你授权的目录；存放密钥的文件被隐藏，git 的配置与 hooks 以及 `.alfa` 只读。

## 脚本与其他程序

`alfa -p "…"` 只把回答写到 stdout，工具记录写到 stderr，退出码表示这一轮是否完成。`--output-format json` 输出一行结果。用 `--input-format stream-json --output-format stream-json`，其他程序可以按 Claude Code 的格式驱动整个会话；`alfa host <op>` 管理模型服务和已保存的会话。详见 [从其他程序运行 alfa](docs/host.md)。

## 扩展、评测与开发

Skill 是带 `SKILL.md` 的文件夹，用 `/<skill 名>` 运行。MCP 服务器可以是程序，也可以是地址：

```json
{ "mcp": { "servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
} } }
```

`tools: { "include": […], "exclude": […] }` 选择提供哪些工具，`timeout` 以秒为单位。`/mcp` 查看状态，`/mcp reconnect <名称>` 重新启动。仓库在 `.alfa/mcp.json` 里定义的服务器要先 `/mcp trust <名称>`，定义变化后需要重新确认。第一次请求之前最多等待服务器 5 秒。

外部 API v1 支持工具、调用前后事件、`/x:name` 命令及纯文本通知。全局配置必须显式指定审阅过的扩展绝对路径和入口 SHA-256；扩展拥有**宿主权限**。见 [扩展接口](docs/extensions.md) 和 [示例](examples/extension.ts)。

三项可重复编码任务覆盖 CSV 解析、跨包 API 迁移、重试取消。[评测说明](eval/README.md) 包含独立验收测试、耗时、token、价格、审批次数、中断恢复。`eval/probes` 在同一个模型上比较两个版本的 alfa。夹具验证不是模型成功率，不宣称优于其它 agent。

源码需要 Bun ≥ 1.5。装有 [ripgrep](https://github.com/BurntSushi/ripgrep) 时用它搜索，否则使用内置搜索。

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

模型请求直连所配厂商，web/MCP 工具可另行联网。会话存在本地 SQLite，工具输出和调试日志可能包含项目内容。没有 alfa 账号或遥测服务。

设计记录：[DESIGN.md](DESIGN.md)。参与贡献：[CONTRIBUTING.md](CONTRIBUTING.md)；安全问题报告：[SECURITY.md](SECURITY.md)；更新记录：[CHANGELOG.md](CHANGELOG.md)。许可：[Apache-2.0](LICENSE)；第三方声明：[NOTICE](NOTICE)。
