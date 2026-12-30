# alfa

终端里的 coding agent。用你选的模型工作，托管的或自己机器上的都行：它读项目、改文件、跑命令，每处改动都给你看。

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

在 Windows 上请同时安装 [Git for Windows](https://gitforwindows.org)：alfa 用它的 bash 运行命令，没有它时每条命令都会询问。[Windows 上的其他差异](docs/terminal.md#on-windows)。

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

```sh
alfa
alfa -m gateway/model-id -p "说明这个项目"
git diff | alfa -p "检查这次改动"
alfa --continue
alfa --resume
```

首次启动会依次询问厂商、地址、密钥和模型，并用一次简短请求测试连接。测试成功之前不保存任何内容。Esc 回到第一步。

`/model` 切换模型，`/settings` → **厂商与密钥** 添加、修改和测试厂商。服务不提供模型列表时，手动输入模型 ID 即可。在 shell 里也可以用 `alfa auth login`、`list` 和 `logout`。

alfa 支持三种协议：`anthropic`、`openai-responses`（OpenAI 的 Responses API）和 `openai-chat`（Chat Completions）。自定义地址默认用 Responses；网关或服务没有 `/responses` 时，请选 Chat Completions。

设置在 `~/.config/alfa/config.json`；密钥单独存在 `~/.local/share/alfa/auth.json`，只有你的账户能读。环境变量优先于两者：`ALFA_MODEL`、`ALFA_KEY_<NAME>`、`ALFA_BASE_URL_<NAME>`、`ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`。

### 使用本机模型

支持 Chat Completions 接口的服务都能用：llama.cpp、vLLM、SGLang、Ollama、LM Studio。在初始设置里选 **本地模型**，或在 `/settings` 里添加地址，不需要密钥。

- alfa 会询问服务实际的上下文窗口并按它安排；设置里填了更小的数，就用更小的。至少需要 16K，不够时初始设置和 `/model` 不会接受这个模型；32K 以上比较宽裕。窗口大小由服务启动时决定，在 alfa 里填大一点并不会让它变大。
- 服务没有说明窗口大小时，alfa 按 32K 计算并提示你，实际数值在 `/settings` → 模型窗口 里填写。通过自己的网关使用已知的托管模型（Claude、GPT、Gemini 等）时，仍按它的完整窗口和完整提示词运行。
- 不需要密钥或使用内网地址的端点算本机端点，也可以在厂商上写 `"local": true` 或 `false` 指定。本机模型和 64K 以下的窗口使用精简的提示词和工具列表；在模型设置里写 `"profile": "full"` 或 `"compact"` 可以手动选择。
- 每个模型还可以设置 `sampling`、`thinkingBudget`、`extraBody`，`limit` 可以只填一半。服务支持时，`/effort none` 关闭思考。

## 对话与操作

对话写在终端自己的滚动记录里：回答、错误、审批和 diff 都留在那里，选择和复制照常可用。`/detail` 查看最近一次工具调用的完整内容，`/detail read` 或 `/detail <callID>` 查看更早的。`/jobs` 和 `/agents` 查看后台任务。

工作时，输入框上方一行显示它在做什么、用了多久；下面几行是计划进度、子代理和后台命令。底栏显示上下文占用、提示词中来自厂商缓存的比例、已用 token 和输出速度。

- Enter 发送；alfa 工作时，它会在下一步看到你的消息。Ctrl-J / Alt-Enter 换行（Windows Terminal 中用 Ctrl-J）。
- Esc 中断。Ctrl-C 清空或中断，空输入连续两次退出；Ctrl-D 退出。
- 输入 `/` 显示命令候选；↑↓ 选择、Tab 补全、Enter 执行。Shift-Tab 切换权限模式。
- 用 `@shot.png`、把文件拖进终端，或 Ctrl-V（Windows Terminal 中用 Alt-V）粘贴剪贴板截图来附加图片。Cmd-V 只能粘贴文字，复制的图片要用 Ctrl-V；粘贴的 `data:image/…` 链接（Google 图片“复制图片地址”得到的就是它）也会作为图片附加。
- `/rewind` 把文件、对话或两者恢复到某条消息之前，不需要 git。Shell 命令造成的改动不在范围内。
- 其他设置都在 `/settings`：主题、工具输出、权限、目录、信任、语言、思考与推理强度、压缩。`/help` 列出所有命令。

更多内容见 [终端使用指南](docs/terminal.md)（英文）。

## 权限

alfa 默认自己干活（`auto`）。工作区里的读取和编辑直接执行；其余操作先由模型检查：你要求得有多明确，对比可能造成的代价。你没要求过的高风险操作会退回给 alfa，让它换个办法，或者来问你。第一次读取工作区以外的文件时会先问你。每次检查多花一次模型请求；在 `/settings` → auto 分类器 里可以换一个模型来检查，或在警告之后关掉它。

按 Shift-Tab 切换模式，`--permission` 指定单次运行的模式。

| 模式 | 直接执行 | 需要你确认 |
|---|---|---|
| `confirm` | 无 | 所有操作，包括读取 |
| `default` | 读取、搜索、只查看的命令 | 编辑、其他所有命令、网络访问 |
| `acceptEdits` | 同上，加上工作区内的编辑 | 其他所有命令、网络访问 |
| `plan` | 不改动任何东西的操作 | 计划完成后是否执行 |
| `auto` | 通过上述检查的操作 | 多次被拦下、检查连续两次失败，以及第一次读取工作区外的文件 |
| `bypass` | 所有操作，不做检查 | 只有你自己的规则要求确认的 |

只有一眼就能看出只做查看的命令，才算“只查看”：`ls`、`cat`、`grep`、`head`、`find -name`、`git log` 这类程序配常用选项，用 `|`、`&&`、`||` 或 `;` 连接。命令里有循环、变量、`$(…)`、`xargs`、`awk`，或有 alfa 不认识的选项时，按其他命令处理。工作区内的 `mkdir`、`touch`、`cp`、`mv` 算编辑。

会被其他程序执行或信任的文件（`.git`、CI 工作流、shell 启动文件），在 `acceptEdits` 下编辑仍要确认。`bypass` 不在 Shift-Tab 的循环里：只能用 `--permission bypass`、`/permission bypass` 或由宿主程序开启，且只在当前会话有效。要一直开启，只能在设置里选，并会先警告。

`--permission dontAsk` 等于 `default`，但原本要询问的一律拒绝。你写在 `config.json` 里的规则在所有模式下都生效：

```json
{ "permission": "default", "permissionModes": 2,
  "permissions": {
    "allow": ["Bash(npm test)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)", "Bash(docker *)"]
} }
```

对命令行来说，规则按字面文本匹配，防的是 alfa 的常规做法。程序可以打开任何文件、启动任何其他程序；真正的边界是沙盒和你这个账户的权限。

`Bash` 规则会与命令行中的每条命令逐一比较，包括循环、`$(…)`、`sh -c '…'` 里的，以及 `sudo`、`env`、`timeout` 等后面的。`git -C x push` 和 `git push` 是两条不同的命令，所以要禁用某个程序，就整个禁掉：`Bash(docker *)`。`Read` 和 `Edit` 对 alfa 自己的工具完全有效；在命令行里，它们覆盖重定向，以及 `cat`、`cp`、`rm`、`sed -i` 等常用程序后面写出的文件。完整列表见[终端使用指南](docs/terminal.md#your-own-rules)（英文）。

`permission` 是启动时的模式。请同时保留 `"permissionModes": 2`：没有它时，alfa 按 0.20 之前的含义理解 `"default"`，也就是 `acceptEdits`，并会给出提示。

这是判断，不是隔离：alfa 执行的命令拥有你这个账户的权限，检查也可能判断错。Shell 命令的 OS 沙盒是实验功能，可以在 `/settings` 里打开。打开后，命令只能写入工作区、临时目录和你授权的目录；通常存放密钥的文件被隐藏，git 的配置与 hooks 以及 `.alfa` 只读。它不限制网络。需要 macOS，或装有 bubblewrap（`bwrap`）的 Linux；Windows 上可在 WSL 里使用。打开后如果沙盒无法工作，shell 命令会被拒绝。

## 脚本与其他程序

`alfa -p "…"` 只把最终回答写到 stdout，工具记录写到 stderr，退出码表示这一轮是否完成。在管道里，回答在结束时一次写出。这种运行没有人能审批，需要询问的操作一律拒绝；用 `--permission` 指定模式。`--output-format json` 输出一行结果。用 `--input-format stream-json --output-format stream-json`，其他程序可以按 Claude Code 的格式驱动整个会话；`alfa host <op>` 管理模型服务和已保存的会话。详见 [从其他程序运行 alfa](docs/host.md)。

## Skill、MCP 与扩展

Skill 是带 `SKILL.md` 的文件夹，用 `/<skill 名>` 运行。MCP 服务器可以是程序，也可以是地址：

```json
{ "mcp": { "servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
} } }
```

`tools: { "include": […], "exclude": […] }` 选择提供哪些工具，`timeout` 以秒为单位。`/mcp` 查看状态，`/mcp reconnect <名称>` 重新启动。仓库在 `.alfa/mcp.json` 里定义的服务器要先 `/mcp trust <名称>`，定义变化后需要重新确认。第一次请求之前最多等待服务器 5 秒。

扩展用 TypeScript 增加工具、命令和钩子。它们按路径和校验和写在你自己的配置里，拥有**与 alfa 相同的权限**。见 [扩展接口](docs/extensions.md) 和 [示例](examples/extension.ts)。

## 隐私

模型请求直接发给你配置的厂商。web 和 MCP 工具会自行联网；交互会话每天最多向 GitHub 询问一次有没有新版本，不会自动安装。没有 alfa 账号，也没有遥测。会话、工具输出和日志保存在本机的 `~/.local/share/alfa`，其中可能包含项目内容。

## 构建

源码需要 Bun ≥ 1.5。装有 [ripgrep](https://github.com/BurntSushi/ripgrep) 时用它搜索，否则使用内置搜索。

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

`eval/` 里有带验收测试的编码任务，以及在同一个模型上比较两个 alfa 版本的探针（[说明](eval/README.md)）。`--report <文件>` 写出一次运行的 token 数据。

设计记录：[DESIGN.md](DESIGN.md)。参与贡献：[CONTRIBUTING.md](CONTRIBUTING.md)；安全问题报告：[SECURITY.md](SECURITY.md)；更新记录：[CHANGELOG.md](CHANGELOG.md)。许可：[Apache-2.0](LICENSE)；第三方声明：[NOTICE](NOTICE)。
