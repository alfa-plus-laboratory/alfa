# alfa

ターミナルで動く coding agent。ホスト型でも自分のマシンのものでも、選んだモデルで動きます。プロジェクトを読み、ファイルを編集し、コマンドを実行し、変更をすべて表示します。

[English](README.md) · [中文](README.zh.md)

```text
› 設定パーサーを修正
  · read src/config.ts
  edit src/config.ts +2 -1
  - oldValue
  + newValue
  テストに成功。空の値も保持します。
›
```

## インストールと起動

最新リリースを 1 コマンドでインストールできます。Bun は不要です。

**macOS / Linux：**

```sh
curl -fsSL https://github.com/alfa-plus-laboratory/alfa/releases/latest/download/install.sh | sh
```

**Windows（PowerShell）：**

```powershell
irm https://github.com/alfa-plus-laboratory/alfa/releases/latest/download/install.ps1 | iex
```

Windows では [Git for Windows](https://gitforwindows.org) も入れてください。alfa はその bash でコマンドを実行し、ない場合は毎回確認します。[Windows でのその他の違い](docs/terminal.md#on-windows)。

スクリプトは対応プラットフォームの圧縮バイナリを取得し、SHA-256 を検証してから展開します。インストール先は macOS/Linux では `~/.local/bin`、Windows では `%LOCALAPPDATA%\Programs\alfa` です。ディレクトリが `PATH` にない場合は、表示されたコマンドで追加してください。スクリプトは shell 設定や環境変数を自動変更しません。その後 `alfa` を実行してモデルを設定します。

[Releases](https://github.com/alfa-plus-laboratory/alfa/releases/latest) からバイナリ（そのまま、または `.gz`）とチェックサムを手動で取得することもできます。

**更新：**

```sh
alfa upgrade
```

**アンインストール：**まず削除対象を確認します。

```sh
alfa uninstall
```

確認後、次の 1 コマンドで削除します。

```sh
alfa uninstall confirm
```

インストール済みバイナリ、グローバル設定、保存済み認証情報、セッションデータ、現在のディレクトリにある `.alfa/` を削除します。他のプロジェクトの `.alfa/` と `PATH` 設定は残ります。Windows で実行ファイルの名前変更が報告された場合は、終了後に表示されたコマンドで残りのファイルを削除してください。

```sh
alfa
alfa -m gateway/model-id -p "このプロジェクトを説明して"
git diff | alfa -p "この変更をレビューして"
alfa --continue
alfa --resume
```

初回起動では、プロバイダー、アドレス、キー、モデルを順に聞き、短いリクエストを 1 回送って接続を確かめます。テストに成功するまで何も保存しません。Esc で最初の手順に戻ります。

`/model` でモデルを切り替え、`/settings` → **接続とキー** でプロバイダーの追加・変更・テストができます。サーバーがモデル一覧を返さない場合は、モデル ID を手で入力してください。shell からは `alfa auth login`、`list`、`logout` も使えます。

対応するプロトコルは `anthropic`、`openai-responses`（OpenAI の Responses API）、`openai-chat`（Chat Completions）の 3 つです。カスタムアドレスの既定は Responses です。`/responses` のないゲートウェイやサーバーでは Chat Completions を選んでください。

設定は `~/.config/alfa/config.json` に、キーは別に `~/.local/share/alfa/auth.json` に保存され、キーのファイルを読めるのは自分のアカウントだけです。環境変数はどちらよりも優先されます：`ALFA_MODEL`、`ALFA_KEY_<NAME>`、`ALFA_BASE_URL_<NAME>`、`ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`。

### 自分のマシンのモデルを使う

Chat Completions API を持つサーバーなら使えます：llama.cpp、vLLM、SGLang、Ollama、LM Studio。初期設定で **ローカルモデル** を選ぶか、`/settings` でアドレスを追加します。キーは不要です。

- alfa はサーバーに実際のコンテキスト長を問い合わせ、その値で動きます。設定にそれより小さい値があれば、小さいほうを使います。最低 16K が必要で、足りないモデルは初期設定と `/model` で選べません。余裕を持つなら 32K 以上です。長さを決めるのはサーバーの起動時の指定で、alfa の設定を大きくしても増えません。
- サーバーがコンテキスト長を知らせない場合は 32K とみなし、その旨を表示します。実際の値は `/settings` → モデル上限 で設定します。自分のゲートウェイ経由で既知のホスト型モデル（Claude、GPT、Gemini など）を使う場合は、本来の長さと完全なプロンプトのまま動きます。
- キーが不要、またはプライベートアドレスのエンドポイントはローカルとして扱います。プロバイダーの `"local": true` / `false` で指定もできます。ローカルモデルと 64K 以下のコンテキストでは、短いプロンプトと短いツール一覧を使います。モデル設定の `"profile": "full"` / `"compact"` で手動選択できます。
- モデルごとに `sampling`、`thinkingBudget`、`extraBody` も設定でき、`limit` は片方だけでもかまいません。サーバーが対応していれば `/effort none` で思考をオフにします。

## 会話と操作

会話は端末のスクロール履歴に書き込まれます。回答、エラー、承認、diff はそこに残り、選択とコピーも普段どおり使えます。`/detail` で直近のツール呼び出しの全体、`/detail read` または `/detail <callID>` でそれ以前のものを確認できます。`/jobs` と `/agents` はバックグラウンドの作業を表示します。

作業中は、入力欄の上の行に何をしているかと経過時間を表示し、その下に計画の進み具合、サブエージェント、バックグラウンドのコマンドを表示します。フッターにはコンテキストの使用量、プロンプトのうちプロバイダーのキャッシュから来た割合、使ったトークン数、出力速度を表示します。

- Enter で送信。作業中に送ったメッセージは、次のステップで alfa に届きます。Ctrl-J / Alt-Enter で改行(Windows Terminal では Ctrl-J)。
- Esc で中断。Ctrl-C で消去または中断、空入力で二度押すと終了。Ctrl-D で終了。
- Shift-Tab で権限モードを変更します。`@` でワークスペースのパスを補完し、`/help` でコマンドの一覧を表示します。
- `@shot.png`、ファイルのドラッグ、または Ctrl-V(クリップボードのスクリーンショット。Windows Terminal では Alt-V)で画像を添付できます。Cmd-V はテキストしか貼り付けないため、コピーした画像には Ctrl-V を使います。貼り付けた `data:image/…` URL(Google 画像の「画像アドレスをコピー」で得られるもの)も画像として添付されます。
- `/rewind` でファイル、会話、またはその両方を、あるメッセージの前に戻せます。git は不要です。Shell コマンドによる変更は対象外です。
- そのほかの設定は `/settings` にあります：テーマ、ツール出力、権限、フォルダー、信頼、言語、思考と推論の深さ、圧縮。

詳しくは [端末ガイド](docs/terminal.md)（英語）を参照してください。

## 権限

alfa は既定で自分で作業を進めます（`auto`）。ワークスペース内の読み取りと編集はそのまま実行し、それ以外は先にモデルが審査します。どれだけ明確に頼まれたかと、起こり得る損失を比べます。頼まれていない高リスクな操作は alfa に戻され、別の方法を取るか、あなたに確認します。ワークスペースの外のファイルを最初に読む前にも確認します。審査のたびにモデルへのリクエストが 1 回増えます。`/settings` → auto 分類器 で審査に使うモデルを変えるか、警告のあとでオフにできます。

Shift-Tab でモードを切り替え、`--permission` でその実行だけのモードを指定します。

| モード | そのまま実行 | 確認するもの |
|---|---|---|
| `confirm` | なし | 読み取りも含めすべて |
| `default` | 読み取り、検索、見るだけのコマンド | 編集、その他のコマンド、ネットワーク |
| `acceptEdits` | 上に加えてワークスペース内の編集 | その他のコマンド、ネットワーク |
| `plan` | 何も変更しない操作 | できあがった計画を実行するか |
| `auto` | 上記の審査を通ったもの | 何度も止められたとき、審査が 2 回続けて失敗したとき、ワークスペースの外を最初に読むとき |
| `bypass` | すべて（審査なし） | 自分のルールが確認を求めるものだけ |

「見るだけのコマンド」とは、見るだけだとひと目で分かるものです。`ls`、`cat`、`grep`、`head`、`find -name`、`git log` などのプログラムを普段のオプションで使い、`|`、`&&`、`||`、`;` でつないだものが当てはまります。ループ、変数、`$(…)`、`xargs`、`awk`、または alfa が知らないオプションがあれば、その他のコマンドとして扱います。ワークスペース内の `mkdir`、`touch`、`cp`、`mv` は編集に数えます。

他のプログラムが実行または信頼するファイル（`.git`、CI ワークフロー、シェルの起動ファイル）の編集は、`acceptEdits` でも確認します。`bypass` は Shift-Tab では選べません。`--permission bypass`、`/permission bypass`、ホストプログラムからのみ有効にでき、そのセッションだけで有効です。常に有効にするには設定から選びます。先に警告が出ます。

`--permission dontAsk` は `default` と同じですが、確認が必要なものはすべて拒否します。`config.json` に書いた自分のルールはどのモードでも有効です。

```json
{ "permission": "default", "permissionModes": 2,
  "permissions": {
    "allow": ["Bash(npm test)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)", "Bash(docker *)"]
} }
```

コマンドラインでは、ルールは書かれた文字のとおりに照合され、alfa の普段のやり方に対する歯止めになります。プログラムはどのファイルも開け、ほかのどのプログラムも起動できます。それに対する境界は、サンドボックスとあなたのアカウントの権限です。

`Bash` ルールは行の中のコマンドを 1 つずつ照合します。ループ、`$(…)`、`sh -c '…'` の中や、`sudo`、`env`、`timeout` などの後ろも対象です。`git -C x push` は `git push` とは別のコマンドなので、あるプログラムを使わせたくないときは丸ごと拒否します（`Bash(docker *)`）。`Read` と `Edit` は alfa 自身のツールには完全に効きます。コマンドラインでは、リダイレクトと、`cat`、`cp`、`rm`、`sed -i` などよく使うプログラムの後ろに書かれたファイルが対象です。全体の一覧は[端末ガイド](docs/terminal.md#your-own-rules)（英語）にあります。

`permission` は起動時のモードです。`"permissionModes": 2` も一緒に書いてください。ない場合、alfa は `"default"` を 0.20 より前の意味、つまり `acceptEdits` として扱い、その旨を表示します。

これは判断であって隔離ではありません。alfa が実行するコマンドはあなたのアカウントの権限で動き、審査が誤ることもあります。Shell コマンド用の OS サンドボックスは実験的機能で、`/settings` から有効にできます。有効にすると、コマンドが書き込めるのはワークスペース、一時フォルダ、許可したフォルダだけです。通常秘密情報を含むファイルは見えず、git の設定と hooks、`.alfa` は読み取り専用になります。ネットワークは制限しません。macOS、または bubblewrap（`bwrap`）を入れた Linux が必要で、Windows では WSL の中で使えます。有効なのに動作しない場合、shell コマンドは拒否されます。

## スクリプトと他のプログラム

`alfa -p "…"` は最終的な回答だけを stdout に出力します。ツールの記録は stderr に出力し、終了コードでターンが完了したかを示します。パイプでは、回答は最後にまとめて出力されます。この実行では誰も承認できないため、確認が必要な操作は拒否されます。モードは `--permission` で指定します。`--output-format json` は結果を 1 行で出力します。`--input-format stream-json --output-format stream-json` を使うと、他のプログラムから Claude Code の形式でセッション全体を操作できます。`alfa host <op>` はモデルサーバーと保存済みセッションを扱います。詳しくは [他のプログラムから alfa を使う](docs/host.md) を参照してください。

## Skill・MCP・拡張

Skill は `SKILL.md` を含むフォルダで、`/<skill 名>` で実行します。MCP サーバーにはプログラムとアドレスのどちらも指定できます。

```json
{ "mcp": { "servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
} } }
```

`tools: { "include": […], "exclude": […] }` で提供するツールを選び、`timeout` は秒単位です。`/mcp` で状態を確認し、`/mcp reconnect <名前>` で再起動します。リポジトリの `.alfa/mcp.json` にあるサーバーは `/mcp trust <名前>` を待ち、定義が変わると再び確認が必要です。最初のリクエストの前に、サーバーの接続を最大 5 秒待ちます。

拡張は TypeScript でツール、コマンド、フックを追加します。自分の設定にパスとチェックサムで登録し、**alfa と同じ権限**で動きます。[API](docs/extensions.md) と [サンプル](examples/extension.ts) を参照してください。

## プライバシー

モデルへのリクエストは、設定したプロバイダーに直接送られます。web と MCP のツールは独自に通信します。対話セッションは 1 日に最大 1 回、新しいリリースがあるかを GitHub に問い合わせますが、自動ではインストールしません。alfa のアカウントもテレメトリーもありません。セッション、ツール出力、ログはこのマシンの `~/.local/share/alfa` に残り、プロジェクトの内容を含むことがあります。

## ビルド

ソース開発は Bun ≥ 1.5 が必要です。[ripgrep](https://github.com/BurntSushi/ripgrep) があれば検索に使い、なければ内蔵の検索を使います。

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

`eval/` には受け入れテスト付きのコーディング課題と、同じモデルで alfa の 2 つのバージョンを比べるプローブがあります（[手順](eval/README.md)）。`--report <ファイル>` は 1 回の実行のトークン数を書き出します。

設計：[DESIGN.md](DESIGN.md)。コントリビュート：[CONTRIBUTING.md](CONTRIBUTING.md)、セキュリティ報告：[SECURITY.md](SECURITY.md)、変更履歴：[CHANGELOG.md](CHANGELOG.md)。ライセンス：[Apache-2.0](LICENSE)、第三者表記：[NOTICE](NOTICE)。
