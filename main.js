const { app, BrowserWindow, ipcMain, dialog, Menu, shell, nativeImage, screen } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { execFile } = require('child_process')

// ===== Windows のフォルダアイコン（エクスプローラと同じ「素の黄色いフォルダ」を取得） =====
// app.getFileIcon は実フォルダの ACL を反映するため、管理された PC では鍵バッジ等が付いて
// 見た目がおかしくなる。SHGetFileInfo を USEFILEATTRIBUTES 付きで呼ぶと、実フォルダを見ずに
// 汎用フォルダアイコン（バッジなし）を描くので、どの PC でもエクスプローラと同じになる。
let genericFolderIconCache  // undefined=未取得, null=失敗, 文字列=dataURL
function getGenericFolderIcon() {
  return new Promise(resolve => {
    if (genericFolderIconCache !== undefined) return resolve(genericFolderIconCache)
    if (process.platform !== 'win32') { genericFolderIconCache = null; return resolve(null) }
    const script = [
      'Add-Type -AssemblyName System.Drawing',
      '$code = @"',
      'using System;',
      'using System.Runtime.InteropServices;',
      'public class Sh {',
      '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Auto)]',
      '  public struct SHFILEINFO { public IntPtr hIcon; public int iIcon; public uint dwAttributes; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szDisplayName; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=80)] public string szTypeName; }',
      '  [DllImport("shell32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SHGetFileInfo(string p, uint a, ref SHFILEINFO i, uint c, uint f);',
      '  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);',
      '}',
      '"@',
      'Add-Type -TypeDefinition $code',
      '$fi = New-Object Sh+SHFILEINFO',
      '$flags = 0x100 -bor 0x0 -bor 0x10', // ICON | LARGEICON | USEFILEATTRIBUTES
      '[Sh]::SHGetFileInfo("folder", 0x10, [ref]$fi, [System.Runtime.InteropServices.Marshal]::SizeOf($fi), $flags) | Out-Null',
      'if ($fi.hIcon -ne [IntPtr]::Zero) {',
      '  $icon = [System.Drawing.Icon]::FromHandle($fi.hIcon)',
      '  $bmp = $icon.ToBitmap()',
      '  $ms = New-Object System.IO.MemoryStream',
      '  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
      '  [Sh]::DestroyIcon($fi.hIcon) | Out-Null',
      '  [Convert]::ToBase64String($ms.ToArray())',
      '}',
    ].join('\r\n')
    const tmp = path.join(os.tmpdir(), 'kami_foldericon.ps1')
    try { fs.writeFileSync(tmp, script, 'utf-8') } catch (e) { return fallbackFolderIcon(resolve) }
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp], { maxBuffer: 5 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      let out = null
      if (!err && stdout) { const b = stdout.trim(); if (b) out = 'data:image/png;base64,' + b }
      if (out) { genericFolderIconCache = out; return resolve(out) }
      // PowerShell が失敗したら getFileIcon でフォールバック（バッジは付くが何も出ないよりは良い）
      fallbackFolderIcon(resolve)
    })
  })
}
async function fallbackFolderIcon(resolve) {
  try {
    const icon = await app.getFileIcon(app.getPath('home'), { size: 'normal' })
    genericFolderIconCache = icon.isEmpty() ? null : icon.toDataURL()
  } catch (e) { genericFolderIconCache = null }
  resolve(genericFolderIconCache)
}

// ===== フォルダ個別のアイコン（カスタムアイコンを含む実アイコンをバッジ無しで取得） =====
// app.getFileIcon は管理された PC で鍵などのオーバーレイ（バッジ）が付いてしまう。
// SHGetFileInfo を実パスに対しオーバーレイフラグ無し(SHGFI_ICON のみ)で呼ぶと、
// desktop.ini で指定したカスタムアイコンも含めた「アイコン本体」をバッジ無しで取得できる。
// 複数フォルダを1回の PowerShell 呼び出しでまとめて処理する。
function getFolderIcons(paths) {
  return new Promise(resolve => {
    if (process.platform !== 'win32' || !Array.isArray(paths) || paths.length === 0) return resolve({})
    const listFile   = path.join(os.tmpdir(), 'kami_folderpaths.txt')
    const scriptFile = path.join(os.tmpdir(), 'kami_foldericons.ps1')
    const script = [
      'Add-Type -AssemblyName System.Drawing',
      '$code = @"',
      'using System;',
      'using System.Runtime.InteropServices;',
      'public class ShB {',
      '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Auto)]',
      '  public struct FI { public IntPtr hIcon; public int iIcon; public uint dw; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string n; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=80)] public string t; }',
      '  [DllImport("shell32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SHGetFileInfo(string p, uint a, ref FI i, uint c, uint f);',
      '  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);',
      '}',
      '"@',
      'Add-Type -TypeDefinition $code',
      '[Console]::OutputEncoding = [System.Text.Encoding]::ASCII',
      '$lines = Get-Content -LiteralPath $env:KAMI_PATHS_FILE -Encoding UTF8',
      '$i = 0',
      'foreach ($p in $lines) {',
      '  $fi = New-Object ShB+FI',
      '  if ($p -and (Test-Path -LiteralPath $p)) {',
      '    [ShB]::SHGetFileInfo($p, 0, [ref]$fi, [System.Runtime.InteropServices.Marshal]::SizeOf($fi), 0x100) | Out-Null',  // SHGFI_ICON のみ＝オーバーレイ無し
      '  }',
      '  if ($fi.hIcon -ne [IntPtr]::Zero) {',
      '    $icon = [System.Drawing.Icon]::FromHandle($fi.hIcon)',
      '    $bmp = $icon.ToBitmap()',
      '    $ms = New-Object System.IO.MemoryStream',
      '    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
      '    [ShB]::DestroyIcon($fi.hIcon) | Out-Null',
      '    Write-Output ("$i|" + [Convert]::ToBase64String($ms.ToArray()))',
      '  } else { Write-Output "$i|" }',
      '  $i++',
      '}',
    ].join('\r\n')
    try {
      fs.writeFileSync(listFile, paths.join('\r\n'), 'utf-8')
      fs.writeFileSync(scriptFile, script, 'utf-8')
    } catch (e) { return resolve({}) }
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
      { maxBuffer: 40 * 1024 * 1024, env: { ...process.env, KAMI_PATHS_FILE: listFile }, windowsHide: true },
      (err, stdout) => {
        const map = {}
        if (!err && stdout) {
          stdout.split(/\r?\n/).forEach(line => {
            const sep = line.indexOf('|')
            if (sep === -1) return
            const idx = parseInt(line.slice(0, sep), 10)
            const b64 = line.slice(sep + 1).trim()
            if (!isNaN(idx) && paths[idx] && b64) map[paths[idx]] = 'data:image/png;base64,' + b64
          })
        }
        resolve(map)
      })
  })
}

// ドラッグ中に表示する、ファイルに依存しないシンプルな汎用アイコン（白い紙＋折り角）。
// 実ファイルのシェルアイコンを使わないことで、どのファイルでも同じ見た目になり、
// Windows のドラッグ画像にファイルのパスが出ないようにする。
// メモリ上の生ビットマップだと Windows が無効と見なして既定のドラッグ画像（パス付き）に
// 戻ってしまうことがあるため、PNG ファイルを読み込んで渡す（こちらは確実に採用される）。
let dragIconCache = null
function getDragIcon() {
  if (dragIconCache) return dragIconCache
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'drag-icon.png'))
    if (!img.isEmpty()) { dragIconCache = img; return dragIconCache }
  } catch (e) {}
  // 念のためのフォールバック（透明1px）
  dragIconCache = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC')
  return dragIconCache
}

// 設定ファイルの保存先：
//  - パッケージ版(exe)では exe と同じフォルダの data\ に保存（フォルダごと持ち運べる）
//  - 開発時(electron .)はプロジェクト直下に保存（従来どおり）
const DATA_DIR = app.isPackaged ? path.join(path.dirname(app.getPath('exe')), 'data') : __dirname
try { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }) } catch (e) {}

const BOXES_FILE          = path.join(DATA_DIR, 'boxes.json')
const DEFAULT_CONFIG_FILE = path.join(DATA_DIR, 'default-config.json')
const APP_SETTINGS_FILE   = path.join(DATA_DIR, 'app-settings.json')

// 対応テキスト拡張子
const TEXT_EXTENSIONS = [
  '.txt', '.md', '.markdown', '.json', '.js', '.ts', '.jsx', '.tsx',
  '.html', '.htm', '.css', '.scss', '.less', '.py', '.rb', '.php',
  '.java', '.c', '.cpp', '.h', '.cs', '.go', '.rs', '.swift', '.pyw',
  '.sh', '.bat', '.ps1', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.xml', '.svg', '.sql', '.r', '.lua', '.vim', '.gitignore', '.env',
  '.log', '.csv', '.tsv', '.au3', '.ahk'
]

// 一覧・ツリーに出さないファイル/フォルダ（これ以外の .xxx や設定ファイルは表示する）
// .folder-config.json=本アプリの並び順・分類設定 / .Surviveplus=フォルダ / Arrange.ini=紙copi の順番設定
const HIDDEN_ENTRIES = new Set(['.folder-config.json', '.surviveplus', 'arrange.ini'])
function isHiddenEntry(name) { return HIDDEN_ENTRIES.has(name.toLowerCase()) }

function isTextFile(filename) {
  if (isHiddenEntry(filename)) return false
  const ext = path.extname(filename).toLowerCase()
  return TEXT_EXTENSIONS.includes(ext) || ext === ''
}

// ===== 箱（お気に入りフォルダ） =====
// 設定ファイルは Google Drive で複数PC共有のため、お気に入りフォルダは「ユーザー＋PCごと」に分けて保存する。
// （自宅用・事務所用でドライブ構成やフォルダが違うため共通にできない。さらに配布時に1台のPCを
//   複数人で使う場合もユーザーごとに分かれるよう、ユーザー名とPC名の両方をキーにする。）
// 例: boxes.yoshihiro@YOSHIHIRO.json に保存し、自動で切り替わる。
function hostKey() {
  let user = 'user'
  try { user = os.userInfo().username || 'user' } catch (e) {}
  const host = os.hostname() || 'pc'
  const clean = s => String(s).replace(/[^A-Za-z0-9_\-]/g, '_')
  return clean(user) + '@' + clean(host)
}
function boxesFileForHost() {
  return path.join(DATA_DIR, `boxes.${hostKey()}.json`)
}
function loadBoxes() {
  try {
    const hostFile = boxesFileForHost()
    if (fs.existsSync(hostFile)) return JSON.parse(fs.readFileSync(hostFile, 'utf-8'))
    // このPC用ファイルがまだ無ければ、旧 boxes.json（共有）を初期値として引き継ぐ。
    // 以後はPCごとに独立して編集できる。
    if (fs.existsSync(BOXES_FILE)) {
      const legacy = JSON.parse(fs.readFileSync(BOXES_FILE, 'utf-8'))
      try { fs.writeFileSync(hostFile, JSON.stringify(legacy, null, 2), 'utf-8') } catch (e) {}
      return legacy
    }
  } catch (e) {}
  return []
}
function saveBoxes(boxes) {
  fs.writeFileSync(boxesFileForHost(), JSON.stringify(boxes, null, 2), 'utf-8')
}

// ===== ウィンドウ位置 =====
// boxesと同様、Google Driveで複数PC共有のため「ユーザー＋PCごと」に分けて保存する。
// （自宅・事務所でモニター構成が違うため、ウィンドウ位置を共通にすると毎回ズレる）
function windowStateFileForHost() {
  return path.join(DATA_DIR, `window-state.${hostKey()}.json`)
}
function loadWindowState() {
  try {
    const hostFile = windowStateFileForHost()
    if (fs.existsSync(hostFile)) return JSON.parse(fs.readFileSync(hostFile, 'utf-8'))
    // このPC用ファイルがまだ無ければ、旧 app-settings.json の windowBounds（共有時代の値）を
    // 初期値として引き継ぐ。以後はPCごとに独立して保存される。
    const s = loadAppSettings()
    if (s.windowBounds) return { windowBounds: s.windowBounds }
  } catch (e) {}
  return {}
}
function saveWindowState(state) {
  try { fs.writeFileSync(windowStateFileForHost(), JSON.stringify(state, null, 2), 'utf-8') } catch (e) {}
}

// ===== ノート =====
function listNotes(folderPath, sort, customOrder, dir) {
  try {
    // ディレクトリは除外する（拡張子なしのフォルダ名が isTextFile を通ってしまうため）
    const entries = fs.readdirSync(folderPath, { withFileTypes: true })
      .filter(e => !e.isDirectory() && isTextFile(e.name))
    const notes = entries.map(e => {
      const f = e.name
      const fp = path.join(folderPath, f)
      const stat = fs.statSync(fp)
      return { name: f, displayName: f, path: fp, mtime: stat.mtimeMs }
    })
    if (sort === 'custom') {
      if (customOrder && customOrder.length > 0) {
        const orderMap = {}
        customOrder.forEach((name, i) => { orderMap[name] = i })
        notes.sort((a, b) => {
          const ai = orderMap[a.name] !== undefined ? orderMap[a.name] : 9999
          const bi = orderMap[b.name] !== undefined ? orderMap[b.name] : 9999
          return ai - bi
        })
      } else {
        // 自由配列の初期状態は更新順（新しい順）
        notes.sort((a, b) => b.mtime - a.mtime)
      }
    } else if (sort === 'name') {
      notes.sort((a, b) => a.name.localeCompare(b.name, 'ja'))
      if (dir === 'desc') notes.reverse()
    } else {
      notes.sort((a, b) => b.mtime - a.mtime) // 既定は新しい順（desc）
      if (dir === 'asc') notes.reverse()
    }
    return notes
  } catch (e) { return [] }
}

// 新規ファイル名生成
function generateNewFileName() {
  const now = new Date()
  const yy = String(now.getFullYear()).slice(2)
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  const hh = String(now.getHours()).padStart(2, '0')
  const mi = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  return `(無題_${yy}年_${mm}月${dd}日_${hh}${mi}${ss}).txt`
}

// ===== 全文検索 =====
function searchNotes(folderPath, query, includeSubfolders) {
  try {
    const results = []
    const q = query.toLowerCase()
    
    function walk(dir) {
      const list = fs.readdirSync(dir, { withFileTypes: true })
      list.forEach(entry => {
        const fp = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (includeSubfolders && !entry.name.startsWith('.')) {
            walk(fp)
          }
        } else if (isTextFile(entry.name)) {
          try {
            const content = fs.readFileSync(fp, 'utf-8')
            const lowerContent = content.toLowerCase()
            const nameLower = entry.name.toLowerCase()
            if (nameLower.includes(q) || lowerContent.includes(q)) {
              let preview = ''
              const matchIndex = lowerContent.indexOf(q)
              if (matchIndex !== -1) {
                const start = Math.max(0, matchIndex - 20)
                const end = Math.min(content.length, matchIndex + q.length + 20)
                preview = content.substring(start, end).replace(/\r?\n/g, ' ')
              } else {
                preview = content.substring(0, 40).replace(/\r?\n/g, ' ')
              }
              const relPath = path.relative(folderPath, fp)
              results.push({ name: entry.name, relPath: relPath, path: fp, preview: preview })
            }
          } catch (e) {}
        }
      })
    }
    
    walk(folderPath)
    return results
  } catch (e) { return [] }
}

// ===== フォルダツリー =====
function listFolder(folderPath) {
  try {
    return fs.readdirSync(folderPath, { withFileTypes: true })
      .filter(e => !isHiddenEntry(e.name))
      .map(e => ({ name: e.name, path: path.join(folderPath, e.name), isDir: e.isDirectory() }))
      .sort((a, b) => { if (a.isDir !== b.isDir) return a.isDir ? -1 : 1; return a.name.localeCompare(b.name, 'ja') })
  } catch (e) { return [] }
}

// ===== 設定 =====
function getFolderConfigPath(folderPath) { return path.join(folderPath, '.folder-config.json') }

function loadDefaultConfig() {
  try { if (fs.existsSync(DEFAULT_CONFIG_FILE)) return JSON.parse(fs.readFileSync(DEFAULT_CONFIG_FILE, 'utf-8')) } catch (e) {}
  return { blockRules: [], hlRules: [], appearance: {} }
}
function saveDefaultConfig(config) {
  fs.writeFileSync(DEFAULT_CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8')
}
function loadFolderConfig(folderPath) {
  try {
    const p = getFolderConfigPath(folderPath)
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf-8'))
  } catch (e) {}
  return loadDefaultConfig()
}
function saveFolderConfig(folderPath, config) {
  fs.writeFileSync(getFolderConfigPath(folderPath), JSON.stringify(config, null, 2), 'utf-8')
}

// ===== フォルダ別の並び順・分類（同じ階層の .folder-config.json に保存） =====
// 上位フォルダ名が変わってもフォルダ内に保存されるので設定が維持される。
// schema: { sort, sortDir, customOrder, fileCategories: { 子の名前: 分類ID } }
function loadFolderSettings(folderPath) {
  try {
    const p = getFolderConfigPath(folderPath)
    if (fs.existsSync(p)) {
      const o = JSON.parse(fs.readFileSync(p, 'utf-8'))
      return {
        sort: o.sort, sortDir: o.sortDir,
        customOrder: o.customOrder, fileCategories: o.fileCategories || {},
      }
    }
  } catch (e) {}
  return {}
}
function saveFolderSettings(folderPath, patch) {
  let cur = {}
  try {
    const p = getFolderConfigPath(folderPath)
    if (fs.existsSync(p)) cur = JSON.parse(fs.readFileSync(p, 'utf-8'))
  } catch (e) {}
  const next = { ...cur, ...patch }
  try { fs.writeFileSync(getFolderConfigPath(folderPath), JSON.stringify(next, null, 2), 'utf-8') } catch (e) {}
  return true
}

// 分類色の小さな四角アイコン（ネイティブメニュー用）。BGRA の生ビットマップから生成する。
function colorSwatch(hex) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec((hex || '').trim())
  if (!m) return null
  const r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16)
  const size = 14
  const buf = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) { buf[i * 4] = b; buf[i * 4 + 1] = g; buf[i * 4 + 2] = r; buf[i * 4 + 3] = 255 }
  try { return nativeImage.createFromBitmap(buf, { width: size, height: size }) } catch (e) { return null }
}
function loadAppSettings() {
  try { if (fs.existsSync(APP_SETTINGS_FILE)) return JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf-8')) } catch (e) {}
  return { notesFontSize: '13px', notesLineHeight: '1.5' }
}
function saveAppSettings(settings) {
  fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf-8')
}

// ===== フォント =====
// ファイル名から推測する旧方式は、実際のフォント名（CSS で指定する名前）とズレるうえ、
// ユーザー単位でインストールされたフォント（HackGen など）や日本語フォントを拾えなかった。
// GDI の InstalledFontCollection から実フォント名を取得すれば、システム・ユーザー両方の
// フォントが正しい名前で得られ、選んだ名前がそのまま CSS で適用できる。
let systemFontsCache  // undefined=未取得, 配列=取得済み
function getFontsFromFontDir() {
  // PowerShell が使えない場合のフォールバック（ファイル名ベースの簡易版）
  try {
    const fontsDir = 'C:\\Windows\\Fonts'
    if (!fs.existsSync(fontsDir)) return []
    const seen = new Set()
    const fonts = []
    fs.readdirSync(fontsDir).forEach(f => {
      const ext = path.extname(f).toLowerCase()
      if (!['.ttf', '.otf', '.ttc'].includes(ext)) return
      let name = path.basename(f, ext)
        .replace(/[-_](bold|italic|regular|light|medium|black|thin|semibold|condensed|narrow|\d+)/gi, '')
        .replace(/[-_]/g, ' ').trim()
      const key = name.toLowerCase()
      if (!seen.has(key)) { seen.add(key); fonts.push(name) }
    })
    return fonts.sort((a, b) => a.localeCompare(b, 'ja'))
  } catch (e) { return [] }
}
function getSystemFonts() {
  return new Promise(resolve => {
    if (systemFontsCache !== undefined) return resolve(systemFontsCache)
    if (process.platform !== 'win32') { systemFontsCache = []; return resolve([]) }
    const script = [
      'Add-Type -AssemblyName System.Drawing',
      '$c = New-Object System.Drawing.Text.InstalledFontCollection',
      // 実フォント名を1行ずつ UTF-8 で出力（日本語名もそのまま）
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$c.Families | ForEach-Object { $_.Name }',
    ].join('\r\n')
    const tmp = path.join(os.tmpdir(), 'kami_fonts.ps1')
    try { fs.writeFileSync(tmp, script, 'utf-8') } catch (e) { systemFontsCache = getFontsFromFontDir(); return resolve(systemFontsCache) }
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp], { maxBuffer: 5 * 1024 * 1024, encoding: 'utf-8', windowsHide: true }, (err, stdout) => {
      let fonts = []
      if (!err && stdout) {
        fonts = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      }
      if (fonts.length === 0) fonts = getFontsFromFontDir()
      else fonts.sort((a, b) => a.localeCompare(b, 'ja'))
      systemFontsCache = fonts
      resolve(fonts)
    })
  })
}

let win = null
let searchWin = null
let searchReqId = 0
let searchInitQuery = ''
const searchPending = {}

// 検索ウィンドウを、エディタ本体になるべくかぶらない位置に置く。
// 本体の右隣→左隣の順に試し、どちらも画面からはみ出るときだけ本体に重ねて画面内に収める。
function computeSearchBounds(w, h) {
  try {
    const wb = win.getBounds()
    const wa = screen.getDisplayMatching(wb).workArea
    const y = Math.max(wa.y, Math.min(wb.y, wa.y + wa.height - h))
    let x
    if (wb.x + wb.width + w <= wa.x + wa.width) x = wb.x + wb.width   // 右隣に置ける
    else if (wb.x - w >= wa.x) x = wb.x - w                           // 左隣に置ける
    else x = wa.x + wa.width - w                                      // どちらも無理→画面右端（重なってOK）
    return { x: Math.round(x), y: Math.round(y), width: w, height: h }
  } catch (e) { return null }
}

function createSearchWindow() {
  const W = 380, H = 480
  const pos = computeSearchBounds(W, H)
  if (searchWin && !searchWin.isDestroyed()) {
    if (pos) searchWin.setBounds(pos)
    searchWin.show(); searchWin.focus(); return
  }
  searchWin = new BrowserWindow({
    width: W, height: H, minWidth: 300, minHeight: 220,
    ...(pos ? { x: pos.x, y: pos.y } : {}),
    title: '検索',
    parent: win,
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'search-preload.js') }
  })
  searchWin.setMenu(null)
  searchWin.loadFile('search.html')
  searchWin.webContents.on('did-finish-load', () => {
    if (searchInitQuery) searchWin.webContents.send('search:init', searchInitQuery)
  })
  searchWin.on('closed', () => { searchWin = null })
}

function buildAppMenu(settingsCallback) {
  return Menu.buildFromTemplate([
    {
      label: 'エディタ（仮）',
      submenu: [{ label: '終了', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() }]
    },
    {
      label: '設定',
      submenu: [
        { label: 'アプリ設定...',   click: () => settingsCallback('app') },
      ]
    },
    {
      label: '編集',
      submenu: [
        { label: '元に戻す',     accelerator: 'CmdOrCtrl+Z', role: 'undo' },
        { label: 'やり直す',     accelerator: 'CmdOrCtrl+Y', role: 'redo' },
        { type: 'separator' },
        { label: 'カット',       accelerator: 'CmdOrCtrl+X', role: 'cut' },
        { label: 'コピー',       accelerator: 'CmdOrCtrl+C', role: 'copy' },
        { label: 'ペースト',     accelerator: 'CmdOrCtrl+V', role: 'paste' },
        { label: 'すべて選択',   accelerator: 'CmdOrCtrl+A', role: 'selectAll' },
        { type: 'separator' },
        { label: '検索',         accelerator: 'CmdOrCtrl+F', click: () => createSearchWindow() },
      ]
    }
  ])
}

// ===== ウィンドウ位置の保存・復元（複数モニター対応） =====
const DEFAULT_WIN = { width: 1200, height: 800 }

// 保存済みの矩形が、現在つながっているいずれかのモニターの作業領域に
// 「掴める分だけ」載っているかを判定する（外部モニターを外した等で画面外に消えるのを防ぐ）。
function isBoundsVisible(b) {
  if (!b || typeof b.x !== 'number' || typeof b.y !== 'number') return false
  for (const d of screen.getAllDisplays()) {
    const wa = d.workArea
    const ix = Math.max(b.x, wa.x)
    const iy = Math.max(b.y, wa.y)
    const ir = Math.min(b.x + b.width, wa.x + wa.width)
    const ib = Math.min(b.y + b.height, wa.y + wa.height)
    // タイトルバーを掴める程度（横50px・縦30px以上）が画面内にあればOK
    if (ir - ix >= 50 && ib - iy >= 30) return true
  }
  return false
}

// 起動時に使うウィンドウ矩形を決める。記憶ONかつ有効ならその位置、
// それ以外はプライマリモニター中央にフォールバックする。
function resolveStartBounds() {
  const s = loadWindowState()
  const w = (s.windowBounds && s.windowBounds.width)  || DEFAULT_WIN.width
  const h = (s.windowBounds && s.windowBounds.height) || DEFAULT_WIN.height
  if (s.windowBounds && isBoundsVisible(s.windowBounds)) {
    return { x: s.windowBounds.x, y: s.windowBounds.y, width: w, height: h }
  }
  return { width: w, height: h } // x/y 未指定で BrowserWindow が中央に置く
}

let saveBoundsTimer = null
function saveWindowBounds() {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return
  const s = loadWindowState()
  const b = win.getBounds()
  s.windowBounds = { x: b.x, y: b.y, width: b.width, height: b.height }
  saveWindowState(s)
}

function createWindow() {
  const start = resolveStartBounds()
  win = new BrowserWindow({
    ...start, minWidth: 700, minHeight: 400,
    title: 'エディタ（仮）',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'preload.js') }
  })

  // 移動・リサイズが終わった瞬間に1回だけ保存する（クラッシュでも残るように終了待ちにしない）
  win.on('moved',   saveWindowBounds)
  win.on('resized', saveWindowBounds)

  win.loadFile('index.html')
  // win.webContents.openDevTools()  // デバッグ時のみ有効化

  // エディタ等の編集領域での右クリックメニュー（切り取り・コピー・貼り付け・すべて選択）
  // ファイル一覧は DOM 側で preventDefault して独自メニューを出すので、ここは編集領域でのみ反応する。
  win.webContents.on('context-menu', (event, params) => {
    if (!params.isEditable && !params.selectionText) return
    const tpl = [
      { label: '切り取り',     role: 'cut',       enabled: params.editFlags.canCut },
      { label: 'コピー',       role: 'copy',      enabled: params.editFlags.canCopy },
      { label: '貼り付け',     role: 'paste',     enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { label: 'すべて選択',   role: 'selectAll', enabled: params.editFlags.canSelectAll },
    ]
    Menu.buildFromTemplate(tpl).popup({ window: win })
  })

  // エディタ1行目（ファイル名表示行）専用の右クリックメニュー。
  // 「分類」を切り取り・コピーより上に出すため、通常の編集メニューとは別に用意する。
  ipcMain.handle('editor:linemenu', (_, opts) => {
    opts = opts || {}
    return new Promise(resolve => {
      const tpl = []
      if (opts.categories && opts.categories.length) {
        const catItems = opts.categories.map(c => {
          const item = {
            label: (c.id === opts.currentCat ? '● ' : '   ') + c.name,
            click: () => resolve({ action: 'setCategory', categoryId: c.id }),
          }
          const ic = colorSwatch(c.color)
          if (ic) item.icon = ic
          return item
        })
        tpl.push({ label: '分類', submenu: catItems })
        tpl.push({ type: 'separator' })
      }
      tpl.push(
        { label: '切り取り',   role: 'cut' },
        { label: 'コピー',     role: 'copy' },
        { label: '貼り付け',   role: 'paste' },
        { type: 'separator' },
        { label: 'すべて選択', role: 'selectAll' },
      )
      Menu.buildFromTemplate(tpl).popup({ window: win, callback: () => resolve(null) })
    })
  })

  Menu.setApplicationMenu(buildAppMenu(type => win.webContents.send('menu:settings', type)))

  ipcMain.handle('boxes:load', () => loadBoxes())
  ipcMain.handle('boxes:add', async () => {
    const result = await dialog.showOpenDialog(win, { title: '箱にするフォルダを選んでください', properties: ['openDirectory'] })
    if (result.canceled || result.filePaths.length === 0) return null
    const folderPath = result.filePaths[0]
    const boxes = loadBoxes()
    if (boxes.find(b => b.path === folderPath)) return null
    const newBox = { id: Date.now().toString(), name: path.basename(folderPath), path: folderPath }
    boxes.push(newBox); saveBoxes(boxes)
    return newBox
  })
  ipcMain.handle('boxes:remove', (_, id) => {
    const boxes = loadBoxes().filter(b => b.id !== id)
    saveBoxes(boxes); return boxes
  })
  ipcMain.handle('boxes:reorder', (_, orderIds) => {
    const boxes = loadBoxes()
    const byId = {}; boxes.forEach(b => { byId[b.id] = b })
    const reordered = orderIds.map(id => byId[id]).filter(Boolean)
    // 念のため、orderIds に含まれない箱があれば末尾に残す
    boxes.forEach(b => { if (!orderIds.includes(b.id)) reordered.push(b) })
    saveBoxes(reordered); return reordered
  })
  ipcMain.handle('boxes:contextmenu', (_, boxId) => {
    return new Promise(resolve => {
      Menu.buildFromTemplate([
        { label: 'エクスプローラで開く', click: () => resolve({ action: 'openExplorer', boxId }) },
        { type: 'separator' },
        { label: 'お気に入りから削除',                      click: () => resolve({ action: 'remove',     boxId }) },
      ]).popup({ window: win, callback: () => resolve(null) })
    })
  })

  ipcMain.handle('folder:list',   (_, p) => listFolder(p))
  ipcMain.handle('folder:select', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'フォルダを選択', properties: ['openDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })

  ipcMain.handle('notes:list',        (_, fp, sort, order, dir) => listNotes(fp, sort, order, dir))
  ipcMain.handle('notes:read',        (_, fp)              => { try { return fs.readFileSync(fp, 'utf-8') } catch (e) { return '' } })
  ipcMain.handle('notes:write',       (_, fp, content)     => { try { fs.writeFileSync(fp, content, 'utf-8'); return true } catch (e) { return false } })
  ipcMain.handle('notes:save-and-rename', (_, oldPath, newName, content) => {
    try {
      const dir = path.dirname(oldPath)
      const ext = path.extname(oldPath)
      let baseName = path.basename(newName, ext).replace(/[\/\\:\*\?"<>\|]/g, '_').trim()
      if (!baseName) {
        baseName = path.basename(oldPath, ext)
      }
      let finalName = baseName + ext
      let newPath = path.join(dir, finalName)
      
      if (newPath.toLowerCase() !== oldPath.toLowerCase()) {
        let counter = 1
        while (fs.existsSync(newPath)) {
          finalName = `${baseName}_${counter}${ext}`
          newPath = path.join(dir, finalName)
          counter++
        }
        if (fs.existsSync(oldPath)) {
          fs.renameSync(oldPath, newPath)
        }
      }
      fs.writeFileSync(newPath, content, 'utf-8')
      const stat = fs.statSync(newPath)
      return { success: true, name: finalName, path: newPath, mtime: stat.mtimeMs }
    } catch (e) {
      return { success: false, error: e.message }
    }
  })
  ipcMain.handle('notes:create',      (_, folderPath, name) => {
    const fp = path.join(folderPath, name)
    if (fs.existsSync(fp)) return null
    fs.writeFileSync(fp, '', 'utf-8')
    return { name, displayName: name, path: fp, mtime: Date.now() }
  })
  ipcMain.handle('notes:delete',      (_, fp)              => { try { fs.unlinkSync(fp); return true } catch (e) { return false } })
  ipcMain.handle('notes:exists',      (_, fp)              => fs.existsSync(fp))
  ipcMain.handle('notes:birthtime',   (_, fp)              => { try { const s = fs.statSync(fp); return s.birthtimeMs || s.ctimeMs || s.mtimeMs } catch (e) { return Date.now() } })
  ipcMain.handle('notes:search',      (_, fp, q, includeSubfolders) => searchNotes(fp, q, includeSubfolders))
  ipcMain.handle('notes:newfilename', ()                   => generateNewFileName())
  ipcMain.handle('notes:contextmenu', (_, filePath, opts) => {
    opts = opts || {}
    return new Promise(resolve => {
      const template = []
      // 分類はファイル・フォルダ共通。一番上に置く。ネイティブメニューはフォントを変えられないので、
      // 分類名の左に分類色の小さな四角（アイコン）を出して見分けられるようにする。
      if (opts.categories && opts.categories.length) {
        const catItems = opts.categories.map(c => {
          const item = {
            label: (c.id === opts.currentCat ? '● ' : '   ') + c.name,
            click: () => resolve({ action: 'setCategory', filePath, categoryId: c.id }),
          }
          const ic = colorSwatch(c.color)
          if (ic) item.icon = ic
          return item
        })
        template.push({ label: '分類', submenu: catItems })
        template.push({ type: 'separator' })
      }
      template.push(
        { label: '開く',         click: () => resolve({ action: 'open',   filePath, isDir: opts.isDir }) },
        { label: 'コピー',       click: () => resolve({ action: 'copy',   filePath }) },
        { label: '名前を変更する', click: () => resolve({ action: 'rename', filePath, isDir: opts.isDir }) },
        { label: '削除',         click: () => resolve({ action: 'delete', filePath, isDir: opts.isDir }) },
        { type: 'separator' },
        { label: 'フォルダの新規作成', click: () => resolve({ action: 'newFolder' }) },
        { type: 'separator' },
        { label: 'エクスプローラで開く', click: () => { shell.showItemInFolder(filePath); resolve(null) } },
      )
      Menu.buildFromTemplate(template).popup({ window: win, callback: () => resolve(null) })
    })
  })
  ipcMain.handle('notes:move', (_, srcPath, destFolder) => {
    try {
      if (!fs.existsSync(srcPath)) return { success: false, error: 'not found' }
      const stat = fs.statSync(destFolder)
      if (!stat.isDirectory()) return { success: false, error: 'dest not dir' }
      if (path.dirname(srcPath).toLowerCase() === destFolder.toLowerCase()) return { success: false, error: 'same' }
      const name = path.basename(srcPath)
      const ext  = path.extname(name)
      const base = path.basename(name, ext)
      let dest = path.join(destFolder, name)
      let counter = 1
      while (fs.existsSync(dest)) {
        dest = path.join(destFolder, `${base}_${counter}${ext}`)
        counter++
      }
      fs.renameSync(srcPath, dest)
      return { success: true, path: dest, name: path.basename(dest), oldName: name }
    } catch (e) {
      return { success: false, error: e.message }
    }
  })

  ipcMain.handle('config:load',        (_, fp)      => loadFolderConfig(fp))
  ipcMain.handle('config:save',        (_, fp, cfg) => { saveFolderConfig(fp, cfg); return true })
  ipcMain.handle('foldercfg:load',     (_, fp)      => loadFolderSettings(fp))
  ipcMain.handle('foldercfg:save',     (_, fp, patch) => saveFolderSettings(fp, patch))
  ipcMain.handle('config:loadDefault', ()           => loadDefaultConfig())
  ipcMain.handle('config:saveDefault', (_, cfg)     => { saveDefaultConfig(cfg); return true })
  ipcMain.handle('settings:load',      ()           => loadAppSettings())
  ipcMain.handle('settings:save',      (_, s)       => { saveAppSettings(s); return true })
  ipcMain.handle('fonts:list',         ()           => getSystemFonts())
  ipcMain.handle('shortcut:resolve',   (_, lnkPath) => {
    try {
      if (process.platform === 'win32') {
        const detail = shell.readShortcutLink(lnkPath)
        const target = detail.target
        if (fs.existsSync(target)) {
          const stat = fs.statSync(target)
          return { target, isDir: stat.isDirectory() }
        }
      }
    } catch (e) {}
    return null
  })
  ipcMain.handle('search:open', (_, q) => {
    searchInitQuery = q || ''
    const existed = searchWin && !searchWin.isDestroyed()
    createSearchWindow()
    // 既存ウィンドウなら did-finish-load が再発火しないので直接送る
    if (existed && searchInitQuery) searchWin.webContents.send('search:init', searchInitQuery)
    return true
  })
  ipcMain.handle('search:relay', (_, channel, payload) => {
    return new Promise(resolve => {
      if (!win || win.isDestroyed()) { resolve(null); return }
      const id = ++searchReqId
      searchPending[id] = resolve
      win.webContents.send('search:relay-request', { id, channel, payload })
    })
  })
  ipcMain.on('search:relay-response', (_, { id, channel, result }) => {
    if (searchPending[id]) { searchPending[id](result); delete searchPending[id] }
    if (channel === 'open-note' && win) { win.show(); win.focus() }
  })
  ipcMain.on('search:folder-changed', (_, fp) => {
    if (searchWin && !searchWin.isDestroyed()) searchWin.webContents.send('search:folder-changed', fp)
  })
  // モーダルや alert の後にキーボードフォーカスがウィンドウへ戻らないことがあるため、
  // 明示的にウィンドウ／webContents を再フォーカスする（OSの「別ウィンドウから戻す」操作の代替）。
  ipcMain.on('ui:focus', () => {
    if (!win || win.isDestroyed()) return
    // 自分のウィンドウが前面のときだけフォーカスを取り直す。
    // 背面のときに focus すると、SetForegroundWindow 相当が走って他アプリより前に
    // 割り込んでしまい、Windows のフォアグラウンドロックで z順がおかしくなる。
    if (!win.isFocused()) return
    win.webContents.focus()
  })

  // 既定アプリで開く
  ipcMain.handle('shell:open', async (_, p) => {
    try { const err = await shell.openPath(p); return { success: !err, error: err } } catch (e) { return { success: false, error: e.message } }
  })
  // ごみ箱へ削除
  ipcMain.handle('shell:trash', async (_, p) => {
    try { await shell.trashItem(p); return true } catch (e) { return false }
  })
  // ファイル/フォルダをクリップボードにコピー（エクスプローラ等に貼り付け可能）
  ipcMain.handle('shell:copyFile', (_, p) => {
    return new Promise(resolve => {
      if (process.platform !== 'win32') { resolve(false); return }
      const script = [
        'param([string]$p)',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$col = New-Object System.Collections.Specialized.StringCollection',
        '[void]$col.Add($p)',
        '[System.Windows.Forms.Clipboard]::SetFileDropList($col)',
      ].join('\r\n')
      const tmp = path.join(os.tmpdir(), 'kami_copyfile.ps1')
      try { fs.writeFileSync(tmp, script, 'utf-8') } catch (e) { resolve(false); return }
      execFile('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', tmp, '-p', p], { windowsHide: true }, err => resolve(!err))
    })
  })
  // 名前の変更（ファイル・フォルダ共通）
  ipcMain.handle('path:rename', (_, oldPath, newName) => {
    try {
      const dir = path.dirname(oldPath)
      const clean = newName.replace(/[\/\\:\*\?"<>\|]/g, '_').trim()
      if (!clean) return { success: false, error: '名前が空です' }
      const dest = path.join(dir, clean)
      if (dest.toLowerCase() === oldPath.toLowerCase()) return { success: true, path: oldPath, name: path.basename(oldPath) }
      if (fs.existsSync(dest)) return { success: false, error: '同名のファイルが既に存在します' }
      fs.renameSync(oldPath, dest)
      return { success: true, path: dest, name: clean }
    } catch (e) { return { success: false, error: e.message } }
  })
  // フォルダの新規作成（重複時は連番）
  ipcMain.handle('folder:create', (_, parent, name) => {
    try {
      const clean = (name || '新しいフォルダー').replace(/[\/\\:\*\?"<>\|]/g, '_').trim() || '新しいフォルダー'
      let finalName = clean
      let dest = path.join(parent, finalName)
      let counter = 2
      while (fs.existsSync(dest)) { finalName = `${clean} (${counter})`; dest = path.join(parent, finalName); counter++ }
      fs.mkdirSync(dest)
      return { success: true, path: dest, name: finalName }
    } catch (e) { return { success: false, error: e.message } }
  })
  // アプリ外（エクスプローラや他のエディタ等）へのファイルのドラッグ＆ドロップ。
  // OS ネイティブのドラッグを開始する。エクスプローラと同じ挙動になる。
  ipcMain.on('note:startDrag', async (event, paths) => {
    try {
      const files = (Array.isArray(paths) ? paths : [paths]).filter(p => p && fs.existsSync(p))
      if (files.length === 0) return
      // ドラッグ中に表示するアイコンは、ファイルごとの実アイコン（パスに紐づくシェルアイコン）ではなく、
      // どのファイルでも同じ「シンプルな汎用アイコン」を使う。
      event.sender.startDrag(files.length === 1 ? { file: files[0], icon: getDragIcon() } : { files, icon: getDragIcon() })
    } catch (e) {}
  })
  ipcMain.handle('folder:icon',        () => getGenericFolderIcon())
  ipcMain.handle('folder:icons',       (_, paths) => getFolderIcons(paths))
  ipcMain.handle('icon:get',           async (_, filePath, size) => {
    try {
      const icon = await app.getFileIcon(filePath, { size: size || 'small' })
      return icon.toDataURL()
    } catch (e) {
      return null
    }
  })
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
