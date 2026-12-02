# AI Battery

**Codex · Claude · Gemini の状態と残り使用量を、ターミナルとデスクトップでひと目で確認。**

モデル・推論レベル・作業ディレクトリ・ブランチ・context 残量を同じ順序で表示し、バッテリー行で 5h 残量とリセット時刻、7d 残量をまとめて確認できます。

![npm](https://img.shields.io/npm/v/ai-battery)
![Node](https://img.shields.io/badge/node-%3E%3D18-339933)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20WSL%20%7C%20Linux%20%7C%20macOS-blue)
![License](https://img.shields.io/badge/license-MIT-green)

[インストール・開始](#install) · [ターミナル表示](#terminal) · [OS 別 UI](#os-ui) · [HUD](#hud) · [表示設定](#config) · [設定の復元](#reset)

[한국어](../../../README.md) · [English](../en/) · [日本語](../ja/) · [Español](../es/)

<a id="install"></a>
## インストール・開始

Node.js 18 以上が必要です。macOS・Linux・WSL で Codex ターミナル連携を使うには Python 3 も必要です。

```bash
npm install -g ai-battery
ai-battery setup
```

その後、新しいターミナルで普段どおりコマンドを実行してください。現在のターミナルにすぐ反映するには、`setup` が案内する `source` コマンドを実行します。

```bash
codex
claude
agy
```

`ai-battery setup` は 3 つのツールをすべて設定します。Codex の 1 行目とバッテリー行、Claude・Gemini の statusline hook をまとめて接続します。特定のツールだけ設定するには下のコマンドを使います。デスクトップにも表示するには `ai-battery hud` を実行してください。

| 表示名 | 実行コマンド | 個別設定 |
| --- | --- | --- |
| Codex | `codex` | `ai-battery setup codex` |
| Claude | `claude` | `ai-battery setup claude` |
| Gemini | `agy` | `ai-battery setup gemini` |

`gemini` が標準の対象名ですが、`antigravity`・`agy` も互換エイリアスとして使えます。

<a id="terminal"></a>
## ターミナル表示

各ツールの 1 行目は **モデル・推論レベル → 現在のディレクトリ → ブランチ → コミット差分 → context 残量** の順で表示されます。その下の使用量行で 3 つのツールをまとめて確認できます。

<img src="../../terminal-preview.svg" alt="Codex、Claude、Gemini の共通モデル・推論・ディレクトリ・ブランチ・変更量・context 行とバッテリー使用量行の例" width="1100">

| 表示 | 意味 |
| --- | --- |
| `high` | 推論レベル |
| `main · +12 -3` | 現在のブランチとデフォルトブランチ比のコミット済み差分 |
| `83% context left` | 現在の会話の context 残量 |
| バッテリー · `71%` | 5h 使用量上限の残量 |
| `5h 18:34` | 5h 上限のリセット時刻 |
| `7d 82%` | 週間使用量上限の残量 |

各ツールが提供する項目のみ表示されます。バッテリーは残量に応じて緑・オレンジ・赤に変わり、実行中のツールは明るく、その他はグレーで表示されます。Gemini に 5h バケットがない場合は週間残量を表示します。

ウィンドウ幅を狭めると **10 マス・全情報 → 5 マス・全情報 → 5 マス・5h リセット時刻 → 10 マス・残量のみ → 5 マス・残量のみ → 4 マス・残量のみ** の順に縮小します。1 マスはそれぞれ 10%・20%・25% で、パーセント数値は常に表示されます。

Codex は内蔵 statusline、Claude・Gemini は hook で 1 行目を描画します。`setup` だけで共通の 1 行目が設定され、元の設定は `reset` で復元できるようバックアップされます。Windows 版の Claude もデフォルトでターミナル内に 2 行表示されます。

Gemini（`agy`）は標準のインラインモードと `/config` のフルスクリーンモードの両方で、自身の statusline に 1 行目と使用量行を表示します。`setup gemini` はレンダリングモードを変更せず、ターミナル連動 HUD も追加しません。[agy レンダリングモード](https://antigravity.google/docs/settings?tab=cli)

### ステータスバー位置 · 分割画面の統合バー

ターミナルのステータスバーは **`bottom` · `top`**（横 1 行）と **`left` · `right`**（縦バッテリーレール）の 4 方向に加え、非表示にする **`off`** をサポートしています。

<img src="../../terminal-vertical-preview.svg" alt="縦 TUI ステータスバー（left/right）と Windows Terminal 分割画面のウィンドウ全体統合バーの例" width="1100">

Windows Terminal では、Windows・WSL で `ai-battery setup` を実行した後、**分割画面で AI（`codex`・`claude`・`agy`）が 1 つでも実行中であればウィンドウ全体の端に統合バーが自動表示**されます。もう一方の分割ペインが通常のシェルでも、Windows と WSL を混在させてもウィンドウ全体で綺麗に統合され、実行中の AI をすべて終了するか分割を閉じて単一画面に戻ると、統合バーは自動で閉じて入力フォーカスと個別表示を復元します。

```bash
ai-battery config --position right  # ステータスバー位置: off / bottom / top / left / right
ai-battery split                    # 分割画面統合バーの状態確認
ai-battery split top                # 統合バーの位置だけ個別に指定
ai-battery split manual             # 自動表示をオフ（手動切り替え）
ai-battery split off                # 統合バーをオフ（各ペイン個別表示）
```

位置変更は新しい AI セッションから反映されます（実行中の統合バーは自動で新しい位置に再表示されます）。Linux・macOS・WSL の tmux 共通行は上下位置に対応しています。

<a id="os-ui"></a>
## OS 別 UI

| 環境 | ターミナル内 | デスクトップ HUD |
| --- | --- | --- |
| Windows | 4 方向ステータスバー（横・縦レール） · Windows Terminal 分割統合バー | 透過 **icon HUD**（標準） · 縦 **rail** · 詳細 **stack** · タスクバー **tray** |
| WSL | 4 方向ステータスバー（横・縦レール） · Windows Terminal 統合バー · tmux 共通行 | Windows デスクトップに同じ icon / rail / stack HUD |
| Linux | 4 方向ステータスバー · tmux 共通行 | GNOME 上部パネルと詳細メニュー（他のデスクトップは StatusNotifier） · フローティング **rail** |
| macOS | 4 方向ステータスバー · tmux 共通行 | 上部メニューバーにロゴ・短いバッテリー・パーセント、クリックで詳細メニュー · フローティング **rail** |

<a id="hud"></a>
## HUD

```bash
ai-battery hud
```

<img src="../../hud-preview.svg" alt="macOS・Linux のロゴとバッテリーパネルおよび詳細メニュー、Windows・WSL の icon・stack・rail モードの例" width="1100">

macOS・Linux は Codex・Claude・Gemini のロゴと残量をパネルに表示し、クリックで詳細メニューを開きます。フローティング縦 **rail** モード（`ai-battery hud rail`）にも対応します。Windows・WSL は標準の **icon HUD**（ロゴ・バッテリー・残量）に加え、縦 **rail**・詳細 **stack**・タスクバー **tray** モードをサポートし、ドラッグ位置とサイズ倍率を記憶します。

画像は表示例です。フォントや配置はターミナル・デスクトップ環境によって異なる場合があります。

| 操作 | コマンド |
| --- | --- |
| HUD の起動・状態確認・停止 | `ai-battery hud` · `ai-battery hud status` · `ai-battery hud stop` |
| HUD レイアウト切り替え | `ai-battery hud icon` · `ai-battery hud rail` · `ai-battery hud stack` |
| Windows tray モード | `ai-battery hud -Mode tray` |
| ログイン時の自動起動 | `ai-battery hud autostart on` · `ai-battery hud autostart off` |
| 明るい・暗い背景向け文字色と倍率 | `ai-battery hud light` · `ai-battery hud dark` · `--scale 1.25` |

Linux でパネル用の依存パッケージがない場合は `sudo apt install gjs gir1.2-dbusmenu-glib-0.4` でインストールしてください。GNOME 拡張を初めてインストールした後は、ログアウト・再ログインが必要になることがあります。

<a id="config"></a>
## 表示設定

TUI・tmux・HUD に **同じツール順序と表示/非表示設定** を適用します。標準の順序は Codex → Claude → Gemini です。

```bash
ai-battery config
```

ターミナル内に設定画面が開きます。**↑↓ 選択 · ←→ 順序移動 · Space 表示/非表示 · Tab ステータスバー位置へ切替 · Enter 保存 · Esc キャンセル**で操作します。チェックしたツールのみ表示され、プレビューに即時反映されます。Enter で保存すると TUI と HUD の両方に適用されます。

Linux・macOS・WSL の分割ペインで共通行を使う場合は tmux を設定してください。各ペインにはモデル・推論レベルなどの 1 行目が残ります。Windows Terminal のネイティブ分割では、AI が 1 つ以上実行中であればウィンドウ全体の統合バーが自動表示されます。

tmux は既存のステータス行を維持したまま、**そのセッション内で AI が実行中の間だけ 2 行目にバッテリーを表示**します。AI がすべて終了すると追加行を自動で折りたたみます。他の tmux セッションや別ターミナルで実行中の AI は表示条件に含まれません。

```bash
ai-battery setup tmux
ai-battery setup claude gemini
tmux
```

ターミナルのバッテリーステータスバーを非表示にして、デスクトップ HUD だけを使うこともできます。`ai-battery config` のステータスバー位置で `Off` を選択するか、下のコマンドを実行してください。

```bash
ai-battery config --position off
ai-battery hud
```

| 操作 | コマンド |
| --- | --- |
| ターミナルで使用量を継続確認 | `ai-battery --watch 2` |
| 特定ツールのみ確認 | `ai-battery --watch --provider gemini` |
| JSON 出力 | `ai-battery --json` |
| インストール・連携の診断 | `ai-battery doctor` |
| ヘルプ・詳細オプション | `ai-battery -h` · `ai-battery setup --help` · `ai-battery hud --help` |

CLI メッセージは韓国語と英語に対応し、システムの表示言語に従います。明示的に切り替えるには `LANGUAGE=ko ai-battery -h` または `LANGUAGE=en ai-battery -h` を使用してください。

## アップデート

```bash
npm install -g ai-battery@latest
ai-battery setup
```

新しいセッションから反映されます。実行中の HUD も再起動してください。ログイン時自動起動を使っている場合は `ai-battery hud autostart on` で登録パスを更新します。

<a id="reset"></a>
## 設定の復元

```bash
ai-battery reset
```

AI Battery が追加した連携設定を復元し、専用キャッシュを整理します。一部だけ解除するには `reset claude`、`reset gemini`、`reset codex`、`reset hud`、`reset tmux`、`reset split` のように対象を指定します。ユーザーが手動変更した設定や無関係なファイルは保持されます。

パッケージ自体を削除する場合は、復元完了後に実行してください。

```bash
npm uninstall -g ai-battery
```

すべての TUI・HUD は更新時に同じ最新の受信データを使用し、Windows と WSL でも使用量データを共有します。HUD のデフォルト更新間隔は 2 秒です。Codex はログの使用量イベント時刻、Claude・Gemini は受信した hook 情報を基準にします。初回受信前やリセット後に新しいデータがない場合は `--%` と表示されます。ツールが新しい情報を送信するまでは公式の使用量画面より更新が遅れることがあります。

[詳細設定・プラットフォーム別リファレンス](../../REFERENCE.md) · [リリース・検証](../../RELEASING.md) · [問題報告](https://github.com/hojin-v/ai-battery/issues)
