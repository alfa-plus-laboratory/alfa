# alfa

ターミナルで動く、ローカル優先の coding agent。自分の API とモデルを設定し、会話を読み、変更を確認し、そのまま入力を続けられます。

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

Shell コマンドは macOS Seatbelt または Linux bubblewrap（OS のパッケージ管理で `bwrap` をインストール）で隔離できます。このサンドボックスは任意で、既定ではオフです。`/settings` → OS サンドボックス でオンにします。オンのとき使えるバックエンドがなければ shell コマンドを拒否し、ファイルツールは引き続き利用できます。Windows では bubblewrap を入れた WSL で使えます。

```sh
alfa
alfa -m gateway/model-id -p "このプロジェクトを説明して"
git diff | alfa -p "この変更をレビューして"
alfa --continue
alfa --resume
```

初回起動は、テンプレートまたはカスタム API → プロトコル → アドレス → 非表示のキー入力 → 一覧からの選択または ID 入力 → 実際の接続テスト、の順に進み、成功したモデルが既定になります。Esc で最初の手順に戻ります。テストに成功するまで何も保存しません。

`/setting` のモデル・プロバイダー・認証情報から、追加、検索、編集、有効化、無効化、削除、接続テスト、切り替えができます。`/model provider/model` も利用でき、`ALFA_MODEL` の上書きがなければデフォルトを保存します。`/models` 未対応、通信失敗、不完全な一覧は「モデルがない」という意味ではありません。ID の手動入力は常に可能です。このマシンや内部ネットワークの API はキーなしで使えます。

名前付きプロバイダーは `anthropic`、`openai-responses`（OpenAI-compatible Responses API）、`openai-chat`（OpenAI-compatible Chat Completions）の 3 種類のアダプターを共有します。新しいカスタムエンドポイントは Responses が既定です。`/responses` 非対応の従来ゲートウェイでは Chat Completions を明示的に選択します。独自の認証ヘッダーとモデル取得の無効化にも対応します。

通常設定は `config.json`、キーは権限 0600 の `auth.json` に分離します。環境変数が優先されます：`ALFA_MODEL`、`ALFA_KEY_<NAME>`、`ALFA_BASE_URL_<NAME>`、従来の `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` と `OPENAI_API_KEY` / `OPENAI_BASE_URL`。有効なキーとエンドポイントの設定元を表示します。キーは非表示またはマスクされ、全体表示のコマンドはありません。`alfa auth login/list/logout` も維持します。

### 自分のマシンのモデルを使う

Chat Completions API を持つサーバーなら使えます：llama.cpp、vLLM、SGLang、Ollama、LM Studio。`/settings` で Chat Completions プロトコルを選び、アドレスを入力します。キーは不要です。

- alfa はサーバーに実際のコンテキスト長を問い合わせ、その値で動きます。設定にそれより小さい値があれば、小さいほうを使います。最低 16K が必要で、足りないモデルは初期設定と `/model` で選べません。余裕を持つなら 32K 以上です。長さを決めるのはサーバーの起動時の指定で、alfa の設定を大きくしても増えません。
- サーバーがコンテキスト長を知らせない場合は 32K とみなし、その旨を表示します。実際の値は `/settings` → モデル上限 で設定します。自分のゲートウェイ経由で既知のホスト型モデル（Claude、GPT、Gemini など）を使う場合は、本来の長さと完全なプロンプトのまま動きます。
- キーが不要、またはプライベートアドレスのエンドポイントはローカルとして扱います。プロバイダーの `"local": true` / `false` で指定もできます。ローカルモデルと 64K 以下のコンテキストでは、短いプロンプトと短いツール一覧を使います。モデル設定の `"profile": "full"` / `"compact"` で手動選択できます。
- モデルごとに `sampling`、`thinkingBudget`、`extraBody` も設定でき、`limit` は片方だけでもかまいません。サーバーが対応していれば `/effort none` で思考をオフにします。

## 会話と操作

単一カラムの時系列表示です。回答、エラー、承認、edit/write の diff は端末のスクロール履歴に残り、入力部分には現在の動作だけを表示します。`/detail` で直近の完全なツール記録、`/detail read` または `/detail <callID>` で指定の記録を確認できます。`/jobs` と `/agents` はバックグラウンド処理を表示します。端末本来の選択・コピーを使えます。

実行中は入力欄の上の行に、何をしているか（思考・出力・どのツールか）、ターンの経過時間、思考の末尾を表示します。固定行には計画の進み具合、作業中のサブエージェント（終了したものも記憶を保ち、メインエージェントがメッセージを送れば続きから再開します）、バックグラウンド処理を表示します。フッターにはコンテキストの使用量、実測キャッシュヒット率、出力速度を表示します。

- Enter で送信。実行中は追加入力または待機。Ctrl-J / Alt-Enter で改行。
- Esc で中断。Ctrl-C で消去または中断、空入力で二度押すと終了。Ctrl-D で終了。
- Shift-Tab で権限モード変更。`/help` でコマンド確認。
- `@shot.png`、ファイルのドラッグ、または Ctrl-V(クリップボードのスクリーンショット)で画像を添付できます。Cmd-V はテキストしか貼り付けないため、コピーした画像には Ctrl-V を使います。貼り付けた `data:image/…` URL(Google 画像の「画像アドレスをコピー」で得られるもの)も画像として添付されます。
- `/rewind` でファイル、会話、またはその両方を、あるメッセージの前に戻せます。git は不要です。Shell コマンドによる変更は対象外です。
- `/setting` から権限、外部パス、プロジェクトの信頼、言語、チェック、子エージェント並列数、思考、推論の深さ、圧縮も設定できます。
- `/context`、`/compact`、`/check`、`/trust`、`/language`、`/think`、`/effort`、`/agentflow`、`/resume`、`/clear`、`/skills`、`/mcp`、`/init`、`/history-clean`、`/reset` を維持します。

旧全画面 UI の `view` / `panels` は無視し、次回の設定保存時に除去します。`-p` とパイプ入力は対話端末を取得しません。

## 権限

alfa は既定で自分で作業を進めます（`auto`）。ワークスペース内の読み取りと編集はそのまま実行し、それ以外は分類器が判断します。どれだけ明確に頼まれたかと、起こり得る損失を比べます。頼まれていない高リスクな操作は alfa に戻され、別の方法を取るか、あなたに確認します。ワークスペースの外に触れる前にはあなたに確認し、許可したフォルダーは `/access` で管理できます。分類器なしで動かしたい場合（使い捨てのコンテナなど）は、`/settings` → auto 分類器 でオフにできます。オフにする前に警告が出ます。

Shift-Tab でモードを切り替え、`--permission` でその実行だけのモードを指定します。

| モード | そのまま実行 | 確認するもの |
|---|---|---|
| `confirm` | なし | 読み取りも含めすべて |
| `default` | 読み取り、検索、見るだけのコマンド | 編集、その他のコマンド、ネットワーク |
| `acceptEdits` | 上に加えてワークスペース内の編集 | その他のコマンド、ネットワーク |
| `plan` | 何も変更しない操作 | できあがった計画を実行するか |
| `auto` | 上記の判断を通ったもの | 明確に頼まれていない操作 |
| `bypass` | すべて（審査なし） | なし |

「見るだけのコマンド」とは、見るだけだとひと目で分かるものです。`ls`、`cat`、`grep`、`head`、`find -name`、`git log` などのプログラムを普段のオプションで使い、`|`、`&&`、`||`、`;` でつないだものが当てはまります。ループ、変数、`$(…)`、`xargs`、`awk`、または alfa が知らないオプションがあれば、その他のコマンドとして扱います。ワークスペース内の `mkdir`、`touch`、`cp`、`mv` は編集に数えます。

他のプログラムが実行または信頼するファイル（`.git`、CI ワークフロー、シェルの起動ファイル）の編集は、`acceptEdits` でも確認します。`bypass` は Shift-Tab では選べません。`--permission bypass`、`/permission bypass`、ホストプログラムからのみ有効にでき、そのセッションだけで有効です。常に有効にするには設定から選びます。先に警告が出ます。

`--permission dontAsk` は `default` と同じですが、確認が必要なものはすべて拒否します。`config.json` に書いた自分のルールはどのモードでも有効です。

```json
{ "permission": "default", "permissionModes": 2,
  "permissions": {
    "allow": ["Bash(npm test)"],
    "ask":   ["Bash(git push *)"],
    "deny":  ["Read(~/.ssh/**)", "Edit(//etc/**)"]
} }
```

`permission` は起動時のモードです。`"permissionModes": 2` も一緒に書いてください。ない場合、alfa は `"default"` を 0.20 より前の意味、つまり `acceptEdits` として扱い、その旨を表示します。

これは判断であって隔離ではありません。alfa が実行するコマンドはあなたのアカウントの権限で動きます。Shell コマンド用の OS サンドボックスは実験的機能で、`/settings` から有効にできます。有効にすると、コマンドが書き込めるのはワークスペース、一時フォルダ、許可したフォルダだけです。秘密情報のファイルは見えず、git の設定と hooks、`.alfa` は読み取り専用になります。

## スクリプトと他のプログラム

`alfa -p "…"` は回答だけを stdout に出力します。ツールの記録は stderr に出力し、終了コードでターンが完了したかを示します。`--output-format json` は結果を 1 行で出力します。`--input-format stream-json --output-format stream-json` を使うと、他のプログラムから Claude Code の形式でセッション全体を操作できます。`alfa host <op>` はモデルサーバーと保存済みセッションを扱います。詳しくは [他のプログラムから alfa を使う](docs/host.md) を参照してください。

## 拡張・評価・開発

Skill は `SKILL.md` を含むフォルダで、`/<skill 名>` で実行します。MCP サーバーにはプログラムとアドレスのどちらも指定できます。

```json
{ "mcp": { "servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
} } }
```

`tools: { "include": […], "exclude": […] }` で提供するツールを選び、`timeout` は秒単位です。`/mcp` で状態を確認し、`/mcp reconnect <名前>` で再起動します。リポジトリの `.alfa/mcp.json` にあるサーバーは `/mcp trust <名前>` を待ち、定義が変わると再び確認が必要です。最初のリクエストの前に、サーバーの接続を最大 5 秒待ちます。

外部 API v1 はツール、呼び出し前後イベント、`/x:name` コマンド、プレーンテキスト通知を提供します。グローバル設定で審査済み拡張の絶対パスと入口 SHA-256 を指定してください。拡張には**ホスト権限**があります。[API](docs/extensions.md) と [サンプル](examples/extension.ts) を参照してください。

CSV 解析、複数パッケージ API 移行、再試行キャンセルの三つの再現可能な課題を用意しました。[評価手順](eval/README.md) は独立した受け入れテスト、時間、token、料金、承認数、中断・再開を扱います。`eval/probes` は同じモデルで alfa の二つのバージョンを比較します。課題の検証結果はモデルの成功率ではなく、他の agent より優れるという主張はありません。

ソース開発は Bun ≥ 1.5 が必要です。[ripgrep](https://github.com/BurntSushi/ripgrep) があれば検索に使い、なければ内蔵の検索を使います。

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

モデル呼び出しは設定したサービスへ直接送信します。web/MCP は追加の通信を行う場合があります。セッションはローカル SQLite に保存し、ツール出力やデバッグログにはプロジェクト内容が含まれる場合があります。alfa アカウントやテレメトリーサービスはありません。

設計：[DESIGN.md](DESIGN.md)。コントリビュート：[CONTRIBUTING.md](CONTRIBUTING.md)、セキュリティ報告：[SECURITY.md](SECURITY.md)、変更履歴：[CHANGELOG.md](CHANGELOG.md)。ライセンス：[Apache-2.0](LICENSE)、第三者表記：[NOTICE](NOTICE)。

設定は「プロバイダー → 接続先 → 認証情報 → モデル → 確認とテスト」の5ステップです。矢印キーと Enter、または入力で候補を絞り込めます。詳細設定は必要なときだけ表示し、テスト失敗後も編集を続けられます。会話で `/` を入力するとコマンド候補が表示されます。並列リクエストは承認済みの範囲を再確認し、承認キーが会話へ流れ込むことを防ぎます。
