# エディタ（仮）

紙copi 代替を目指した、Electron 製のシンプルなテキストエディタ／メモ管理アプリです。
お気に入りフォルダ（箱）→ ファイル一覧 → エディタの 3 ペイン構成で、フォルダ内のテキストファイルを素早く編集できます。

## 主な機能

- 3 ペイン UI（お気に入り／ファイル一覧／エディタ）
- フォルダ内テキストファイルの一覧・並べ替え（更新順・名前順・自由配列）
- CodeMirror 6 ベースのエディタ（行のブロック装飾・ハイライトルールを設定可能）
- ファイル内検索（Ctrl+F、正規表現の ON/OFF 切り替え）／クイック検索（Ctrl+W）
- フォルダ内全文検索（別ウィンドウ）
- ファイルの分類（色分け）・複数選択での一括分類
- エクスプローラ等へのドラッグ＆ドロップ
- お気に入りフォルダはユーザー＋PC ごとに保存（複数 PC・複数ユーザーで共有しても混ざらない）

## 必要環境

- Node.js（18 以上を推奨）
- Windows（主対象。シェルアイコン取得などで PowerShell を利用します）

## セットアップ

```bash
npm install
npm run build   # editor.bundle.js を生成（CodeMirror を webpack でバンドル）
npm start       # アプリを起動
```

## 配布用ビルド

```bash
npm run dist    # webpack ビルド後、electron-builder で dist/win-unpacked を生成
```

## 構成

| ファイル | 役割 |
|---|---|
| `main.js` | メインプロセス（ウィンドウ・IPC・ファイル操作） |
| `preload.js` / `search-preload.js` | レンダラへ API を公開 |
| `renderer.js` | 画面ロジック（ペイン・一覧・設定など） |
| `editor.js` → `editor.bundle.js` | CodeMirror エディタ（webpack でバンドル） |
| `index.html` / `search.html` | 画面 |
| `default-config.json` | エディタの既定ルール・外観 |
| `assets/` | アプリ／ドラッグ用アイコン |

※ お気に入りや各種設定（`boxes*.json`, `app-settings.json` など）は実行時に生成される個人データのため、リポジトリには含めていません。
