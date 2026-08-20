// 中ペインでダブルクリックしたときに「編集」ではなく「実行」する拡張子
// （バッチ・スクリプト・実行ファイル）
const EXECUTABLE_EXTENSIONS = new Set(['.bat', '.cmd', '.ps1', '.vbs', '.py', '.pyw', '.sh', '.au3', '.ahk', '.exe', '.com', '.msi'])
function isExecutableNote(name) {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false
  return EXECUTABLE_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

// --- 状態 ---
let boxes = []
let activeBoxId = null
let activeNote = null        // { name, path, isNew }
let activeFolderPath = null
let activeConfig = { blockRules: [], hlRules: [], appearance: {} }
let appSettings = { notesFontSize: '13px', notesLineHeight: '1.5' }
let saveTimer = null
let currentSort = 'mtime'
let currentSortDir = 'desc'   // 'asc' | 'desc'（更新順の既定は新しい順=desc、名前順の既定は昇順=asc）
let customOrder = {}
let notesWidth = 180
let cmInstance = null
let editingDefault = false
let noteDragSrcIdx = null
let noteDragMode = null     // 'move' | 'reorder' | 'external'（中ペインのドラッグを掴んだ位置で決まる）
let pendingNewNote = null   // 未保存の新規ファイル情報 { path, folderPath }
let draggedNote = null      // 中ペインからドラッグ中のファイル { path, name }
// OS ネイティブのドラッグ（startNativeDrag）では HTML5 の dragend が発火しないことが
// あるため、ドラッグ状態を確実に解除する安全網。
let draggedBoxId = null     // お気に入り並べ替えでドラッグ中の箱ID
let nativeDragActive = false // 自分で startNativeDrag を開始した（＝アプリ外/内どちらにも落とせる）状態
function clearDragState() {
  draggedNote = null; noteDragSrcIdx = null; draggedBoxId = null; nativeDragActive = false
  document.body.style.cursor = ''
  document.querySelectorAll('.note-item.dragging, .box-item.dragging').forEach(el => el.classList.remove('dragging'))
  document.querySelectorAll('.drag-over-top, .drag-over-bottom, .drop-target').forEach(el => el.classList.remove('drag-over-top', 'drag-over-bottom', 'drop-target'))
}
// 自分のネイティブドラッグを自ウィンドウに落とし戻したときの OS ファイルドロップを
// 受け取り、対象フォルダへ移動する（アプリ内外ドロップ両立の検証）。
function setupNativeFileDrop(el, getDestFolder) {
  el.addEventListener('dragover', e => {
    if (nativeDragActive && e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
      e.preventDefault(); el.classList.add('drop-target')
    }
  })
  el.addEventListener('dragleave', () => el.classList.remove('drop-target'))
  el.addEventListener('drop', async e => {
    if (!nativeDragActive) return
    const files = e.dataTransfer && e.dataTransfer.files
    if (!files || !files.length) return
    e.preventDefault(); e.stopPropagation()
    el.classList.remove('drop-target')
    nativeDragActive = false
    const dest = getDestFolder()
    const paths = Array.from(files).map(f => f.path).filter(Boolean)
    for (const p of paths) await moveNoteToFolder(p, dest)
    const fp = getCurrentFolderPath(); if (fp) await loadNotes(fp)
  })
}
// ドロップ完了後に後始末する。drop は dragend より先に発火するので、
// 内部の並べ替え・移動処理が draggedNote / noteDragSrcIdx を使い終わってからクリアされる。
document.addEventListener('dragend', clearDragState)
document.addEventListener('drop', () => setTimeout(clearDragState, 0))
// アプリ外へドロップした場合は drop/dragend がアプリ内で発火しないことがあるので、
// ウィンドウにフォーカスが戻ったタイミングでドラッグ状態を解除する。
window.addEventListener('focus', () => { if (draggedNote || draggedBoxId !== null || nativeDragActive) clearDragState() })

// ドラッグ中、ペインの上端／下端付近にカーソルが来たら自動でスクロールする
function setupDragAutoScroll(el) {
  if (!el) return
  el.addEventListener('dragover', e => {
    const r = el.getBoundingClientRect()
    const edge = 28
    if (e.clientY < r.top + edge) el.scrollTop -= 12
    else if (e.clientY > r.bottom - edge) el.scrollTop += 12
  })
}
;['notes-list', 'boxes-list', 'tree-wrap'].forEach(id => setupDragAutoScroll(document.getElementById(id)))

// 並べ替え（アプリ内ドラッグ）時に表示する上下矢印のドラッグ画像
function getReorderDragImage() {
  let el = document.getElementById('reorder-drag-img')
  if (!el) {
    el = document.createElement('div')
    el.id = 'reorder-drag-img'
    el.innerHTML = '▲<br>▼'
    el.style.cssText = 'position:absolute; top:-1000px; left:-1000px; padding:1px 5px; background:#378ADD; color:#fff; border-radius:4px; font-size:9px; line-height:9px; text-align:center; font-weight:bold;'
    document.body.appendChild(el)
  }
  return el
}
// 初回ドラッグでも矢印が確実に出るよう、要素を先に生成してレイアウトさせておく
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', getReorderDragImage)
else getReorderDragImage()

// 中ペインの行を掴んだ横位置でドラッグの種類を分ける
// 左=アプリ内移動（左ペイン/中ペインのフォルダへ）、中央=アプリ外へ、右=並べ替え（自由配列のみ）
function noteDragZone(ev, div) {
  const r = div.getBoundingClientRect()
  const x = (ev.clientX - r.left) / r.width
  if (x < 0.30) return 'left'
  if (x > 0.85) return 'right'
  return 'center'
}
function noteDragModeFor(zone) {
  // 右端＝並べ替え（自由配列のみ）。それ以外は全部ネイティブドラッグで、
  // アプリ外にもアプリ内フォルダ（左ペイン/中ペイン）にも落とせる。
  if (zone === 'right' && currentSort === 'custom') return 'reorder'
  return 'external'
}
function noteCursorFor(zone) {
  // 基本は通常の矢印。右端で並べ替え可能なときだけ上下移動カーソル
  return noteDragModeFor(zone) === 'reorder' ? 'ns-resize' : 'default'
}

// ファイル/フォルダ行のドラッグ開始処理（掴んだゾーンで挙動が変わる）
function setupItemDrag(div, item, idx, list) {
  div.draggable = true
  div.addEventListener('mousemove', e => { div.style.cursor = noteCursorFor(noteDragZone(e, div)) })
  div.addEventListener('dragstart', e => {
    const mode = noteDragModeFor(noteDragZone(e, div))
    // ファイルは選択外を掴んだらその行だけの選択にする（フォルダは単体扱い）
    if (!item.isDir && !selectedNotePaths.has(item.path)) { selectedNotePaths = new Set([item.path]); updateSelectionVisual() }
    if (mode === 'external') {
      // アプリ外（エクスプローラ・他エディタ等）へ送る＝OSネイティブのドラッグ。
      // ネイティブドラッグ中はアプリ内のドロップ処理が動かないため、ジェスチャで分ける。
      e.preventDefault()
      const paths = (!item.isDir && selectedNotePaths.has(item.path)) ? Array.from(selectedNotePaths) : [item.path]
      nativeDragActive = true
      window.kami.startNativeDrag(paths)
      return
    }
    draggedNote = { path: item.path, name: item.name, isDir: item.isDir }
    noteDragSrcIdx = idx
    noteDragMode = mode
    e.dataTransfer.effectAllowed = 'move'
    if (mode === 'reorder') { try { e.dataTransfer.setDragImage(getReorderDragImage(), 10, 10) } catch (err) {} }
    document.body.style.cursor = 'grabbing'  // ドラッグ中を表すカーソル
    setTimeout(() => div.classList.add('dragging'), 0)
  })
  div.addEventListener('dragend', () => {
    draggedNote = null; noteDragSrcIdx = null; noteDragMode = null
    document.body.style.cursor = ''
    div.classList.remove('dragging')
    list.querySelectorAll('.note-item').forEach(el => el.classList.remove('drag-over-top', 'drag-over-bottom', 'drop-target'))
  })
}

// ファイル/フォルダ行のドロップ受け入れ（並べ替え or フォルダへ移動）
function setupItemDrop(div, item, idx, folderPath, list, isCustom) {
  div.addEventListener('dragover', e => {
    if (!draggedNote) return
    if (noteDragMode === 'reorder' && isCustom) {
      e.preventDefault()
      list.querySelectorAll('.note-item').forEach(el => el.classList.remove('drag-over-top', 'drag-over-bottom'))
      const r = div.getBoundingClientRect()
      div.classList.add(e.clientY < r.top + r.height / 2 ? 'drag-over-top' : 'drag-over-bottom')
    } else if (noteDragMode === 'move' && item.isDir && draggedNote.path !== item.path) {
      e.preventDefault(); div.classList.add('drop-target')
    }
  })
  div.addEventListener('dragleave', () => div.classList.remove('drop-target', 'drag-over-top', 'drag-over-bottom'))
  div.addEventListener('drop', async e => {
    div.classList.remove('drop-target', 'drag-over-top', 'drag-over-bottom')
    if (!draggedNote) return
    if (noteDragMode === 'reorder' && isCustom) {
      e.preventDefault()
      list.querySelectorAll('.note-item').forEach(el => el.classList.remove('drag-over-top', 'drag-over-bottom'))
      if (noteDragSrcIdx === null || noteDragSrcIdx === idx) return
      const r = div.getBoundingClientRect()
      const after = e.clientY >= r.top + r.height / 2
      const names = Array.from(list.querySelectorAll('.note-item')).map(el => el.dataset.itemName)
      const moved = names.splice(noteDragSrcIdx, 1)[0]
      const ti = noteDragSrcIdx < idx ? idx - 1 : idx
      names.splice(after ? ti + 1 : ti, 0, moved)
      customOrder[folderPath] = names
      await persistFolderSetting(folderPath, { customOrder: names })
      await loadNotes(folderPath)
    } else if (noteDragMode === 'move' && item.isDir && draggedNote.path !== item.path) {
      e.preventDefault()
      await moveSelectedToFolder(item.path)
    }
  })
  // ネイティブドラッグ（中央ゾーン）を中ペインのフォルダに落とし戻したときの受け口
  if (item.isDir) setupNativeFileDrop(div, () => item.path)
}
let selectedNotePaths = new Set()  // 中ペインで複数選択されているファイルのパス
// お気に入り内のフォルダ階層ナビゲーション
let notesRootPath = null    // パンくずの起点（お気に入りフォルダ）
let notesRootName = null
let currentNotesFolder = null // 中ペインが今表示しているフォルダ
let treeRootPath = null     // 左ペイン「フォルダ」タブで選択中のルート
let restoringState = false  // 起動時の状態復元中フラグ

// ===== 選択範囲を記号で囲むショートカット =====
const DEFAULT_WRAP_SHORTCUTS = [{ key: 'Alt+L', before: '[', after: ']' }]
function toCmKey(disp) {
  const parts = (disp || '').split('+').map(s => s.trim()).filter(Boolean)
  if (!parts.length) return null
  const key = parts.pop()
  const mods = parts.map(m => {
    const l = m.toLowerCase()
    if (l === 'ctrl' || l === 'control') return 'Ctrl'
    if (l === 'alt') return 'Alt'
    if (l === 'shift') return 'Shift'
    if (l === 'cmd' || l === 'meta' || l === 'win') return 'Meta'
    return m
  })
  const k = key.length === 1 ? key.toLowerCase() : key
  return [...mods, k].join('-')
}
function getWrapShortcutsForEditor() {
  return (appSettings.wrapShortcuts || []).filter(w => w.key && (w.before || w.after))
    .map(w => ({ cmKey: toCmKey(w.key), before: w.before || '', after: w.after || '' }))
}

// ===== 選択範囲から特定文字を削除するショートカット =====
const DEFAULT_DELETE_SHORTCUTS = [{ key: 'Alt+C', pattern: '\\[|\\]|\\+|=' }]
function getDeleteShortcuts() {
  return appSettings.deleteShortcuts || DEFAULT_DELETE_SHORTCUTS
}
function getDeleteShortcutsForEditor() {
  return getDeleteShortcuts().filter(d => d.key && d.pattern)
    .map(d => ({ cmKey: toCmKey(d.key), pattern: d.pattern }))
}

// ===== エディタ2分割のショートカット =====
const DEFAULT_SPLIT_TOGGLE_KEY = 'Ctrl+D'
const DEFAULT_SPLIT_MOVE_KEY   = 'Ctrl+E'
function getSplitToggleKey() { return appSettings.splitToggleKey || DEFAULT_SPLIT_TOGGLE_KEY }
function getSplitMoveKey()   { return appSettings.splitMoveKey   || DEFAULT_SPLIT_MOVE_KEY }

// ===== 検索ショートカット（Ctrl+F に加えてもう1つ設定可能。既定 Ctrl+W） =====
const DEFAULT_SEARCH_KEY = 'Ctrl+W'
function getSearchKey() { return appSettings.searchKey != null ? appSettings.searchKey : DEFAULT_SEARCH_KEY }

// ===== 分類 =====
const DEFAULT_CATEGORIES = [
  { id: 'standard',  name: '標準',   font: '', color: '',        bold: false, italic: false },
  { id: 'important', name: '重要',   font: '', color: '#C0392B', bold: true,  italic: false },
  { id: 'progress',  name: '進行中', font: '', color: '#B9770E', bold: false, italic: false },
  { id: 'mark',      name: '目印',   font: '', color: '#1F7A33', bold: false, italic: true },
]
function getCategories() {
  return (appSettings.categories && appSettings.categories.length) ? appSettings.categories : DEFAULT_CATEGORIES
}
// フォルダごとの分類割り当て { folderPath: { fileName: categoryId } }
let fileCategories = {}
function getFolderCategories(folderPath) {
  return fileCategories[folderPath] || {}
}

// ===== フォルダ別の設定（並び順・分類）＝ 同じ階層の .folder-config.json に保存 =====
// フォルダ内に保存するので、上位のフォルダ名が変わっても設定が維持される。
// 外観・ルールはアプリ全体（default-config.json）に統一したため、ここでは扱わない。
// 並び順・分類はお気に入り（とそのサブフォルダ）のときだけ記憶する。普通のフォルダは記憶しない。
function inFavoriteMode() { return !!notesRootPath }
async function getFolderSettings(folderPath) {
  if (!folderPath) return {}
  let s = await window.kami.loadFolderSettings(folderPath)
  // 旧保存先（app-settings.json の folderSettings）からの移行フォールバック
  if ((!s || Object.keys(s).length === 0) && appSettings.folderSettings && appSettings.folderSettings[folderPath]) {
    s = appSettings.folderSettings[folderPath]
  }
  return s || {}
}
async function persistFolderSetting(folderPath, patch) {
  if (!inFavoriteMode() || !folderPath) return
  await window.kami.saveFolderSettings(folderPath, patch)
}
// アプリ全体の外観・ルールを activeConfig に読み込む
async function loadActiveConfigFromDefault() {
  const def = await window.kami.loadDefaultConfig()
  activeConfig = {
    blockRules: (def.blockRules && def.blockRules.length) ? def.blockRules : JSON.parse(JSON.stringify(DEFAULT_BLOCK_RULES)),
    hlRules:    (def.hlRules    && def.hlRules.length)    ? def.hlRules    : JSON.parse(JSON.stringify(DEFAULT_HL_RULES)),
    appearance: def.appearance || {},
  }
  return activeConfig
}
// フォルダを開いたときに並び順・分類を読み込む（favorite=お気に入り配下か）
async function applyFolderSettings(folderPath, favorite) {
  const s = favorite ? await getFolderSettings(folderPath) : {}
  if (s.customOrder) customOrder[folderPath] = s.customOrder
  fileCategories[folderPath] = s.fileCategories || {}
  currentSort = s.sort || 'mtime'
  currentSortDir = s.sortDir || defaultSortDir(currentSort)
  setSortTabs(currentSort, currentSortDir)
}

// ===== アイコンのキャッシュと非同期描画 =====
const iconCache = {}
function iconImgHtml(dataUrl, emScale) {
  // 中ペイン・左ペインのアイコンは行のフォントサイズに追従させ、行間設定が効くようにする
  const sz = emScale ? 'width:1.15em; height:1.15em;' : 'width:16px; height:16px;'
  return `<img src="${dataUrl}" style="${sz} object-fit:contain; flex-shrink:0; vertical-align:middle; margin-right:4px;">`
}
let folderIconPromise = null
function getFolderIcon() {
  if (!folderIconPromise) folderIconPromise = window.kami.folderIcon().catch(() => null)
  return folderIconPromise
}
async function updateIcons() {
  // data-icon-path は消さずに残す（アイコン更新ボタンで再取得できるように）。
  // 取得済みかどうかは data-icon-loaded で判定する。
  const els = Array.from(document.querySelectorAll('[data-icon-path]:not([data-icon-loaded])'))
  const dirEls = []
  for (const el of els) {
    const path = el.dataset.iconPath
    const isDir = el.dataset.iconIsdir === 'true'
    // 中ペイン・左ペインのアイコンは行のフォントに追従させる
    const emScale = el.classList.contains('note-icon') || el.classList.contains('box-icon') || el.classList.contains('tree-icon')

    if (isDir) {
      // フォルダは実フォルダのアイコン（カスタムアイコン含む・バッジ無し）をパスごとに取得
      const dkey = 'dir:' + path.toLowerCase()
      if (iconCache[dkey]) {
        el.innerHTML = iconImgHtml(iconCache[dkey], emScale)
        el.dataset.iconLoaded = '1'
        continue
      }
      dirEls.push({ el, path, emScale, dkey })
      continue
    }

    const key = (path.split('.').pop() || 'txt').toLowerCase()
    if (iconCache[key]) {
      el.innerHTML = iconImgHtml(iconCache[key], emScale)
      el.dataset.iconLoaded = '1'
      continue
    }
    window.kami.getFileIcon(path, 'small').then(dataUrl => {
      if (dataUrl) {
        iconCache[key] = dataUrl
        el.innerHTML = iconImgHtml(dataUrl, emScale)
      }
      el.dataset.iconLoaded = '1'
    }).catch(() => {
      el.dataset.iconLoaded = '1'
    })
  }

  // フォルダアイコンは未取得のパスをまとめて1回で取得する
  if (dirEls.length) {
    const uniquePaths = [...new Set(dirEls.map(d => d.path))]
    let map = {}
    try { map = await window.kami.folderIcons(uniquePaths) } catch (e) {}
    let generic = null
    for (const d of dirEls) {
      const url = map[d.path]
      if (url) {
        iconCache[d.dkey] = url
        d.el.innerHTML = iconImgHtml(url, d.emScale)
      } else {
        // 取得できなければ素の汎用フォルダアイコンでフォールバック
        if (generic === null) { try { generic = await getFolderIcon() } catch (e) { generic = undefined } }
        if (generic) d.el.innerHTML = iconImgHtml(generic, d.emScale)
      }
      d.el.dataset.iconLoaded = '1'
    }
  }
}

// フォルダアイコンを再取得する（アイコンキャッシュの更新反映用）。
// 汎用フォルダアイコンのキャッシュも作り直し、画面に出ているフォルダアイコンをすべて再取得させる。
async function refreshFolderIcons() {
  Object.keys(iconCache).forEach(k => { if (k.startsWith('dir:')) delete iconCache[k] })
  folderIconPromise = null
  document.querySelectorAll('[data-icon-path][data-icon-isdir="true"]').forEach(el => {
    delete el.dataset.iconLoaded
  })
  await updateIcons()
}

const DEFAULT_BLOCK_RULES = [
  { pattern: '^# ',  flags: 'm', color: '#8a8078' },
  { pattern: '^## ', flags: 'm', color: '#9a9088' },
]
const DEFAULT_HL_RULES = [
  { pattern: '(urgent|ASAP|deadline)', flags: 'gi', bg: '#E24B4A', bgType: 'custom', fg: '', fgType: 'custom', bold: false },
  { pattern: '(WIP|TODO)',             flags: 'g',  bg: '#EF9F27', bgType: 'custom', fg: '', fgType: 'custom', bold: false },
  { pattern: '(DONE)',                 flags: 'g',  bg: '#639922', bgType: 'custom', fg: '', fgType: 'custom', bold: false },
]

function getBlockRules() {
  return activeConfig.blockRules && activeConfig.blockRules.length ? activeConfig.blockRules : DEFAULT_BLOCK_RULES
}
function getHlRules() {
  return activeConfig.hlRules && activeConfig.hlRules.length ? activeConfig.hlRules : DEFAULT_HL_RULES
}

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// 1行目の文字列からファイル名を決定する。拡張子が含まれていればそれを使い、
// 含まれていなければ .txt を付与する
function computeNoteName(firstLine, currentName) {
  const trimmed = firstLine.replace(/[\/\\:\*\?"<>\|]/g, '_').trim()
  if (!trimmed) return currentName
  if (/^.+\.[^.\\\/:\*\?"<>\|]+$/.test(trimmed)) return trimmed
  return trimmed + '.txt'
}

// ファイル名から0行目（タイトル行）に表示する文字列を作る。.txt の場合は拡張子を表示しない
function displayNameFromFileName(name) {
  const m = name.match(/^(.+)\.txt$/i)
  return m ? m[1] : name
}

// (無題…) のファイル名を作成日時から生成する（日付内にアンダーバーは付けない）
function makeUntitledName(d) {
  const yy = String(d.getFullYear()).slice(2)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `(無題_${yy}年${mm}月${dd}日_${hh}${mi}${ss})`
}
function isUntitledName(name) { return /^\(無題_.*\)(\.txt)?$/i.test(name || '') }

// 1行目の文字列からファイル名を決定する。空なら (無題…) を使う
function computeTitleName(firstLine, untitledName, currentName) {
  if (firstLine.trim() === '') return untitledName + '.txt'
  return computeNoteName(firstLine, currentName)
}

// ===== 自動保存 =====
// 保存対象のノートは「予約した時点の activeNote」に固定する（発火時に活動中のノートを
// 読み直すと、待機中にファイルを切り替えた場合に別のファイルへ誤って保存してしまうため）。
let pendingSaveNote = null
let pendingSaveContent = null

function scheduleSave(content) {
  setSaveStatus('編集中...')
  clearTimeout(saveTimer)
  pendingSaveNote = activeNote
  pendingSaveContent = content
  saveTimer = setTimeout(flushPendingSave, 800)
}

// 予約中の保存があれば即座に実行する（ファイル切り替え・箱切り替えなど、待機中に
// activeNote が変わってしまう操作の前に必ず呼ぶ）。
async function flushPendingSave() {
  clearTimeout(saveTimer)
  saveTimer = null
  const note = pendingSaveNote
  const content = pendingSaveContent
  pendingSaveNote = null
  pendingSaveContent = null
  if (!note) return

  // 0行目はタイトル行（ファイル名）。1行目以降が実際の本文
  const lines = content.split('\n')
  const firstLine = lines[0]
  const titleEmpty = firstLine.trim() === ''
  const newName = computeTitleName(firstLine, note.untitledName, note.name)
  const fileContent = lines.slice(1).join('\n')

  // 何も入力されていない（タイトル空＆本文空）新規ノートは保存しない
  if (note.isNew && fileContent.trim() === '' && titleEmpty) return

  const wasNew = note.isNew
  const isStillActive = activeNote === note
  if (note.isNew) {
    note.isNew = false
    if (isStillActive) pendingNewNote = null
    document.querySelectorAll('.note-item').forEach(el => {
      if (el.dataset.notePath === note.path) el.classList.remove('is-new')
    })
  }

  const oldName = note.name
  const result = await window.kami.saveAndRenameNote(note.path, newName, fileContent)
  if (result && result.success) {
    // 分類割り当てをリネームに追従させる
    if (oldName !== result.name) {
      const fp0 = getCurrentFolderPath()
      const map = fp0 ? fileCategories[fp0] : null
      if (map && map[oldName]) {
        map[result.name] = map[oldName]
        delete map[oldName]
        await persistFolderSetting(fp0, { fileCategories: map })
      }
    }
    note.path = result.path
    note.name = result.name

    const fp = getCurrentFolderPath()
    // 自由配列のときは、保存した新規ファイルを並びの一番上にする
    if (wasNew && currentSort === 'custom' && fp) {
      const rest = (customOrder[fp] || []).filter(n => n !== result.name)
      customOrder[fp] = [result.name, ...rest]
      await persistFolderSetting(fp, { customOrder: customOrder[fp] })
    }
    if (fp) await loadNotes(fp)

    if (isStillActive) {
      const fileNameDisplay = document.querySelector('.file-name-display')
      if (fileNameDisplay) fileNameDisplay.textContent = result.name
    }
  }
  if (isStillActive) setSaveStatus('保存済み')
}

function setSaveStatus(msg) {
  const el = document.getElementById('save-status')
  if (el) el.textContent = msg
}

// ===== 左ペインタブ =====
document.querySelectorAll('.left-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    const name = tab.dataset.ltab
    document.querySelectorAll('.left-tab').forEach(t => t.classList.toggle('active', t.dataset.ltab === name))
    document.querySelectorAll('.left-tab-content').forEach(c => c.classList.remove('active'))
    document.getElementById('ltab-' + name).classList.add('active')
  })
})

// ===== 箱 =====
async function loadBoxes() {
  boxes = await window.kami.loadBoxes()
  renderBoxes()
}

function renderBoxes() {
  const list = document.getElementById('boxes-list')
  if (boxes.length === 0) {
    list.innerHTML = '<div class="boxes-empty">「お気に入りを追加」で<br>フォルダを登録</div>'
    return
  }
  list.innerHTML = ''
  boxes.forEach((box, bi) => {
    const div = document.createElement('div')
    div.className = 'box-item' + (box.id === activeBoxId ? ' active' : '')
    div.draggable = true
    div.dataset.boxId = box.id
    if (appSettings.notesColor) div.style.color = appSettings.notesColor
    div.innerHTML = `<span class="box-icon" data-icon-path="${box.path}" data-icon-isdir="true">📂</span><span class="box-name" title="${box.path}">${box.name}</span>`
    // .box-name に CSS で色が直書きされているので、span 側に直接適用して上書きする
    if (appSettings.notesColor) { const bn = div.querySelector('.box-name'); if (bn) bn.style.color = appSettings.notesColor }
    div.addEventListener('click', () => selectBox(box.id))
    div.addEventListener('contextmenu', async e => {
      e.preventDefault()
      const result = await window.kami.boxContextMenu(box.id)
      if (!result) return
      if (result.action === 'remove')          removeBox(box.id)
      else if (result.action === 'openExplorer') window.kami.openPath(box.path)
    })
    // 右端でのみ並べ替えできることをカーソルで示す
    div.addEventListener('mousemove', e => { div.style.cursor = noteDragZone(e, div) === 'right' ? 'ns-resize' : 'default' })
    // お気に入り自体のドラッグ＝並べ替え（右端を掴んだときだけ）
    div.addEventListener('dragstart', e => {
      if (noteDragZone(e, div) !== 'right') { e.preventDefault(); return }
      draggedBoxId = box.id
      e.dataTransfer.effectAllowed = 'move'
      try { e.dataTransfer.setDragImage(getReorderDragImage(), 10, 10) } catch (err) {}
      document.body.style.cursor = 'grabbing'
      setTimeout(() => div.classList.add('dragging'), 0)
    })
    div.addEventListener('dragend', () => { document.body.style.cursor = ''; div.classList.remove('dragging'); list.querySelectorAll('.box-item').forEach(el => el.classList.remove('drag-over-top', 'drag-over-bottom')) })
    div.addEventListener('dragover', e => {
      if (draggedBoxId !== null && draggedBoxId !== box.id) {
        // 並べ替えの上下インジケータ
        e.preventDefault()
        list.querySelectorAll('.box-item').forEach(el => el.classList.remove('drag-over-top', 'drag-over-bottom'))
        const mid = div.getBoundingClientRect().top + div.getBoundingClientRect().height / 2
        div.classList.add(e.clientY < mid ? 'drag-over-top' : 'drag-over-bottom')
      } else if (draggedNote) {
        // ファイルをお気に入りへドロップ＝移動
        e.preventDefault(); div.classList.add('drop-target')
      }
    })
    div.addEventListener('dragleave', () => div.classList.remove('drop-target', 'drag-over-top', 'drag-over-bottom'))
    div.addEventListener('drop', async e => {
      div.classList.remove('drop-target', 'drag-over-top', 'drag-over-bottom')
      if (draggedBoxId !== null && draggedBoxId !== box.id) {
        e.preventDefault()
        const fromIdx = boxes.findIndex(b => b.id === draggedBoxId)
        if (fromIdx === -1) return
        const mid = div.getBoundingClientRect().top + div.getBoundingClientRect().height / 2
        const after = e.clientY >= mid
        const moved = boxes.splice(fromIdx, 1)[0]
        let ti = boxes.findIndex(b => b.id === box.id)
        if (after) ti += 1
        boxes.splice(ti, 0, moved)
        draggedBoxId = null
        renderBoxes()
        await window.kami.reorderBoxes(boxes.map(b => b.id))
      } else if (draggedNote) {
        e.preventDefault()
        await moveSelectedToFolder(box.path)
      }
    })
    setupNativeFileDrop(div, () => box.path)
    list.appendChild(div)
  })
  updateIcons()
}

async function selectBox(id) {
  await discardPendingNewNote()
  activeBoxId = id; activeNote = null; activeFolderPath = null
  editingDefault = false
  renderBoxes()
  const box = boxes.find(b => b.id === id)
  if (!box) return
  notesRootPath = box.path
  notesRootName = box.name
  const pn = document.getElementById('pane-notes')
  pn.style.width = pn.style.minWidth = pn.style.maxWidth = notesWidth + 'px'
  await navigateToFolder(box.path, true)
}

async function removeBox(id) {
  boxes = await window.kami.removeBox(id)
  if (activeBoxId === id) {
    activeBoxId = null; activeNote = null
    notesRootPath = null; notesRootName = null; currentNotesFolder = null
    renderBreadcrumb()
    activeConfig = { blockRules: [], hlRules: [], appearance: {} }
    document.getElementById('notes-box-name').textContent = '箱を選んでください'
    document.getElementById('btn-refresh-icons').style.display = 'none'
    document.getElementById('notes-list').innerHTML = '<div class="notes-empty">箱を選んでください</div>'
    showEditorPlaceholder()
  }
  renderBoxes()
}

async function setAsDefault() {
  await window.kami.saveDefaultConfig(activeConfig)
  alert('現在の設定をデフォルトに設定しました')
}

document.getElementById('btn-add-box').addEventListener('click', async () => {
  const newBox = await window.kami.addBox()
  if (newBox) { boxes.push(newBox); renderBoxes() }
})

// ===== フォルダツリー =====
document.getElementById('btn-tree-select').addEventListener('click', async () => {
  const selected = await window.kami.selectFolder()
  if (!selected) return
  treeRootPath = selected
  document.getElementById('tree-root-name').textContent = selected.split('\\').pop() || selected
  const wrap = document.getElementById('tree-wrap')
  wrap.innerHTML = ''
  await appendTreeItems(wrap, selected, 0)
})

function treeEntriesSig(entries) {
  return entries.map(e => (e.isDir ? 'd:' : 'f:') + e.name).join('\n')
}

async function appendTreeItems(container, folderPath, depth) {
  const entries = await window.kami.listFolder(folderPath)
  // 定期更新用に、このコンテナがどのフォルダの内容かと中身の署名を覚えておく
  container.dataset.folderPath = folderPath
  container.dataset.depth = String(depth)
  container.dataset.sig = treeEntriesSig(entries)
  if (entries.length === 0 && depth === 0) {
    container.innerHTML = '<div class="tree-empty">空のフォルダです</div>'
    return
  }
  entries.forEach(entry => {
    const itemWrap = document.createElement('div')
    const row = document.createElement('div')
    row.className = 'tree-item' + (entry.isDir ? ' is-dir' : '') + (entry.path === activeFolderPath ? ' active' : '')
    row.style.paddingLeft = (10 + depth * 12) + 'px'
    if (appSettings.notesColor) row.style.color = appSettings.notesColor
    const toggle = document.createElement('span'); toggle.className = 'tree-toggle'; toggle.textContent = entry.isDir ? '▶' : ''
    const label  = document.createElement('span'); label.className  = 'tree-label'
    label.innerHTML = `<span class="tree-icon" data-icon-path="${entry.path}" data-icon-isdir="${entry.isDir}">${entry.isDir ? '📁' : '📄'}</span> ` + esc(entry.name)
    row.appendChild(toggle); row.appendChild(label); itemWrap.appendChild(row)
    if (entry.isDir) {
      row.addEventListener('dragover', e => { if (draggedNote) { e.preventDefault(); row.classList.add('drop-target') } })
      row.addEventListener('dragleave', () => row.classList.remove('drop-target'))
      row.addEventListener('drop', async e => {
        row.classList.remove('drop-target')
        if (!draggedNote) return
        e.preventDefault()
        await moveSelectedToFolder(entry.path)
      })
      setupNativeFileDrop(row, () => entry.path)
    }
    let expanded = false
    const childContainer = document.createElement('div')
    childContainer.className = 'tree-children'; childContainer.style.display = 'none'
    itemWrap.appendChild(childContainer)
    row.addEventListener('click', async e => {
      e.stopPropagation()
      
      let targetPath = entry.path
      let isDir = entry.isDir
      let displayName = entry.name
      
      if (entry.name.toLowerCase().endsWith('.lnk')) {
        const resolved = await window.kami.resolveShortcut(entry.path)
        if (resolved) {
          targetPath = resolved.target
          isDir = resolved.isDir
          displayName = targetPath.split('\\').pop().split('/').pop()
        } else {
          return
        }
      }
      
      if (isDir) {
        await discardPendingNewNote()
        activeFolderPath = targetPath; activeBoxId = null; activeNote = null
        notesRootPath = null; notesRootName = null; currentNotesFolder = null
        selectedNotePaths = new Set()
        document.getElementById('notes-box-name').textContent = displayName
        renderBreadcrumb()
        document.getElementById('btn-refresh-icons').style.display = ''
        // 「フォルダ」タブで普通に開いた場合は、お気に入り個別設定（外観・ルール）を反映せずデフォルトを使う
        // 「フォルダ」タブ（普通のフォルダ）は並び順を記憶しない。外観・ルールはアプリ全体設定。
        await loadActiveConfigFromDefault()
        await applyFolderSettings(targetPath, false)
        const pn = document.getElementById('pane-notes')
        pn.style.width = pn.style.minWidth = pn.style.maxWidth = notesWidth + 'px'
        await loadNotes(targetPath)
        showEditorPlaceholder()
        window.kami.notifyFolderChanged(getCurrentFolderPath())
        saveLastState()
        document.querySelectorAll('.tree-item').forEach(el => el.classList.remove('active'))
        row.classList.add('active')
        if (!expanded) {
          expanded = true; toggle.textContent = '▼'; childContainer.style.display = ''
          if (childContainer.children.length === 0) await appendTreeItems(childContainer, targetPath, depth + 1)
        } else { expanded = false; toggle.textContent = '▶'; childContainer.style.display = 'none' }
      } else {
        await discardPendingNewNote()
        const note = { name: displayName, path: targetPath }
        await selectNote(note)
        document.querySelectorAll('.tree-item').forEach(el => el.classList.remove('active'))
        row.classList.add('active')
      }
    })
    container.appendChild(itemWrap)
  })
  updateIcons()
}

// ===== 新規ファイル =====
// ディスクには書き込まず、仮想の新規ノートを用意する（入力があって初めて保存される）
async function createNewNote(folderPath) {
  const now = new Date()
  const untitledName = makeUntitledName(now)
  const name = untitledName + '.txt'
  const sep = (folderPath.includes('/') && !folderPath.includes('\\')) ? '/' : '\\'
  const notePath = folderPath.replace(/[\\\/]+$/, '') + sep + name
  pendingNewNote = { path: notePath, name, folderPath, untitledName, birthtime: now.getTime() }
  await loadNotes(folderPath)
  await selectNote({ name, displayName: name, path: notePath, mtime: now.getTime(), untitledName, birthtime: now.getTime() }, true)
}

// 仮想新規ノートに「内容」があるか（本文あり or 1行目にタイトルを入力した）
function pendingHasContent() {
  if (!pendingNewNote || !cmInstance || !activeNote || activeNote.path !== pendingNewNote.path) return false
  const lines = cmInstance.getValue().split('\n')
  const body = lines.slice(1).join('\n')
  return body.trim() !== '' || lines[0].trim() !== ''
}

// 仮想新規ノートを後始末する。内容があれば保存し、なければ何も書かずに破棄する
async function discardPendingNewNote() {
  if (!pendingNewNote) return
  const p = pendingNewNote
  if (cmInstance && activeNote && activeNote.path === p.path && pendingHasContent()) {
    const lines = cmInstance.getValue().split('\n')
    const body = lines.slice(1).join('\n')
    const newName = computeTitleName(lines[0], p.untitledName, p.name)
    try { await window.kami.saveAndRenameNote(p.path, newName, body) } catch (e) {}
    // 自由配列のときは、保存した新規ファイルを並びの一番上にする
    if (currentSort === 'custom') {
      const rest = (customOrder[p.folderPath] || []).filter(n => n !== newName)
      customOrder[p.folderPath] = [newName, ...rest]
      await persistFolderSetting(p.folderPath, { customOrder: customOrder[p.folderPath] })
    }
  }
  // 念のため、過去に作られた空ファイルが残っていれば削除
  else {
    try { if (await window.kami.noteExists(p.path)) { const c = await window.kami.readNote(p.path); if (c.trim() === '') await window.kami.deleteNote(p.path) } } catch (e) {}
  }
  pendingNewNote = null
}

// ===== ノート =====
function getCurrentFolderPath() {
  if (currentNotesFolder) return currentNotesFolder
  if (activeBoxId) return boxes.find(b => b.id === activeBoxId)?.path
  return activeFolderPath
}

// お気に入り起点からの相対パスを階層配列にする
function relSegments(root, cur) {
  if (!root || !cur) return []
  const r = root.replace(/[\\\/]+$/, '')
  if (cur.toLowerCase() === r.toLowerCase()) return []
  if (cur.toLowerCase().startsWith(r.toLowerCase())) {
    return cur.slice(r.length).replace(/^[\\\/]+/, '').split(/[\\\/]+/).filter(Boolean)
  }
  return [cur.split(/[\\\/]/).pop()]
}

function renderBreadcrumb() {
  const el = document.getElementById('notes-breadcrumb')
  const nameEl = document.getElementById('notes-box-name')
  if (!notesRootPath || !currentNotesFolder) {
    el.style.display = 'none'; el.innerHTML = ''
    nameEl.style.display = ''
    return
  }
  nameEl.style.display = 'none'
  el.style.display = ''
  el.innerHTML = ''
  const parts = [{ name: notesRootName, path: notesRootPath }]
  let acc = notesRootPath.replace(/[\\\/]+$/, '')
  relSegments(notesRootPath, currentNotesFolder).forEach(seg => {
    acc = acc + '\\' + seg
    parts.push({ name: seg, path: acc })
  })
  // 階層が下になるほど下＆右にずらして縦に表示する
  parts.forEach((p, i) => {
    const line = document.createElement('div'); line.className = 'bc-line'
    line.style.paddingLeft = (i * 14) + 'px'
    if (i > 0) { const pre = document.createElement('span'); pre.className = 'bc-pre'; pre.textContent = '└' ; line.appendChild(pre) }
    const a = document.createElement('span')
    a.className = 'bc-item' + (i === parts.length - 1 ? ' current' : '')
    a.textContent = p.name
    if (i < parts.length - 1) {
      a.addEventListener('click', () => navigateToFolder(p.path))
      // 中ペインのファイルをパンくずの上位フォルダへドラッグ＆ドロップで移動できるようにする
      // （現在のフォルダ自体＝一番下の項目はドロップ先にしない）
      a.addEventListener('dragover', e => { if (draggedNote) { e.preventDefault(); a.classList.add('drop-target') } })
      a.addEventListener('dragleave', () => a.classList.remove('drop-target'))
      a.addEventListener('drop', async e => {
        a.classList.remove('drop-target')
        if (!draggedNote) return
        e.preventDefault()
        await moveSelectedToFolder(p.path)
      })
    }
    line.appendChild(a)
    el.appendChild(line)
  })
}

// 中ペインで指定フォルダの内容を表示する（お気に入り階層ナビ）
async function navigateToFolder(folderPath, createNew) {
  await discardPendingNewNote()
  currentNotesFolder = folderPath
  activeNote = null
  selectedNotePaths = new Set()
  await loadActiveConfigFromDefault()
  await applyFolderSettings(folderPath, inFavoriteMode())
  document.getElementById('btn-refresh-icons').style.display = ''
  renderBreadcrumb()
  await loadNotes(folderPath)
  window.kami.notifyFolderChanged(folderPath)
  saveLastState()
  // フォルダを開いたら（お気に入りでもサブフォルダでも）新規ファイル（仮）を用意する
  await createNewNote(folderPath)
}

// ===== 起動時の選択状態の記憶・復元 =====
function saveLastState() {
  if (restoringState) return
  let st = null
  if (notesRootPath && activeBoxId) {
    st = { kind: 'box', boxId: activeBoxId, rootPath: notesRootPath, rootName: notesRootName, folderPath: currentNotesFolder }
  } else if (treeRootPath && activeFolderPath) {
    st = { kind: 'tree', treeRoot: treeRootPath, folderPath: activeFolderPath }
  }
  appSettings.lastState = st
  window.kami.saveSettings(appSettings)
}

async function restoreLastState() {
  const st = appSettings.lastState
  if (!st) return
  restoringState = true
  try {
    if (st.kind === 'box') {
      const box = boxes.find(b => b.id === st.boxId) || boxes.find(b => b.path === st.rootPath)
      if (box) {
        activeBoxId = box.id; activeFolderPath = null
        renderBoxes()
        notesRootPath = box.path; notesRootName = box.name
        const pn = document.getElementById('pane-notes')
        pn.style.width = pn.style.minWidth = pn.style.maxWidth = notesWidth + 'px'
        const target = (st.folderPath && await window.kami.noteExists(st.folderPath)) ? st.folderPath : box.path
        await navigateToFolder(target)
      }
    } else if (st.kind === 'tree' && st.treeRoot && await window.kami.noteExists(st.treeRoot)) {
      document.querySelectorAll('.left-tab').forEach(t => t.classList.toggle('active', t.dataset.ltab === 'tree'))
      document.querySelectorAll('.left-tab-content').forEach(c => c.classList.remove('active'))
      document.getElementById('ltab-tree').classList.add('active')
      treeRootPath = st.treeRoot
      document.getElementById('tree-root-name').textContent = st.treeRoot.split('\\').pop() || st.treeRoot
      const wrap = document.getElementById('tree-wrap'); wrap.innerHTML = ''
      await appendTreeItems(wrap, st.treeRoot, 0)
      if (st.folderPath && await window.kami.noteExists(st.folderPath)) {
        activeFolderPath = st.folderPath; activeBoxId = null
        notesRootPath = null; notesRootName = null; currentNotesFolder = null
        document.getElementById('notes-box-name').textContent = st.folderPath.split('\\').pop() || st.folderPath
        renderBreadcrumb()
        document.getElementById('btn-refresh-icons').style.display = ''
        await loadActiveConfigFromDefault()
        await applyFolderSettings(st.folderPath, false)
        const pn = document.getElementById('pane-notes')
        pn.style.width = pn.style.minWidth = pn.style.maxWidth = notesWidth + 'px'
        await loadNotes(st.folderPath)
        showEditorPlaceholder()
      }
    }
  } catch (e) {} finally { restoringState = false }
}

async function loadNotes(folderPath) {
  const order = currentSort === 'custom' ? (customOrder[folderPath] || []) : []
  const notes = await window.kami.listNotes(folderPath, currentSort, order, currentSortDir)
  // 未保存の新規ノートは中ペインに表示しない（保存が確定してから一覧に出る）
  let dirs = []
  if (notesRootPath) {
    // お気に入り階層ナビ中はサブフォルダも表示する
    const entries = await window.kami.listFolder(folderPath)
    dirs = entries.filter(e => e.isDir)
  }
  renderNoteList(notes, folderPath, dirs)
  // 定期更新の署名をここで合わせておく。これをしないと、フォルダを開いた直後に
  // refreshNotesPane が「変化あり」と誤判定して再描画＆アイコン再取得し、
  // 数秒後にレイアウトがガクッと変わって見えてしまう。
  lastNotesSig = JSON.stringify(notes.map(n => [n.name, n.mtime])) + '|' + dirs.map(d => d.name).join('\n')
}

function renderNoteList(notes, folderPath, dirs) {
  const list = document.getElementById('notes-list')
  dirs = dirs || []
  if (notes.length === 0 && dirs.length === 0) { list.innerHTML = '<div class="notes-empty">ファイルがありません</div>'; return }
  list.innerHTML = ''
  const fs = appSettings.notesFontSize || '13px'
  const lh = appSettings.notesLineHeight || '1.5'
  const noteColor = appSettings.notesColor || '#333333'
  const isCustom = currentSort === 'custom'

  // フォルダとファイルを1つの並びに統合する。
  // 自由配列のときは保存済みの順番（フォルダ名も含む）に従い、フォルダもファイルも並べ替え対象にする。
  const folderItems = dirs.map(d => ({ name: d.name, path: d.path, isDir: true }))
  const fileItems   = notes.map(n => ({ name: n.name, path: n.path, isDir: false, note: n }))
  let items
  if (isCustom) {
    const saved = customOrder[folderPath] || []
    if (saved.length) {
      const om = {}; saved.forEach((nm, i) => { om[nm] = i })
      items = [...folderItems, ...fileItems].sort((a, b) => {
        const ai = om[a.name] !== undefined ? om[a.name] : 9999
        const bi = om[b.name] !== undefined ? om[b.name] : 9999
        if (ai !== bi) return ai - bi
        // 未保存（新規）はフォルダを先に
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        return 0
      })
    } else {
      // 初期状態はフォルダ→ファイル（ファイルは listNotes 側で更新順）
      items = [...folderItems, ...fileItems]
    }
  } else {
    items = [...folderItems, ...fileItems]
  }

  items.forEach((item, idx) => {
    const div = document.createElement('div')
    div.dataset.itemName = item.name

    if (item.isDir) {
      div.className = 'note-item note-folder'
      div.style.fontSize = fs; div.style.lineHeight = lh; div.style.color = noteColor
      const ns = document.createElement('span')
      ns.className = 'note-name'
      ns.innerHTML = `<span class="note-icon" data-icon-path="${item.path}" data-icon-isdir="true">📁</span> ` + esc(item.name)
      applyCategoryStyle(ns, getFolderCategories(folderPath)[item.name])
      div.appendChild(ns)
      div.addEventListener('click', () => navigateToFolder(item.path))
      div.addEventListener('contextmenu', async e => {
        e.preventDefault()
        const curCat = getFolderCategories(folderPath)[item.name]
        const result = await window.kami.noteContextMenu(item.path, { isDir: true, categories: getCategories(), currentCat: curCat })
        if (!result) return
        await handleNoteMenuAction(result, item.name, true)
      })
    } else {
      const note = item.note
      const isNew = pendingNewNote && note.path === pendingNewNote.path
      div.className = 'note-item' + (activeNote && note.path === activeNote.path ? ' active' : '') + (isNew ? ' is-new' : '')
      div.style.fontSize = fs; div.style.lineHeight = lh
      if (!isNew) div.style.color = noteColor
      div.dataset.notePath = note.path; div.dataset.noteName = note.name; div.dataset.idx = idx

      const nameSpan = document.createElement('span')
      nameSpan.className = 'note-name'
      nameSpan.innerHTML = `<span class="note-icon" data-icon-path="${note.path}" data-icon-isdir="false">📄</span> ` + esc(note.name)
      applyCategoryStyle(nameSpan, getFolderCategories(folderPath)[note.name])
      if (selectedNotePaths.has(note.path)) div.classList.add('selected')
      div.appendChild(nameSpan)

      div.addEventListener('click', async (e) => {
        // Shift＋クリック：範囲選択（エディタの表示は最初に選んだファイルのまま）
        if (e.shiftKey && activeNote && selectNoteRange(activeNote.path, note.path)) {
          if (window.getSelection) window.getSelection().removeAllRanges()
          return
        }
        // Ctrl＋クリック：個別に選択をトグル（エディタの表示はそのまま）
        if (e.ctrlKey || e.metaKey) {
          if (selectedNotePaths.has(note.path)) selectedNotePaths.delete(note.path)
          else selectedNotePaths.add(note.path)
          updateSelectionVisual()
          return
        }
        // 通常クリック：単一選択＋エディタ表示
        if (pendingNewNote && note.path !== pendingNewNote.path) {
          await discardPendingNewNote()
          await loadNotes(folderPath)
        }
        await selectNote(note)
      })

      div.addEventListener('contextmenu', async e => {
        e.preventDefault()
        const folderPath2 = getCurrentFolderPath()
        const curCat = folderPath2 ? getFolderCategories(folderPath2)[note.name] : undefined
        const result = await window.kami.noteContextMenu(note.path, { isDir: false, categories: getCategories(), currentCat: curCat })
        if (!result) return
        await handleNoteMenuAction(result, note.name, false)
      })
      // .bat/.py/.exe など実行可能なファイルは、ダブルクリックで（編集ではなく）実行する
      if (isExecutableNote(note.name)) {
        div.addEventListener('dblclick', async e => {
          e.preventDefault()
          const r = await window.kami.openPath(note.path)
          if (r && !r.success && r.error) alert('実行できませんでした: ' + r.error)
        })
      }
    }

    setupItemDrag(div, item, idx, list)
    setupItemDrop(div, item, idx, folderPath, list, isCustom)
    list.appendChild(div)
  })
  updateIcons()
}

// 分類に応じてファイル名のスタイルを適用
function applyCategoryStyle(el, catId) {
  el.style.fontFamily = ''; el.style.color = ''; el.style.fontWeight = ''; el.style.fontStyle = ''
  if (!catId) return
  const cat = getCategories().find(c => c.id === catId)
  if (!cat) return
  if (cat.font)  el.style.fontFamily = cat.font
  if (cat.color) el.style.color = cat.color
  if (cat.bold)   el.style.fontWeight = '600'
  if (cat.italic) el.style.fontStyle = 'italic'
}

async function setNoteCategory(folderPath, fileName, categoryId) {
  const map = fileCategories[folderPath] || (fileCategories[folderPath] = {})
  map[fileName] = categoryId
  await persistFolderSetting(folderPath, { fileCategories: map })
  await loadNotes(folderPath)
}

// 中ペインのファイルを別フォルダへ移動する
async function moveNoteToFolder(srcPath, destFolder) {
  const result = await window.kami.moveNote(srcPath, destFolder)
  if (!result || !result.success) return false
  const srcFolder = getCurrentFolderPath()
  // 分類割り当てを移動先に引き継ぐ
  const srcMap = srcFolder ? getFolderCategories(srcFolder) : {}
  const cat = srcMap[result.oldName]
  if (cat) {
    delete srcMap[result.oldName]
    if (srcFolder) await persistFolderSetting(srcFolder, { fileCategories: srcMap })
    const destMap = (await getFolderSettings(destFolder)).fileCategories || fileCategories[destFolder] || {}
    destMap[result.name] = cat
    await persistFolderSetting(destFolder, { fileCategories: destMap })
    if (fileCategories[destFolder]) fileCategories[destFolder][result.name] = cat
  }
  if (activeNote && activeNote.path === srcPath) { activeNote = null; showEditorPlaceholder() }
  if (pendingNewNote && pendingNewNote.path === srcPath) pendingNewNote = null
  if (srcFolder) await loadNotes(srcFolder)
  return true
}

// ドラッグ中のファイル群（複数選択に含まれていればまとめて）
function draggedNotePaths() {
  if (draggedNote && selectedNotePaths.has(draggedNote.path) && selectedNotePaths.size > 1) return Array.from(selectedNotePaths)
  return draggedNote ? [draggedNote.path] : []
}
async function moveSelectedToFolder(destFolder) {
  const paths = draggedNotePaths()
  draggedNote = null
  for (const p of paths) await moveNoteToFolder(p, destFolder)
  selectedNotePaths = new Set()
}

// ===== 入力モーダル（prompt 代替） =====
let inputResolve = null
function promptInput(title, label, defaultVal) {
  return new Promise(resolve => {
    inputResolve = resolve
    document.getElementById('input-modal-title').textContent = title
    document.getElementById('input-modal-label').textContent = label
    const field = document.getElementById('input-modal-field')
    field.value = defaultVal || ''
    openModal('input')
    // alert やモーダル操作の後はウィンドウのキーボードフォーカスが外れていることがあるので、
    // 先にウィンドウを再フォーカスしてから入力欄へフォーカスする（でないと文字が打てない）。
    window.kami.focusWindow()
    setTimeout(() => { window.kami.focusWindow(); field.focus(); field.select() }, 30)
  })
}
function closeInput(val) {
  closeModal('input')
  const r = inputResolve; inputResolve = null
  if (r) r(val)
}
document.getElementById('btn-close-input').addEventListener('click', () => closeInput(null))
document.getElementById('btn-cancel-input').addEventListener('click', () => closeInput(null))
document.getElementById('btn-ok-input').addEventListener('click', () => closeInput(document.getElementById('input-modal-field').value))
document.getElementById('input-modal-field').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); closeInput(e.target.value) }
  else if (e.key === 'Escape') { e.preventDefault(); closeInput(null) }
})

// ===== 確認モーダル（window.confirm 代替。ブロッキングだとフォーカスを奪うため使わない） =====
let confirmResolve = null
function confirmModal(message, title) {
  return new Promise(resolve => {
    confirmResolve = resolve
    document.getElementById('confirm-modal-title').textContent = title || '確認'
    document.getElementById('confirm-modal-message').textContent = message
    openModal('confirm')
    window.kami.focusWindow()
    setTimeout(() => { window.kami.focusWindow(); const b = document.getElementById('btn-ok-confirm'); if (b) b.focus() }, 30)
  })
}
function closeConfirm(val) {
  closeModal('confirm')
  const r = confirmResolve; confirmResolve = null
  if (r) r(val)
}
document.getElementById('btn-close-confirm').addEventListener('click', () => closeConfirm(false))
document.getElementById('btn-cancel-confirm').addEventListener('click', () => closeConfirm(false))
document.getElementById('btn-ok-confirm').addEventListener('click', () => closeConfirm(true))
document.getElementById('modal-confirm').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); closeConfirm(true) }
  else if (e.key === 'Escape') { e.preventDefault(); closeConfirm(false) }
})

// 新規ファイル作成（Ctrl+N）
async function triggerNewNote() {
  const fp = getCurrentFolderPath()
  if (!fp) return
  await discardPendingNewNote()
  await createNewNote(fp)
}

// 右クリックメニューの結果を処理する（ファイル・フォルダ共通）
async function handleNoteMenuAction(result, name, isDir) {
  const fp = getCurrentFolderPath()
  if (result.action === 'open') {
    if (result.isDir) await navigateToFolder(result.filePath)
    else { const r = await window.kami.openPath(result.filePath); if (r && !r.success && r.error) alert('開けませんでした: ' + r.error) }
  } else if (result.action === 'copy') {
    const ok = await window.kami.copyFileToClipboard(result.filePath)
    if (!ok) alert('クリップボードへのコピーに失敗しました')
  } else if (result.action === 'delete') {
    if (!await confirmModal((isDir ? 'フォルダ' : 'ファイル') + '「' + name + '」をごみ箱に移動しますか？', '削除')) return
    const ok = await window.kami.trashPath(result.filePath)
    if (!ok) { alert('削除できませんでした'); return }
    if (pendingNewNote && pendingNewNote.path === result.filePath) pendingNewNote = null
    if (activeNote && activeNote.path === result.filePath) { activeNote = null; showEditorPlaceholder() }
    if (fp) await loadNotes(fp)
  } else if (result.action === 'rename') {
    const nn = await promptInput('名前の変更', '新しい名前', name)
    if (nn === null) return
    const trimmed = nn.trim()
    if (!trimmed || trimmed === name) return
    const r = await window.kami.renamePath(result.filePath, trimmed)
    if (!r || !r.success) { alert('名前を変更できませんでした: ' + ((r && r.error) || '')); return }
    if (!isDir && fp) {
      const map = fileCategories[fp]
      if (map && map[name]) {
        map[r.name] = map[name]; delete map[name]
        await persistFolderSetting(fp, { fileCategories: map })
      }
    }
    if (!isDir && activeNote && activeNote.path === result.filePath) {
      activeNote.path = r.path; activeNote.name = r.name
      if (cmInstance) {
        const body = cmInstance.getValue().split('\n').slice(1).join('\n')
        showEditor(displayNameFromFileName(r.name) + '\n' + body)
      }
    }
    if (fp) await loadNotes(fp)
  } else if (result.action === 'newFolder') {
    if (!fp) return
    const nn = await promptInput('フォルダの新規作成', 'フォルダ名', '新しいフォルダー')
    if (nn === null) return
    const r = await window.kami.createFolder(fp, nn.trim() || '新しいフォルダー')
    if (r && r.success) { if (fp) await loadNotes(fp) }
    else alert('作成できませんでした: ' + ((r && r.error) || ''))
  } else if (result.action === 'setCategory') {
    if (!fp) return
    // 複数ファイルを選択した状態で、選択中のファイルを右クリックして分類を変えたときは、
    // 選択した全ファイルの分類をまとめて変更する。
    if (!isDir && selectedNotePaths.size > 1 && selectedNotePaths.has(result.filePath)) {
      const map = fileCategories[fp] || (fileCategories[fp] = {})
      for (const p of selectedNotePaths) {
        const fileName = p.split(/[\\/]/).pop()
        if (fileName) map[fileName] = result.categoryId
      }
      await persistFolderSetting(fp, { fileCategories: map })
      await loadNotes(fp)
    } else {
      await setNoteCategory(fp, name, result.categoryId)
    }
  }
}

// 中ペインのファイルをドラッグ中は、どこでも「移動」カーソルにして
// 「ドロップ不可(⊘)」カーソルが頻繁に出るのを防ぐ（実際の移動は有効な場所のみ）
document.addEventListener('dragover', e => {
  if (draggedNote) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'move' }
})

// Ctrl+N（エディタ非フォーカス時のフォールバック）
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'n' || e.key === 'N')) {
    const ae = document.activeElement
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT' || ae.tagName === 'TEXTAREA')) return
    if (document.querySelector('.modal-overlay.open')) return
    if (cmInstance && cmInstance.view.hasFocus) return
    e.preventDefault()
    triggerNewNote()
  }
})

// 複数選択の見た目を反映する
function updateSelectionVisual() {
  document.querySelectorAll('.notes-list .note-item:not(.note-folder)').forEach(el => {
    el.classList.toggle('selected', selectedNotePaths.has(el.dataset.notePath))
  })
}
// アンカーからターゲットまでの範囲を選択（中ペインの並び順に従う）。成功したら true
function selectNoteRange(anchorPath, targetPath) {
  const items = Array.from(document.querySelectorAll('.notes-list .note-item:not(.note-folder)'))
  const paths = items.map(el => el.dataset.notePath)
  let a = paths.indexOf(anchorPath), b = paths.indexOf(targetPath)
  if (a === -1 || b === -1) return false
  if (a > b) { const t = a; a = b; b = t }
  selectedNotePaths = new Set(paths.slice(a, b + 1))
  updateSelectionVisual()
  return true
}

async function selectNote(note, isNew) {
  // 予約中の保存があれば、ファイルを切り替える前に確定させる
  await flushPendingSave()
  // (無題…) のプレースホルダ用に作成日時と無題名を決める
  let untitledName, birthtime
  if (note.untitledName) {
    untitledName = note.untitledName; birthtime = note.birthtime
  } else {
    birthtime = await window.kami.noteBirthtime(note.path)
    untitledName = isUntitledName(note.name) ? note.name.replace(/\.txt$/i, '') : makeUntitledName(new Date(birthtime))
  }
  activeNote = { ...note, isNew: isNew || false, untitledName, birthtime }
  selectedNotePaths = new Set([note.path])
  document.querySelectorAll('.note-item').forEach(el => el.classList.toggle('active', el.dataset.notePath === note.path))
  updateSelectionVisual()

  // 新規ノート・(無題…) ファイルは1行目を空にして、ゴーストで (無題…) を表示する
  let docContent
  if (isNew) {
    docContent = ''
  } else {
    const body = await window.kami.readNote(note.path)
    const titleText = isUntitledName(note.name) ? '' : displayNameFromFileName(note.name)
    docContent = titleText + '\n' + body
  }
  showEditor(docContent)
}

document.getElementById('btn-refresh-icons').addEventListener('click', async () => {
  await refreshFolderIcons()
})

const SORT_LABELS = { mtime: '更新順', name: '名前順', custom: '自由' }
function defaultSortDir(sort) { return sort === 'mtime' ? 'desc' : 'asc' }
function setSortTabs(sort, dir) {
  document.querySelectorAll('.sort-tab').forEach(t => {
    const s = t.dataset.sort
    t.classList.toggle('active', s === sort)
    let label = SORT_LABELS[s] || s
    if (s === sort && s !== 'custom') label += dir === 'asc' ? ' ▲' : ' ▼'
    t.textContent = label
  })
}

document.querySelectorAll('.sort-tab').forEach(tab => {
  tab.addEventListener('click', async () => {
    const s = tab.dataset.sort
    if (s === currentSort && s !== 'custom') {
      // 同じタブを再クリックで昇順／降順を切り替え
      currentSortDir = currentSortDir === 'asc' ? 'desc' : 'asc'
    } else {
      currentSort = s
      currentSortDir = defaultSortDir(s)
    }
    setSortTabs(currentSort, currentSortDir)
    const fp = getCurrentFolderPath()
    if (fp) {
      await persistFolderSetting(fp, { sort: currentSort, sortDir: currentSortDir })
      await loadNotes(fp)
    }
  })
})

// ===== エディタ =====
// 2色の中間色を返す（未確定ファイル名の薄い色に使う）
function midColor(a, b) {
  const parse = h => {
    h = h.replace('#', '')
    if (h.length === 3) h = h.split('').map(c => c + c).join('')
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  try {
    const x = parse(a), y = parse(b)
    const m = x.map((v, i) => Math.round((v + y[i]) / 2))
    return '#' + m.map(v => v.toString(16).padStart(2, '0')).join('')
  } catch (e) { return a }
}
// 新規・本文未入力のときだけ1行目（ファイル名）を薄くする
function updateFirstLineFaint(wrap, content) {
  if (!wrap) return
  const body = content.split('\n').slice(1).join('\n')
  const faint = !!(activeNote && activeNote.isNew && body.trim() === '')
  wrap.classList.toggle('first-line-faint', faint)
}

function showEditorPlaceholder() {
  if (cmInstance2) { cmInstance2.view.destroy(); cmInstance2 = null }
  splitActive = false
  if (cmInstance) { cmInstance.view.destroy(); cmInstance = null }
  const pane = document.getElementById('pane-editor')
  const ap = activeConfig.appearance || {}
  pane.style.background = ap.bg || '#b8b4ac'
  document.getElementById('editor-content').innerHTML = '<div class="editor-placeholder">ファイルを選んでください</div>'
  document.getElementById('editor-search-box').classList.remove('open')
}

// 分割ビュー（2つ目のエディタ）。primary=cmInstance（上）, secondary=cmInstance2（下）
let cmInstance2 = null
let splitActive = false
// 分割中の「最新の内容」。上下どちらを編集しても、変更のたびにここへ反映する。
// 上下2画面はリアルタイムには同期させず（同時編集のOT同期は壊れやすく、実際に
// 「切り取ったはずのテキストが消える」不具合の原因になっていた）、
// 代わりに「フォーカスが移った画面だけ、最新の内容に追いつかせる」方式にする。
// これなら編集した側は必ずそのまま保存され、もう片方は次にクリックした瞬間に最新化される。
let splitDocText = ''

// 上下どちらかの編集内容を確定させる（保存予約・タイトル更新・最新内容の記録を1箇所に集約）
function handleEditorTextChange(text) {
  splitDocText = text
  if (activeNote) {
    const lines = text.split('\n')
    const firstLine = lines[0]
    const tempName = computeTitleName(firstLine, activeNote.untitledName, activeNote.name)
    const itemEl = document.querySelector(`.note-item[data-note-path="${activeNote.path}"]`)
    if (itemEl) {
      const nameSpan = itemEl.querySelector('.note-name')
      if (nameSpan) {
        const iconSpan = nameSpan.querySelector('.note-icon')
        if (iconSpan) {
          nameSpan.innerHTML = ''
          nameSpan.appendChild(iconSpan)
          nameSpan.appendChild(document.createTextNode(' ' + tempName))
        } else {
          nameSpan.textContent = tempName
        }
      }
    }
    const fileNameDisplay = document.querySelector('.file-name-display')
    if (fileNameDisplay) fileNameDisplay.textContent = tempName
  }
  scheduleSave(text)
}

// 分割中、フォーカスが入った画面が古い内容のままなら最新内容に追いつかせる。
// カーソル位置は文字数でできるだけ保つ（内容が変わっていれば文書長でクランプ）。
function syncSplitPaneIfStale(inst) {
  if (!inst || !splitActive) return
  if (inst.getValue() === splitDocText) return
  const pos = Math.min(inst.view.state.selection.main.head, splitDocText.length)
  inst.setValue(splitDocText)
  inst.view.dispatch({ selection: { anchor: pos, head: pos } })
}

// エディタの1行目（ファイル名表示行）で右クリックしたときだけ、分類メニューを
// 切り取り/コピー等より上に出す独自メニューを表示する。それ以外の行は通常の編集メニューに任せる。
function attachLine1ContextMenu(wrapEl, getInst) {
  wrapEl.addEventListener('contextmenu', async e => {
    const inst = getInst()
    if (!inst) return
    const pos = inst.view.posAtCoords({ x: e.clientX, y: e.clientY })
    if (pos == null) return
    if (inst.view.state.doc.lineAt(pos).number !== 1) return
    e.preventDefault()
    const fp = getCurrentFolderPath()
    const curCat = (activeNote && fp) ? getFolderCategories(fp)[activeNote.name] : undefined
    const result = await window.kami.editorLineMenu({ categories: getCategories(), currentCat: curCat })
    if (result && result.action === 'setCategory' && activeNote && fp) {
      await setNoteCategory(fp, activeNote.name, result.categoryId)
    }
  })
}

function showEditor(content) {
  if (cmInstance2) { cmInstance2.view.destroy(); cmInstance2 = null }
  if (cmInstance) { cmInstance.view.destroy(); cmInstance = null }
  splitActive = false
  const pane = document.getElementById('pane-editor')
  const ap = activeConfig.appearance || {}
  pane.style.background = ap.bg || '#b8b4ac'
  // 下部のステータスバー（ファイル名・保存済み）は廃止。検索バーはこの下部に出す。
  document.getElementById('editor-search-box').classList.remove('open')
  // 検索ハイライトの点滅タイマーを止め、状態を初期化する（前のノートの検索を持ち越さない）
  if (blinkRafId) { cancelAnimationFrame(blinkRafId); blinkRafId = null }
  blinkOn = true; blinkStart = 0; blinkQuery = ''; searchMatches = []; searchMatchIdx = -1; quickSearchActive = false
  splitDocText = content
  document.getElementById('editor-content').innerHTML =
    '<div class="cm-editor-wrap" id="cm-editor-wrap"></div>' +
    '<div class="cm-editor-wrap" id="cm-editor-wrap2" style="display:none; border-top:2px solid #a8a49c;"></div>'

  const wrap = document.getElementById('cm-editor-wrap')
  cmInstance = window.createKamiEditor({
    parent: wrap,
    initialDoc: content,
    blockRules: getBlockRules(),
    hlRules: getHlRules(),
    appearance: ap,
    showEditChars: appSettings.showEditChars !== false,
    wrapShortcuts: getWrapShortcutsForEditor(),
    deleteShortcuts: getDeleteShortcutsForEditor(),
    scrollLines: appSettings.editorScrollLines || '',
    splitToggleKey: toCmKey(getSplitToggleKey()),
    splitMoveKey:   toCmKey(getSplitMoveKey()),
    searchKey:      toCmKey(getSearchKey()),
    onSearchKey:    searchSelectionNoBox,
    onSplitToggle:  () => toggleSplit(),
    onSplitMove:    () => moveSplitFocus(),
    untitledPlaceholder: activeNote ? activeNote.untitledName : '',
    onCtrlN: () => triggerNewNote(),
    onFocusChange: focused => { onEditorFocusChange(focused); if (focused) syncSplitPaneIfStale(cmInstance) },
    onSelectionChange: stopSearchBlink,
    onChange: handleEditorTextChange,
    onCtrlF: openSearchFromEditor,
    onEscape: () => { if (document.getElementById('editor-search-box').classList.contains('open')) closeEditorSearch(); else clearQuickSearch() },
  })
  attachLine1ContextMenu(wrap, () => cmInstance)

  if (activeNote && activeNote.isNew) {
    // 新規エディタにウィンドウ＋エディタの両方のフォーカスを確実に当てる
    // （これが無いと Ctrl+V の貼り付けが表示中のエディタに入らないことがある）
    window.kami.focusWindow()
    cmInstance.focus()
    setTimeout(() => { window.kami.focusWindow(); cmInstance && cmInstance.focus() }, 50)
  }
}

// エディタの2分割を切り替える（同じ文書を上下2画面で編集。スクロール・カーソルは独立）
function toggleSplit() {
  if (!cmInstance) return
  const wrap2 = document.getElementById('cm-editor-wrap2')
  if (!wrap2) return
  if (!splitActive) {
    const ap = activeConfig.appearance || {}
    // 分割直前にエディタ下部に表示されていた位置を、分割後の下ウィンドウの先頭に来るようにする
    // （見た目としては分割線が1本入っただけで、表示内容自体は連続しているように見せる）
    const preSplitScrollTop = cmInstance.view.scrollDOM.scrollTop
    wrap2.style.display = ''
    cmInstance2 = window.createKamiEditor({
      parent: wrap2,
      initialDoc: cmInstance.getValue(),
      blockRules: getBlockRules(),
      hlRules: getHlRules(),
      appearance: ap,
      showEditChars: appSettings.showEditChars !== false,
      wrapShortcuts: getWrapShortcutsForEditor(),
      deleteShortcuts: getDeleteShortcutsForEditor(),
      scrollLines: appSettings.editorScrollLines || '',
      splitToggleKey: toCmKey(getSplitToggleKey()),
      splitMoveKey:   toCmKey(getSplitMoveKey()),
      searchKey:      toCmKey(getSearchKey()),
      onSearchKey:    searchSelectionNoBox,
      onSplitToggle:  () => toggleSplit(),
      onSplitMove:    () => moveSplitFocus(),
      untitledPlaceholder: activeNote ? activeNote.untitledName : '',
      onCtrlN: () => triggerNewNote(),
      onCtrlF: openSearchFromEditor,
      onEscape: () => { if (document.getElementById('editor-search-box').classList.contains('open')) closeEditorSearch(); else clearQuickSearch() },
      onFocusChange: focused => { onEditorFocusChange(focused); if (focused) syncSplitPaneIfStale(cmInstance2) },
      onSelectionChange: stopSearchBlink,
      onChange: handleEditorTextChange,
    })
    attachLine1ContextMenu(wrap2, () => cmInstance2)
    splitActive = true
    // 上ウィンドウは分割前と同じ表示位置を維持し、下ウィンドウは
    // 「上ウィンドウの表示が今切れた位置」から続けて表示する。
    // ※ clientHeightやgetBoundingClientRectの差分から高さを計算する方式は、
    //   折り返し（line wrapping）の行高さがまだ確定していないタイミングだと数行分ズレるため、
    //   一旦おおよその位置（フラッシュ防止）を入れた上で、次の描画後に
    //   「上ウィンドウの一番下に実際に表示されている文字位置」をposAtCoordsで取得し、
    //   その行の先頭を下ウィンドウの先頭に正確に合わせ直す
    cmInstance.view.scrollDOM.scrollTop = preSplitScrollTop
    const estTop1 = cmInstance.view.scrollDOM.getBoundingClientRect().top
    const estTop2 = cmInstance2.view.scrollDOM.getBoundingClientRect().top
    cmInstance2.view.scrollDOM.scrollTop = preSplitScrollTop + (estTop2 - estTop1)
    cmInstance2.focus()
    requestAnimationFrame(() => {
      if (!cmInstance || !cmInstance2) return
      const rect1 = cmInstance.view.scrollDOM.getBoundingClientRect()
      const pos = cmInstance.view.posAtCoords({ x: rect1.left + 4, y: rect1.bottom - 1 })
      if (pos == null) return
      // scrollDOM.scrollTop を直接書き換えるのではなく、CodeMirverの正規の更新経路
      // （scrollToPos＝EditorView.scrollIntoView）で設定する。
      // 直接書き換えると表示範囲(viewport)の再計算が追いつかず、少しスクロールするまで
      // 下画面に何も描画されない不具合が起きるため
      cmInstance2.scrollToPos(pos, 'start')
    })
  } else {
    // 解除時：カーソルがある画面のスクロール位置・選択を、残る画面（primary）に引き継ぐ
    // ※ scrollTop は「primary が分割解除後の全体サイズになった後」に設定しないと、
    //   レイアウト変化（wrap2を隠して上画面が広がる）で値がずれて画面が動いて見えるため、
    //   先にwrap2を隠してレイアウトを確定させてから選択・スクロール位置を適用する
    // 下画面（pane2）は画面上で上画面の下にあるため、scrollTopをそのままコピーすると
    // 「上画面の高さ分」だけ余計にスクロールしたことになり、カーソルの画面上の位置がずれて
    // 動いたように見える。pane2のスクロール位置から両画面の画面上の開始位置の差（gap）を
    // 引いて補正することで、カーソルが画面上の同じ位置に留まるようにする。
    const wasFocus2 = cmInstance2 && cmInstance2.view.hasFocus
    let sc = null, sel = null
    if (wasFocus2) {
      const top1 = cmInstance.view.scrollDOM.getBoundingClientRect().top
      const top2 = cmInstance2.view.scrollDOM.getBoundingClientRect().top
      sc = cmInstance2.view.scrollDOM.scrollTop - (top2 - top1)
      sel = cmInstance2.view.state.selection
    }
    if (cmInstance2) { cmInstance2.view.destroy(); cmInstance2 = null }
    wrap2.style.display = 'none'; wrap2.innerHTML = ''
    splitActive = false
    // 残る画面（primary）の内容を、最後に編集された内容に必ずそろえる
    // （下画面だけを編集して、一度も上画面に戻らないまま分割解除した場合を含む）
    if (cmInstance.getValue() !== splitDocText) cmInstance.setValue(splitDocText)
    if (sel) cmInstance.view.dispatch({ selection: sel })
    if (sc !== null) {
      const max = cmInstance.view.scrollDOM.scrollHeight - cmInstance.view.scrollDOM.clientHeight
      cmInstance.view.scrollDOM.scrollTop = Math.max(0, Math.min(sc, max))
    }
    cmInstance.focus()
  }
}

// 分割中、上下の画面でカーソル（フォーカス）を移動する
function moveSplitFocus() {
  if (!splitActive || !cmInstance || !cmInstance2) return
  if (cmInstance2.view.hasFocus) cmInstance.focus()
  else cmInstance2.focus()
}

// ===== 検索ウィンドウとの連携 =====
// Ctrl+F：エディタで選択中の1行を検索ワードとして渡す（複数行選択・未選択は空）
function currentEditorSelection() {
  const inst = (cmInstance2 && cmInstance2.view && cmInstance2.view.hasFocus) ? cmInstance2 : cmInstance
  if (!inst || !inst.view) return ''
  const s = inst.view.state.selection.main
  if (s.empty) return ''
  const t = inst.view.state.sliceDoc(s.from, s.to)
  return t.includes('\n') ? '' : t
}
// ===== エディタ内検索ボックス（Ctrl+F） =====
// まずはエディタ右上に検索ボックスを出してファイル内検索。選択テキストがあればそれで検索。
// 「フォルダ内一括検索」ボタンで従来の検索ウィンドウ（フォルダ内全文検索）を開く。
function updateEditorSearchInfo(r) {
  const el = document.getElementById('editor-search-info')
  if (!el) return
  const hasQuery = !!document.getElementById('editor-search-input').value
  if (!r || r.count === 0) el.textContent = hasQuery ? '0 件' : ''
  else el.textContent = r.current + ' / ' + r.count
}
// ヒットした全テキストをエディタ上でハイライト（色は外観設定）。
// 現在ヒット（searchMatchIdx）は「選択範囲の色」と「検索ヒットの色」の間を
// 0.5秒ごとに点滅させる（それ以外のヒットは常に検索ヒットの色）。
let editorFocused = false
let searchUseRegex = false   // Ctrl+F 検索バーの「正規表現」トグル（クイック検索は常に false）
let blinkOn = true           // 点滅の位相：true=選択範囲の色、false=検索ヒットの色
let blinkRafId = null        // 点滅用の requestAnimationFrame ID
let blinkStart = 0           // 点滅を開始した時刻（この時刻からの経過時間で位相を決める）
let blinkQuery = ''          // 点滅の再描画で使う現在のクエリ
let blinkUseRegex = false
// 実際にハイライトをエディタへ送る（点滅の再描画からも呼ぶ）
function renderSearchHighlight() {
  const ap = activeConfig.appearance || {}
  const cur = searchMatches[searchMatchIdx]
  const opts = {
    regex: !!blinkUseRegex,
    bg: ap.searchBg || '#ffd54a', fg: ap.searchColor || '#1a1a18',
    selBg: ap.selBg || '#378ADD', selColor: ap.selColor || '#ffffff',
    // 現在ヒットは点滅：blinkOn のときだけ選択範囲の色、それ以外は他のヒットと同じ検索ヒットの色
    curFrom: (cur && blinkOn) ? cur.from : -1,
  }
  if (cmInstance && cmInstance.setSearchHighlight) cmInstance.setSearchHighlight(blinkQuery, opts)
  if (cmInstance2 && cmInstance2.setSearchHighlight) cmInstance2.setSearchHighlight(blinkQuery, opts)
}
// setInterval(500ms)でトグルする方式だと、バックグラウンドタブでの間引き・再開時などに
// 複数回分まとめて発火して見かけ上の点滅が倍速（0.5秒の間に2回切り替わる）になることがあった。
// 経過時間から位相を毎フレーム計算する方式にすると、何が起きても常に正しい周期に自己補正される。
function blinkTick(now) {
  if (!blinkStart) blinkStart = now
  const phase = Math.floor((now - blinkStart) / 500) % 2 === 0
  if (phase !== blinkOn) { blinkOn = phase; renderSearchHighlight() }
  blinkRafId = requestAnimationFrame(blinkTick)
}
// ハイライトを設定し、現在ヒットの点滅を（再）開始する
function applySearchHighlight(query, useRegex) {
  if (useRegex === undefined) useRegex = searchUseRegex
  blinkQuery = query || ''
  blinkUseRegex = !!useRegex
  if (blinkRafId) { cancelAnimationFrame(blinkRafId); blinkRafId = null }
  blinkOn = true
  blinkStart = 0   // 次のblinkTickで現在時刻を起点に位相をリセットする
  renderSearchHighlight()
  // クエリと現在ヒットがある間だけ点滅させる（0.5秒ごとに選択色↔検索色を入れ替え）
  if (blinkQuery && searchMatches[searchMatchIdx]) {
    blinkRafId = requestAnimationFrame(blinkTick)
  }
  // 検索ボックスが閉じている状態でハイライトが付いている場合（Ctrl+Wのクイック検索、
  // または「ESCで検索を閉じたあとF3で移動」など）は、ボックスなしでEscapeを押したときに
  // ハイライトを消せるようにフラグを立てておく
  const box = document.getElementById('editor-search-box')
  quickSearchActive = !!blinkQuery && !(box && box.classList.contains('open'))
}
// 点滅は「これが選択範囲であり、かつ検索ヒットでもある」ことを示すもの。
// ユーザーがクリックや矢印キーでカーソルを動かすと選択範囲ではなくなるので、
// 点滅を止めて「他のヒットと同じ検索ヒットの色」に固定する（ハイライト自体は消さない）。
function stopSearchBlink() {
  if (!blinkRafId) return
  cancelAnimationFrame(blinkRafId)
  blinkRafId = null
  blinkOn = false
  renderSearchHighlight()
}
function openSearchFromEditor() {
  if (!cmInstance) return
  const box = document.getElementById('editor-search-box')
  const input = document.getElementById('editor-search-input')
  const sel = currentEditorSelection()
  input.value = sel || ''
  box.classList.add('open')
  setTimeout(() => { input.focus(); input.select() }, 0)
  updateEditorSearchInfo(input.value ? doFileQuery(input.value) : null)
  applySearchHighlight(input.value)
}
// 検索ボックスを開かずにハイライトが出ている状態（Ctrl+Wのクイック検索、
// または「ESCで検索ボックスを閉じたあとF3で移動」など）かどうか。
// applySearchHighlight() が呼ばれるたびに自動更新される。
// これが true の間にボックスなしでEscapeを押すと、ハイライトを消せる。
let quickSearchActive = false
function clearQuickSearch() {
  if (!quickSearchActive) return
  quickSearchActive = false
  applySearchHighlight('')
}
function closeEditorSearch() {
  document.getElementById('editor-search-box').classList.remove('open')
  applySearchHighlight('')   // ハイライト解除
  quickSearchActive = false
  if (cmInstance) cmInstance.focus()
}
// Ctrl+W（設定キー）：検索ボックスを出さずに、選択テキストでファイル内検索する。
// 全ヒットをハイライトする（選択中だったテキストの末尾にカーソルを移し、選択は解除する。
// F3/Shift+F3 でそこから次・前のヒットへ移動できる）。選択が無ければ何もしない。
function searchSelectionNoBox() {
  if (!cmInstance) return
  const inst = (cmInstance2 && cmInstance2.view.hasFocus) ? cmInstance2 : cmInstance
  const s = inst.view.state.selection.main
  if (s.empty) return
  const sel = inst.view.state.sliceDoc(s.from, s.to)
  if (sel.includes('\n')) return
  document.getElementById('editor-search-input').value = sel  // F3・件数表示用に内部保持
  const r = doFileQuery(sel, false, { jump: false })   // クイック検索は正規表現を使わない・自動ジャンプもしない
  // 元の選択位置に対応するヒットを探し、そこを「現在ヒット」にしておく（F3で次、Shift+F3で前へ進めるように）
  const matchIdx = searchMatches.findIndex(m => m.from === s.from && m.to === s.to)
  searchMatchIdx = matchIdx
  r.current = matchIdx >= 0 ? matchIdx + 1 : 0
  // カーソルは選択していたテキストの最後の文字の右隣に移動し、選択は解除する
  inst.view.dispatch({ selection: { anchor: s.to, head: s.to }, scrollIntoView: true })
  quickSearchActive = true
  updateEditorSearchInfo(r)
  applySearchHighlight(sel, false)
}
// エディタのフォーカス変化：エディタにカーソルが入ったら現在ヒットも検索色に戻す
function onEditorFocusChange(focused) {
  editorFocused = focused
  const box = document.getElementById('editor-search-box')
  if (box && box.classList.contains('open')) {
    applySearchHighlight(document.getElementById('editor-search-input').value)
  }
}
document.getElementById('editor-search-input').addEventListener('input', e => {
  updateEditorSearchInfo(doFileQuery(e.target.value))
  applySearchHighlight(e.target.value)
})
document.getElementById('editor-search-regex').addEventListener('change', e => {
  searchUseRegex = e.target.checked
  appSettings.searchUseRegex = searchUseRegex
  window.kami.saveSettings(appSettings)
  const q = document.getElementById('editor-search-input').value
  updateEditorSearchInfo(doFileQuery(q))
  applySearchHighlight(q)
})
document.getElementById('editor-search-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); navAndHighlight(e.shiftKey ? 'prev' : 'next') }
  else if (e.key === 'Escape') { e.preventDefault(); closeEditorSearch() }
})
document.getElementById('editor-search-prev').addEventListener('click', () => navAndHighlight('prev'))
document.getElementById('editor-search-next').addEventListener('click', () => navAndHighlight('next'))
document.getElementById('editor-search-close').addEventListener('click', closeEditorSearch)
document.getElementById('editor-search-all').addEventListener('click', () => {
  // 現状のフォルダ内一括検索（別ウィンドウ）を、いまの検索ワードで開く
  window.kami.openSearchWindow(document.getElementById('editor-search-input').value)
})
// F3＝次のヒット / Shift+F3＝前のヒット（エディタ編集中でも効く）
function searchNavigate(dir) {
  if (!cmInstance) return
  const input = document.getElementById('editor-search-input')
  if (!input.value) { openSearchFromEditor(); return }  // 検索ワードが無ければ検索バーを開く
  // ボックスは強制的に開かない（Ctrl+W のボックス無し検索でも F3 で移動できるように）
  if (searchMatches.length === 0) { updateEditorSearchInfo(doFileQuery(input.value)); applySearchHighlight(input.value) }
  else navAndHighlight(dir)
}
// 移動するたびに、現在ヒットの色（選択範囲の色）を付け直す
async function navAndHighlight(dir) {
  updateEditorSearchInfo(await doFileNav(dir))
  applySearchHighlight(document.getElementById('editor-search-input').value)
}
document.addEventListener('keydown', e => {
  if (e.key === 'F3') { e.preventDefault(); searchNavigate(e.shiftKey ? 'prev' : 'next') }
})
let searchMatches = []
let searchMatchIdx = -1

function jumpToMatch(focusEditor) {
  if (!cmInstance || searchMatchIdx < 0) return
  const m = searchMatches[searchMatchIdx]
  // 画面分割中は、カーソルがある方の画面（フォーカスがある画面）で移動する
  const inst = (cmInstance2 && cmInstance2.view.hasFocus) ? cmInstance2 : cmInstance
  if (focusEditor) {
    // F3/Shift+F3 での移動：カーソルをヒットの最後の文字の右隣に置き（選択は作らない）、
    // 検索ボックスではなくテキストエディタにフォーカスを移す。
    // 現在ヒットの位置は点滅ハイライトで示される。
    // scrollIntoView:true（既定）は「画面内に入る最小限」しかスクロールしないため、
    // ヒットが画面の端（上端・下端）に来がちだった。scrollToPos('center')で、
    // 文書の先頭・末尾付近でスクロールしきれない場合を除き、常に画面中央に来るようにする。
    inst.view.dispatch({ selection: { anchor: m.to, head: m.to } })
    inst.scrollToPos(m.from, 'center')
    inst.focus()
  } else {
    // 検索ボックスで入力中：フォーカスは移さず、ヒットを画面内へスクロールするだけ
    inst.scrollToPos(m.from, 'center')
  }
}

// 現在の文書内容に対してマッチ位置を再計算する（編集後もズレないよう、移動の度に呼び直す）
let lastSearchQuery = ''
let lastSearchUseRegex = false
// 「次のファイルを検索しますか？」で一度「はい」を選んだら、同じ検索語のまま
// 次にファイルの端に達したときは確認せずに続けて検索する（検索語が変わるとリセットされる）
let crossFileConfirmed = false
function rebuildSearchMatches(query, useRegex) {
  const matches = []
  if (!query || !cmInstance) return matches
  const text = cmInstance.getValue()
  if (useRegex) {
    let re
    try { re = new RegExp(query, 'gi') } catch (e) { return matches }
    let m
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue }  // 空マッチで無限ループ防止
      matches.push({ from: m.index, to: m.index + m[0].length })
    }
  } else {
    const q = query.toLowerCase()
    const lower = text.toLowerCase()
    let idx = 0
    while (true) {
      const found = lower.indexOf(q, idx)
      if (found === -1) break
      matches.push({ from: found, to: found + query.length })
      idx = found + query.length   // エディタ側のハイライト走査と一致させる（非重複）
    }
  }
  return matches
}

// useRegex を省略すると Ctrl+F 検索バーのトグル（searchUseRegex）に従う。
// クイック検索（Ctrl+W）からは false を明示的に渡して正規表現を使わない。
// opts.jump を false にすると、ヒットしても自動でカーソル移動・選択をしない（クイック検索用）。
function doFileQuery(query, useRegex, opts) {
  if (useRegex === undefined) useRegex = searchUseRegex
  const jump = !opts || opts.jump !== false
  // 検索語が変わったら、「次のファイルを検索しますか？」の確認を次にまた出すようにする
  if (query !== lastSearchQuery) crossFileConfirmed = false
  lastSearchQuery = query || ''
  lastSearchUseRegex = useRegex
  searchMatches = rebuildSearchMatches(query, useRegex)
  searchMatchIdx = searchMatches.length > 0 ? 0 : -1
  // 検索バーで入力中の初回ヒットはフォーカスを移さずスクロールのみ（入力を続けられるように）
  if (searchMatches.length > 0 && jump) jumpToMatch(false)
  return { count: searchMatches.length, current: searchMatches.length > 0 ? 1 : 0 }
}

// 中ペインに表示されているファイル（フォルダを除く）を、いま画面に並んでいる順番のまま返す。
// F3で「下にあるファイル」、Shift+F3で「上にあるファイル」に続けて検索するために使う。
function getMidPaneFileOrder() {
  return Array.from(document.querySelectorAll('#notes-list .note-item:not(.note-folder)'))
    .map(el => ({ path: el.dataset.notePath, name: el.dataset.noteName }))
    .filter(x => x.path)
}

// ファイルをエディタに開かずに中身だけ読んで、検索語がヒットするかどうかを調べる。
// エディタに表示される内容（0行目＝ファイル名由来のタイトル行＋本文）と同じものを対象にする。
async function noteHasMatch(note, query, useRegex) {
  if (!query) return false
  let body
  try { body = await window.kami.readNote(note.path) } catch (e) { return false }
  const titleText = isUntitledName(note.name) ? '' : displayNameFromFileName(note.name)
  const text = titleText + '\n' + body
  if (useRegex) {
    let re
    try { re = new RegExp(query, 'i') } catch (e) { return false }
    return re.test(text)
  }
  return text.toLowerCase().includes(query.toLowerCase())
}

// 今のファイルの検索が端（最後 or 先頭）まで達したときに呼ぶ。
// 確認は最初の1回だけ行い、「はい」なら中ペインの並び（F3なら下方向、Shift+F3なら
// 上方向、円環として一番下/一番上で折り返す）に沿って、ヒットするファイルが
// 見つかるまで（または元のファイルまで一周してしまうまで）中身だけを順に調べていく。
// ヒットしないファイルはエディタに開かない（開いてから調べると、ヒットしないファイルまで
// 一瞬エディタに表示されてしまい「全部のファイルが検索・表示されている」ように見えるため）。
// ヒットが見つかったファイルだけを実際にエディタで開く。
// 確認ダイアログは同じ検索語での最初の1回だけ（crossFileConfirmed）。
// ユーザーが確認で「いいえ」を選んだ場合、または隣のファイルが無い場合は null を返す
// （呼び出し側はこれまで通りファイル内で折り返す）。
async function tryCrossFileSearch(dir) {
  if (!activeNote || !lastSearchQuery) return null
  const order = getMidPaneFileOrder()
  if (order.length <= 1) return null
  const curIdx = order.findIndex(x => x.path === activeNote.path)
  if (curIdx < 0) return null
  const firstIdx = dir === 'prev' ? (curIdx - 1 + order.length) % order.length : (curIdx + 1) % order.length
  if (firstIdx === curIdx) return null   // 他にファイルが無い

  if (!crossFileConfirmed) {
    const msg = dir === 'prev'
      ? 'このファイルの先頭まで検索しました。\n前のファイルを順に検索しますか？'
      : 'このファイルの最後まで検索しました。\n次のファイルを順に検索しますか？'
    // window.confirm はブロッキングでウィンドウのキーボードフォーカスを奪い、
    // 検索後に入力できなくなる不具合の原因になるため、アプリ専用の確認モーダルを使う
    if (!(await confirmModal(msg, '検索'))) return null
    crossFileConfirmed = true   // 同じ検索語のままなら、以降は確認せずに続ける
  }

  let idx = firstIdx
  while (true) {
    const target = order[idx]
    if (await noteHasMatch(target, lastSearchQuery, lastSearchUseRegex)) {
      const folderPath = getCurrentFolderPath()
      if (pendingNewNote && target.path !== pendingNewNote.path) {
        await discardPendingNewNote()
        if (folderPath) await loadNotes(folderPath)
      }
      await selectNote({ path: target.path, name: target.name })

      // selectNote()（showEditor()）内で検索状態は一旦リセットされるため、
      // 同じ検索語・同じオプションでこのファイルに対して検索をやり直す
      searchMatches = rebuildSearchMatches(lastSearchQuery, lastSearchUseRegex)
      if (searchMatches.length > 0) {
        // 次方向へ進んでいるならそのファイルの先頭のヒットから、
        // 前方向へ戻っているなら末尾のヒットから検索を続ける
        searchMatchIdx = dir === 'prev' ? searchMatches.length - 1 : 0
        applySearchHighlight(lastSearchQuery, lastSearchUseRegex)
        jumpToMatch(true)
        return { count: searchMatches.length, current: searchMatchIdx + 1 }
      }
      // noteHasMatch と rebuildSearchMatches の判定がズレる通常ありえないケースの保険。
      // このファイルは開いたままにして、次のファイルの自動巡回は打ち切る
      searchMatchIdx = -1
      applySearchHighlight(lastSearchQuery, lastSearchUseRegex)
      return { count: 0, current: 0 }
    }

    // このファイルにはヒットが無かったので、次（前）のファイルへ自動的に進む（開かない）
    idx = dir === 'prev' ? (idx - 1 + order.length) % order.length : (idx + 1) % order.length
    if (idx === curIdx) {
      // 元のファイルまで一周してきてしまった＝他のファイルにはどこにもヒットが無かった。
      // 今のファイルには（そもそも境界に達しただけで）まだヒットがあるので、
      // null を返してこれまで通りファイル内で折り返す動作に委ねる
      return null
    }
  }
}

// 移動する直前に文書内容からヒット位置を再計算してから移動する。
// （編集でヒット位置がズレたまま古い座標へ移動してしまうバグの対策）
async function doFileNav(dir) {
  const prevFrom = (searchMatchIdx >= 0 && searchMatches[searchMatchIdx]) ? searchMatches[searchMatchIdx].from : -1
  searchMatches = rebuildSearchMatches(lastSearchQuery, lastSearchUseRegex)

  // wrapped = 今のファイル内でこれ以上ヒットが無く、端を超えて折り返す必要がある
  let wrapped = false
  let nextIdx = -1
  if (searchMatches.length === 0) {
    wrapped = true
  } else if (prevFrom < 0) {
    nextIdx = (dir === 'prev') ? searchMatches.length - 1 : 0
  } else if (dir === 'prev') {
    let idx = searchMatches.findIndex(m => m.from >= prevFrom)
    if (idx < 0) idx = searchMatches.length
    if (idx === 0) wrapped = true
    else nextIdx = idx - 1
  } else {
    const idx = searchMatches.findIndex(m => m.from > prevFrom)
    if (idx < 0) wrapped = true
    else nextIdx = idx
  }

  if (wrapped) {
    const crossed = await tryCrossFileSearch(dir)
    if (crossed) return crossed
    // 隣のファイルが無い、またはユーザーが断った場合は、これまで通りファイル内で折り返す
    if (searchMatches.length === 0) { searchMatchIdx = -1; return { count: 0, current: 0 } }
    nextIdx = (dir === 'prev') ? searchMatches.length - 1 : 0
  }

  searchMatchIdx = nextIdx
  // F3/Shift+F3 での移動：カーソルをヒット末尾の右隣へ置き、テキストエディタにフォーカスを移す
  jumpToMatch(true)
  return { count: searchMatches.length, current: searchMatchIdx + 1 }
}

async function openNoteFromSearch(payload) {
  await discardPendingNewNote()
  await selectNote({ name: payload.name, path: payload.path })
}

window.kami.onSearchRelay(async ({ id, channel, payload }) => {
  let result = null
  if (channel === 'get-folder') {
    result = getCurrentFolderPath() || null
  } else if (channel === 'file-query') {
    result = doFileQuery(payload.query)
  } else if (channel === 'file-nav') {
    result = await doFileNav(payload.dir)
  } else if (channel === 'open-note') {
    await openNoteFromSearch(payload)
    result = true
  }
  window.kami.sendSearchResponse(id, channel, result)
})

// ===== モーダル =====
let editingBox      = null
let draftBlockRules = []
let draftHlRules    = []
let currentConfigTab = 'appearance'

function openModal(name)  { document.getElementById('modal-' + name).classList.add('open') }
function closeModal(name) { document.getElementById('modal-' + name).classList.remove('open') }

document.getElementById('btn-close-box-config').addEventListener('click',  () => closeModal('box-config'))
document.getElementById('btn-cancel-box-config').addEventListener('click', () => closeModal('box-config'))
document.getElementById('btn-save-box-config').addEventListener('click',   () => saveBoxConfig())
document.getElementById('btn-import-default-config').addEventListener('click', () => importDefaultConfig())
// 設定モーダルを閉じたあと、エディタにキーボードフォーカスを戻す（でないと文字が打てないことがある）
function closeAppSettings() {
  closeModal('app-settings')
  window.kami.focusWindow()
  setTimeout(() => { window.kami.focusWindow(); if (cmInstance) cmInstance.focus() }, 0)
}
document.getElementById('btn-close-app-settings').addEventListener('click',   closeAppSettings)
document.getElementById('btn-cancel-app-settings').addEventListener('click',  closeAppSettings)
document.getElementById('btn-save-app-settings').addEventListener('click',    () => saveAppSettingsModal())

async function openBoxConfigModal(box, isDefault, initialTab = 'appearance') {
  editingBox = box
  editingDefault = isDefault
  currentConfigTab = initialTab

  const titleEl = document.getElementById('box-config-modal-title')
  if (isDefault) {
    titleEl.textContent = 'デフォルト設定'
  } else if (box) {
    titleEl.textContent = `箱の設定: ${box.name}`
  } else {
    titleEl.textContent = '設定'
  }
  
  document.querySelectorAll('[data-cfgtab]').forEach(tab => {
    tab.classList.toggle('active', tab.dataset.cfgtab === currentConfigTab)
  })
  document.querySelectorAll('.cfgtab-content').forEach(content => {
    content.style.display = content.id === `cfgtab-content-${currentConfigTab}` ? (currentConfigTab === 'rules' ? 'flex' : 'block') : 'none'
  })
  
  let src = activeConfig
  if (!isDefault && box) {
    const cfg = await window.kami.loadConfig(box.path)
    src = {
      blockRules: cfg.blockRules || [],
      hlRules:    cfg.hlRules    || [],
      appearance: cfg.appearance || {},
    }
  }
  draftBlockRules = JSON.parse(JSON.stringify(src.blockRules && src.blockRules.length ? src.blockRules : DEFAULT_BLOCK_RULES))
  draftHlRules    = normalizeHlRules(src.hlRules && src.hlRules.length ? src.hlRules : DEFAULT_HL_RULES)
  renderBlockRulesList()
  renderHlRulesList()

  const ap = src.appearance || {}
  document.getElementById('ap-bg').value       = ap.bg       || '#b8b4ac'
  document.getElementById('ap-color').value    = ap.color    || '#1a1a18'
  document.getElementById('ap-selbg').value    = ap.selBg    || '#378ADD'
  document.getElementById('ap-selcolor').value = ap.selColor || '#ffffff'
  document.getElementById('ap-size').value  = ap.size  || '14px'
  document.getElementById('ap-lh').value    = ap.lh    || '1.8'
  
  const fontSelect = document.getElementById('ap-font')
  const setupFontAndShow = () => {
    fontSelect.value = ap.font || "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    updatePreview()
    openModal('box-config')
  }
  
  if (fontSelect.options.length === 0) {
    window.kami.listFonts().then(fonts => {
      const defaults = [
        { label: 'システムフォント', value: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" },
        { label: 'メイリオ',         value: 'Meiryo, sans-serif' },
        { label: '游ゴシック',       value: "'Yu Gothic', sans-serif" },
        { label: 'MS Gothic',        value: "'MS Gothic', monospace" },
      ]
      defaults.forEach(f => { const o = document.createElement('option'); o.value = f.value; o.textContent = f.label; fontSelect.appendChild(o) })
      if (fonts.length > 0) {
        const sep = document.createElement('option'); sep.disabled = true; sep.textContent = '──────────'; fontSelect.appendChild(sep)
        fonts.forEach(f => { const o = document.createElement('option'); o.value = f; o.textContent = f; fontSelect.appendChild(o) })
      }
      setupFontAndShow()
    })
  } else {
    setupFontAndShow()
  }
}

document.querySelectorAll('[data-cfgtab]').forEach(tab => {
  tab.addEventListener('click', () => {
    currentConfigTab = tab.dataset.cfgtab
    document.querySelectorAll('[data-cfgtab]').forEach(t => {
      t.classList.toggle('active', t.dataset.cfgtab === currentConfigTab)
    })
    document.querySelectorAll('.cfgtab-content').forEach(content => {
      content.style.display = content.id === `cfgtab-content-${currentConfigTab}` ? (currentConfigTab === 'rules' ? 'flex' : 'block') : 'none'
    })
  })
})

async function importDefaultConfig() {
  const def = await window.kami.loadDefaultConfig()
  if (currentConfigTab === 'appearance') {
    if (def.appearance) {
      const ap = def.appearance
      document.getElementById('ap-bg').value       = ap.bg       || '#b8b4ac'
      document.getElementById('ap-color').value    = ap.color    || '#1a1a18'
      document.getElementById('ap-selbg').value    = ap.selBg    || '#378ADD'
      document.getElementById('ap-selcolor').value = ap.selColor || '#ffffff'
      document.getElementById('ap-size').value  = ap.size  || '14px'
      document.getElementById('ap-lh').value    = ap.lh    || '1.8'
      const fontSelect = document.getElementById('ap-font')
      if (ap.font) fontSelect.value = ap.font
      updatePreview()
    }
  } else if (currentConfigTab === 'rules') {
    draftBlockRules = JSON.parse(JSON.stringify(def.blockRules && def.blockRules.length ? def.blockRules : DEFAULT_BLOCK_RULES))
    draftHlRules    = normalizeHlRules(def.hlRules && def.hlRules.length ? def.hlRules : DEFAULT_HL_RULES)
    renderBlockRulesList()
    renderHlRulesList()
  }
}

let ruleDragList = null   // 現在ドラッグ中のルールリスト要素（別リストへのドロップ表示を防ぐ）
function makeRuleDraggable(list, getDraft, setDraft, rerender) {
  let dragSrcIdx = null
  Array.from(list.children).forEach((row, i) => {
    const handle = row.querySelector('.rule-drag')
    if (handle) {
      handle.draggable = true
      handle.addEventListener('dragstart', e => { dragSrcIdx = i; ruleDragList = list; e.dataTransfer.effectAllowed = 'move'; setTimeout(() => row.classList.add('dragging'), 0) })
      handle.addEventListener('dragend',   () => { ruleDragList = null; row.classList.remove('dragging'); list.querySelectorAll('.rule-row').forEach(r => r.classList.remove('drag-over-top', 'drag-over-bottom')) })
    }
    row.addEventListener('dragover',  e => {
      if (ruleDragList !== list) return   // 別のルールリストからのドラッグには反応しない（ドロップ可カーソルを出さない）
      e.preventDefault()
      list.querySelectorAll('.rule-row').forEach(r => r.classList.remove('drag-over-top', 'drag-over-bottom'))
      const mid = row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2
      row.classList.add(e.clientY < mid ? 'drag-over-top' : 'drag-over-bottom')
    })
    row.addEventListener('dragleave', () => row.classList.remove('drag-over-top', 'drag-over-bottom'))
    row.addEventListener('drop', e => {
      if (ruleDragList !== list) return
      e.preventDefault()
      list.querySelectorAll('.rule-row').forEach(r => r.classList.remove('drag-over-top', 'drag-over-bottom'))
      if (dragSrcIdx === null || dragSrcIdx === i) return
      const mid = row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2
      const after = e.clientY >= mid
      const draft = getDraft(); const moved = draft.splice(dragSrcIdx, 1)[0]
      const ti = dragSrcIdx < i ? i - 1 : i
      draft.splice(after ? ti + 1 : ti, 0, moved)
      setDraft(draft); rerender()
    })
  })
}

// ハイライトルール行：文字色（指定色 or システム色）＋太字
const SYSTEM_COLORS = [
  { value: 'AccentColor',   label: 'アクセントカラー' },
  { value: 'CanvasText',    label: '既定の文字色' },
  { value: 'GrayText',      label: 'グレー' },
  { value: 'LinkText',      label: 'リンク色' },
  { value: 'VisitedText',   label: '訪問済みリンク' },
  { value: 'ActiveText',    label: 'アクティブリンク' },
  { value: 'Highlight',     label: '選択範囲の背景色' },
  { value: 'HighlightText', label: '選択範囲の文字色' },
  { value: 'Mark',          label: 'マーカー色' },
  { value: 'ButtonText',    label: 'ボタン文字色' },
]
function isSystemColor(v) { return SYSTEM_COLORS.some(c => c.value === v) }

// 旧形式（color/colorType）を bg/fg 形式へ正規化（旧 color は背景色として扱う）
function normalizeHlRule(r) {
  if (r.bg !== undefined || r.fg !== undefined) {
    return { pattern: r.pattern || '', flags: r.flags || 'g', bg: r.bg || '', bgType: r.bgType || 'custom', fg: r.fg || '', fgType: r.fgType || 'custom', bold: !!r.bold }
  }
  const c = r.color || ''
  return { pattern: r.pattern || '', flags: r.flags || 'g', bg: c, bgType: r.colorType || (isSystemColor(c) ? 'system' : 'custom'), fg: '', fgType: 'custom', bold: !!r.bold }
}
function normalizeHlRules(arr) { return (arr || []).map(normalizeHlRule) }

// 背景色／文字色の1セット分のコントロール（なし・指定色・システム色）
function buildColorControl(labelText, rule, key) {
  const wrap = document.createElement('span'); wrap.className = 'rule-colorctl'
  const lab = document.createElement('span'); lab.className = 'rule-ctl-label'; lab.textContent = labelText
  const mode = document.createElement('select'); mode.className = 'rule-colormode'
  ;[['none', 'なし'], ['custom', '指定色'], ['system', 'システム色']].forEach(([v, l]) => { const o = document.createElement('option'); o.value = v; o.textContent = l; mode.appendChild(o) })
  const color = document.createElement('input'); color.type = 'color'; color.className = 'rule-color'
  const sys = document.createElement('select'); sys.className = 'rule-syscolor'
  SYSTEM_COLORS.forEach(c => { const o = document.createElement('option'); o.value = c.value; o.textContent = c.label; sys.appendChild(o) })

  const val = rule[key] || ''
  const type = !val ? 'none' : (rule[key + 'Type'] || (isSystemColor(val) ? 'system' : 'custom'))
  mode.value = type
  color.value = type === 'custom' ? val : '#378ADD'
  sys.value = type === 'system' ? val : 'AccentColor'

  const sync = () => {
    const m = mode.value
    color.style.display = m === 'custom' ? '' : 'none'
    sys.style.display = m === 'system' ? '' : 'none'
    rule[key + 'Type'] = m === 'none' ? 'custom' : m
    rule[key] = m === 'none' ? '' : (m === 'system' ? sys.value : color.value)
  }
  mode.addEventListener('change', sync)
  color.addEventListener('input', sync)
  sys.addEventListener('change', sync)
  sync()
  wrap.appendChild(lab); wrap.appendChild(mode); wrap.appendChild(color); wrap.appendChild(sys)
  return wrap
}

function buildHlRuleRow(arr, i, rerender, placeholder) {
  const rule = arr[i]
  const row = document.createElement('div'); row.className = 'rule-row rule-row-hl'

  const drag = document.createElement('span'); drag.className = 'rule-drag'; drag.textContent = '⠿'

  const pattern = document.createElement('input'); pattern.type = 'text'; pattern.className = 'rule-pattern'
  pattern.value = rule.pattern || ''; pattern.placeholder = placeholder
  pattern.addEventListener('input', e => { arr[i].pattern = e.target.value })

  const boldLbl = document.createElement('label'); boldLbl.className = 'rule-bold'
  const bold = document.createElement('input'); bold.type = 'checkbox'; bold.checked = !!rule.bold
  boldLbl.appendChild(bold); boldLbl.appendChild(document.createTextNode('太'))
  bold.addEventListener('change', e => { arr[i].bold = e.target.checked })

  const del = document.createElement('button'); del.className = 'rule-delete'; del.textContent = 'このルールを削除'
  del.addEventListener('click', () => { arr.splice(i, 1); rerender() })

  row.appendChild(drag)
  row.appendChild(pattern)
  row.appendChild(buildColorControl('背景', rule, 'bg'))
  row.appendChild(buildColorControl('文字', rule, 'fg'))
  row.appendChild(boldLbl)
  row.appendChild(del)
  return row
}

function renderHlListInto(listEl, arr, rerender, placeholder) {
  listEl.innerHTML = ''
  arr.forEach((rule, i) => listEl.appendChild(buildHlRuleRow(arr, i, rerender, placeholder)))
  makeRuleDraggable(listEl, () => arr, () => {}, rerender)
}

function renderBlockRulesList() {
  const list = document.getElementById('block-rules-list'); list.innerHTML = ''
  draftBlockRules.forEach((rule, i) => {
    const row = document.createElement('div'); row.className = 'rule-row'
    row.innerHTML = '<span class="rule-drag">⠿</span><input type="color" class="rule-color" value="' + rule.color + '"><input type="text" class="rule-pattern" value="' + rule.pattern + '" placeholder="正規表現（行頭例: ^# ）"><button class="rule-delete">このルールを削除</button>'
    row.querySelector('.rule-color').addEventListener('input',   e => { draftBlockRules[i].color   = e.target.value })
    row.querySelector('.rule-pattern').addEventListener('input', e => { draftBlockRules[i].pattern = e.target.value })
    row.querySelector('.rule-delete').addEventListener('click',  () => { draftBlockRules.splice(i, 1); renderBlockRulesList() })
    list.appendChild(row)
  })
  makeRuleDraggable(list, () => draftBlockRules, v => { draftBlockRules = v }, renderBlockRulesList)
}

function renderHlRulesList() {
  renderHlListInto(document.getElementById('hl-rules-list'), draftHlRules, renderHlRulesList, '正規表現（例: TODO|DONE）')
}

document.getElementById('btn-add-block-rule').addEventListener('click', () => { draftBlockRules.push({ pattern: '^', flags: 'm', color: '#a0998c' }); renderBlockRulesList() })
document.getElementById('btn-add-hl-rule').addEventListener('click',    () => { draftHlRules.push({ pattern: '', flags: 'g', bg: '#FFD54A', bgType: 'custom', fg: '', fgType: 'custom', bold: false }); renderHlRulesList() })

function updatePreview() {
  const preview = document.getElementById('ap-preview'); if (!preview) return
  preview.style.background = document.getElementById('ap-bg').value
  preview.style.color      = document.getElementById('ap-color').value
  preview.style.fontFamily = document.getElementById('ap-font').value
  preview.style.fontSize   = document.getElementById('ap-size').value
  preview.style.lineHeight = document.getElementById('ap-lh').value
}
;['ap-bg', 'ap-color', 'ap-font', 'ap-size', 'ap-lh'].forEach(id => {
  document.getElementById(id).addEventListener('input', updatePreview)
})

async function saveBoxConfig() {
  const appearance = {
    bg:       document.getElementById('ap-bg').value,
    color:    document.getElementById('ap-color').value,
    selBg:    document.getElementById('ap-selbg').value,
    selColor: document.getElementById('ap-selcolor').value,
    font:  document.getElementById('ap-font').value,
    size:  document.getElementById('ap-size').value,
    lh:    document.getElementById('ap-lh').value,
  }

  let targetPath = null
  if (editingDefault) {
    const existing = await window.kami.loadDefaultConfig()
    await window.kami.saveDefaultConfig({ ...existing, blockRules: draftBlockRules, hlRules: draftHlRules, appearance })
  } else if (editingBox) {
    // 分類割り当て・並び順・カスタム順などの既存設定を消さないようにマージする
    const existing = await window.kami.loadConfig(editingBox.path)
    await window.kami.saveConfig(editingBox.path, { ...existing, blockRules: draftBlockRules, hlRules: draftHlRules, appearance })
    targetPath = editingBox.path
  }

  // 現在表示中のフォルダに影響する場合は即時反映
  const currentFp = getCurrentFolderPath()
  if (currentFp && (targetPath === currentFp || editingDefault)) {
    const cfg = await window.kami.loadConfig(currentFp)
    activeConfig = {
      blockRules: cfg.blockRules && cfg.blockRules.length ? cfg.blockRules : JSON.parse(JSON.stringify(DEFAULT_BLOCK_RULES)),
      hlRules:    cfg.hlRules    && cfg.hlRules.length    ? cfg.hlRules    : JSON.parse(JSON.stringify(DEFAULT_HL_RULES)),
      appearance: cfg.appearance || {},
    }
    if (cfg.customOrder) customOrder[currentFp] = cfg.customOrder

    const pane = document.getElementById('pane-editor')
    if (pane) pane.style.background = activeConfig.appearance.bg || '#b8b4ac'
    if (activeNote && cmInstance) {
      showEditor(cmInstance.getValue())
    } else if (!activeNote) {
      showEditorPlaceholder()
    }
  }
  closeModal('box-config')
}

// ===== 分類設定（アプリ設定モーダル内） =====
let draftCategories = []
let fontOptionsCache = null

async function getFontOptions() {
  if (fontOptionsCache) return fontOptionsCache
  const defaults = [
    { label: '（既定）', value: '' },
    { label: 'システムフォント', value: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" },
    { label: 'メイリオ',   value: 'Meiryo, sans-serif' },
    { label: '游ゴシック', value: "'Yu Gothic', sans-serif" },
    { label: 'MS Gothic',  value: "'MS Gothic', monospace" },
  ]
  let fonts = []
  try { fonts = await window.kami.listFonts() } catch (e) {}
  fontOptionsCache = defaults.concat(fonts.map(f => ({ label: f, value: f })))
  return fontOptionsCache
}

function genCategoryId() { return 'cat_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) }

function renderCategoriesList(fontOptions) {
  const list = document.getElementById('categories-list')
  list.innerHTML = ''
  draftCategories.forEach((cat, i) => {
    const row = document.createElement('div'); row.className = 'cat-row'

    const name = document.createElement('input')
    name.type = 'text'; name.className = 'cat-name'; name.value = cat.name || ''
    name.placeholder = '分類名'
    name.addEventListener('input', e => { draftCategories[i].name = e.target.value })

    const font = document.createElement('select'); font.className = 'cat-font'
    fontOptions.forEach(o => { const op = document.createElement('option'); op.value = o.value; op.textContent = o.label; font.appendChild(op) })
    font.value = cat.font || ''

    const color = document.createElement('input')
    color.type = 'color'; color.className = 'cat-color'; color.value = cat.color || '#333333'

    const preview = document.createElement('span'); preview.className = 'cat-preview'; preview.textContent = 'Aa亜'

    const boldLbl = document.createElement('label'); boldLbl.className = 'cat-toggle'
    const bold = document.createElement('input'); bold.type = 'checkbox'; bold.checked = !!cat.bold
    boldLbl.appendChild(bold); boldLbl.appendChild(document.createTextNode('太'))

    const italLbl = document.createElement('label'); italLbl.className = 'cat-toggle'
    const ital = document.createElement('input'); ital.type = 'checkbox'; ital.checked = !!cat.italic
    italLbl.appendChild(ital); italLbl.appendChild(document.createTextNode('斜'))

    const del = document.createElement('button'); del.className = 'cat-delete'; del.textContent = '✕'

    const refreshPreview = () => {
      preview.style.fontFamily = draftCategories[i].font || ''
      preview.style.color      = draftCategories[i].color || ''
      preview.style.fontWeight = draftCategories[i].bold ? '600' : ''
      preview.style.fontStyle  = draftCategories[i].italic ? 'italic' : ''
    }
    font.addEventListener('change', e => { draftCategories[i].font = e.target.value; refreshPreview() })
    color.addEventListener('input', e => { draftCategories[i].color = e.target.value; refreshPreview() })
    bold.addEventListener('change', e => { draftCategories[i].bold = e.target.checked; refreshPreview() })
    ital.addEventListener('change', e => { draftCategories[i].italic = e.target.checked; refreshPreview() })
    del.addEventListener('click', () => {
      if (draftCategories.length <= 1) { alert('分類は最低1つ必要です'); return }
      draftCategories.splice(i, 1); renderCategoriesList(fontOptions)
    })

    row.appendChild(name); row.appendChild(font); row.appendChild(color)
    row.appendChild(boldLbl); row.appendChild(italLbl); row.appendChild(preview); row.appendChild(del)
    list.appendChild(row)
    refreshPreview()
  })
}

document.getElementById('btn-add-category').addEventListener('click', async () => {
  draftCategories.push({ id: genCategoryId(), name: '新しい分類', font: '', color: '#333333', bold: false, italic: false })
  renderCategoriesList(await getFontOptions())
})

// ----- 左/中ペインの背景色 -----
function applyPaneColors() {
  if (appSettings.leftPaneBg)  document.getElementById('pane-boxes').style.background = appSettings.leftPaneBg
  if (appSettings.notesPaneBg) document.getElementById('pane-notes').style.background = appSettings.notesPaneBg
}
// ----- 左ペインの文字サイズ・行高さ -----
function applyLeftPaneTypography() {
  const pb = document.getElementById('pane-boxes')
  pb.style.setProperty('--left-font-size',   appSettings.leftPaneFontSize   || '12px')
  pb.style.setProperty('--left-line-height', appSettings.leftPaneLineHeight || '1.5')
}

// ----- デフォルト設定（エディタ外観・ルール）の編集 -----
let draftDefBlockRules = []
let draftDefHlRules    = []

function renderGenericRuleList(listEl, arr, placeholder) {
  listEl.innerHTML = ''
  arr.forEach((rule, i) => {
    const row = document.createElement('div'); row.className = 'rule-row'
    row.innerHTML = '<span class="rule-drag">⠿</span><input type="color" class="rule-color" value="' + rule.color + '"><input type="text" class="rule-pattern" value="' + (rule.pattern || '').replace(/"/g, '&quot;') + '" placeholder="' + placeholder + '"><button class="rule-delete">このルールを削除</button>'
    row.querySelector('.rule-color').addEventListener('input',   e => { arr[i].color   = e.target.value })
    row.querySelector('.rule-pattern').addEventListener('input', e => { arr[i].pattern = e.target.value })
    row.querySelector('.rule-delete').addEventListener('click',  () => { arr.splice(i, 1); renderGenericRuleList(listEl, arr, placeholder) })
    listEl.appendChild(row)
  })
  // arr は splice で直接並び替えられるため setDraft は何もしない
  makeRuleDraggable(listEl, () => arr, () => {}, () => renderGenericRuleList(listEl, arr, placeholder))
}
function renderDefHlList() {
  renderHlListInto(document.getElementById('def-hl-rules-list'), draftDefHlRules, renderDefHlList, '正規表現（例: TODO|DONE）')
}
function renderDefRules() {
  renderGenericRuleList(document.getElementById('def-block-rules-list'), draftDefBlockRules, '正規表現（行頭例: ^# ）')
  renderDefHlList()
}
function updateDefPreview() {
  const p = document.getElementById('def-preview'); if (!p) return
  p.style.background = document.getElementById('def-bg').value
  p.style.color      = document.getElementById('def-color').value
  p.style.fontFamily = document.getElementById('def-font').value
  p.style.fontSize   = document.getElementById('def-size').value
  p.style.lineHeight = document.getElementById('def-lh').value
}

document.querySelectorAll('[data-apptab]').forEach(tab => {
  tab.addEventListener('click', () => {
    const name = tab.dataset.apptab
    document.querySelectorAll('[data-apptab]').forEach(t => t.classList.toggle('active', t.dataset.apptab === name))
    document.querySelectorAll('.apptab-content').forEach(c => {
      c.style.display = c.id === 'apptab-content-' + name ? (name === 'rules' ? 'flex' : 'block') : 'none'
    })
  })
})
document.getElementById('btn-add-def-block-rule').addEventListener('click', () => { draftDefBlockRules.push({ pattern: '^', flags: 'm', color: '#a0998c' }); renderDefRules() })
document.getElementById('btn-add-def-hl-rule').addEventListener('click',    () => { draftDefHlRules.push({ pattern: '', flags: 'g', bg: '#FFD54A', bgType: 'custom', fg: '', fgType: 'custom', bold: false }); renderDefHlList() })
;['def-bg', 'def-color', 'def-font', 'def-size', 'def-lh'].forEach(id => {
  document.getElementById(id).addEventListener('input', updateDefPreview)
})

// ----- 選択範囲を記号で囲むショートカットの編集 -----
let draftWrapShortcuts = []
function renderWrapShortcuts() {
  const list = document.getElementById('wrap-shortcuts-list'); list.innerHTML = ''
  draftWrapShortcuts.forEach((w, i) => {
    const row = document.createElement('div'); row.className = 'wrap-row'
    const key = document.createElement('input'); key.type = 'text'; key.className = 'wrap-key'; key.readOnly = true
    key.value = w.key || ''; key.placeholder = 'キーを押す'
    key.addEventListener('keydown', e => {
      e.preventDefault()
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab'].includes(e.key)) return
      const mods = []
      if (e.ctrlKey) mods.push('Ctrl'); if (e.altKey) mods.push('Alt'); if (e.shiftKey) mods.push('Shift'); if (e.metaKey) mods.push('Meta')
      const kk = e.key.length === 1 ? e.key.toUpperCase() : e.key
      const disp = [...mods, kk].join('+')
      draftWrapShortcuts[i].key = disp; key.value = disp
    })
    const before = document.createElement('input'); before.type = 'text'; before.className = 'wrap-sym'; before.value = w.before || ''; before.placeholder = '前'
    before.addEventListener('input', e => { draftWrapShortcuts[i].before = e.target.value })
    const arrow = document.createElement('span'); arrow.className = 'wrap-arrow'; arrow.textContent = '選択'
    const after = document.createElement('input'); after.type = 'text'; after.className = 'wrap-sym'; after.value = w.after || ''; after.placeholder = '後'
    after.addEventListener('input', e => { draftWrapShortcuts[i].after = e.target.value })
    const del = document.createElement('button'); del.className = 'wrap-delete'; del.textContent = '✕'
    del.addEventListener('click', () => { draftWrapShortcuts.splice(i, 1); renderWrapShortcuts() })
    row.appendChild(key); row.appendChild(before); row.appendChild(arrow); row.appendChild(after); row.appendChild(del)
    list.appendChild(row)
  })
}
document.getElementById('btn-add-wrap-shortcut').addEventListener('click', () => {
  draftWrapShortcuts.push({ key: '', before: '[', after: ']' }); renderWrapShortcuts()
})

// 選択範囲から文字を削除するショートカット
let draftDeleteShortcuts = []
function renderDeleteShortcuts() {
  const list = document.getElementById('delete-shortcuts-list'); list.innerHTML = ''
  draftDeleteShortcuts.forEach((d, i) => {
    const row = document.createElement('div'); row.className = 'wrap-row'
    const key = document.createElement('input'); key.type = 'text'; key.className = 'wrap-key'; key.readOnly = true
    key.value = d.key || ''; key.placeholder = 'キーを押す'
    key.addEventListener('keydown', e => {
      e.preventDefault()
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab'].includes(e.key)) return
      const mods = []
      if (e.ctrlKey) mods.push('Ctrl'); if (e.altKey) mods.push('Alt'); if (e.shiftKey) mods.push('Shift'); if (e.metaKey) mods.push('Meta')
      const kk = e.key.length === 1 ? e.key.toUpperCase() : e.key
      const disp = [...mods, kk].join('+')
      draftDeleteShortcuts[i].key = disp; key.value = disp
    })
    const pat = document.createElement('input'); pat.type = 'text'; pat.className = 'wrap-sym'; pat.style.flex = '1'
    pat.value = d.pattern || ''; pat.placeholder = '削除する文字の正規表現（例：\\[|\\]|\\+|=）'
    pat.addEventListener('input', e => { draftDeleteShortcuts[i].pattern = e.target.value })
    const del = document.createElement('button'); del.className = 'wrap-delete'; del.textContent = '✕'
    del.addEventListener('click', () => { draftDeleteShortcuts.splice(i, 1); renderDeleteShortcuts() })
    row.appendChild(key); row.appendChild(pat); row.appendChild(del)
    list.appendChild(row)
  })
}
document.getElementById('btn-add-delete-shortcut').addEventListener('click', () => {
  draftDeleteShortcuts.push({ key: '', pattern: '' }); renderDeleteShortcuts()
})

// 単一キー入力（分割キーなど）のキャプチャ
function bindSingleKeyInput(id) {
  const el = document.getElementById(id)
  if (!el) return
  el.addEventListener('keydown', e => {
    e.preventDefault()
    if (e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Escape') { el.value = ''; return }  // クリア
    if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab'].includes(e.key)) return
    const mods = []
    if (e.ctrlKey) mods.push('Ctrl'); if (e.altKey) mods.push('Alt'); if (e.shiftKey) mods.push('Shift'); if (e.metaKey) mods.push('Meta')
    const kk = e.key.length === 1 ? e.key.toUpperCase() : e.key
    el.value = [...mods, kk].join('+')
  })
}
bindSingleKeyInput('setting-split-toggle-key')
bindSingleKeyInput('setting-split-move-key')
bindSingleKeyInput('setting-search-key')

async function openAppSettingsModal() {
  // タブを「ファイル一覧」に戻す
  document.querySelectorAll('[data-apptab]').forEach(t => t.classList.toggle('active', t.dataset.apptab === 'list'))
  document.querySelectorAll('.apptab-content').forEach(c => {
    c.style.display = c.id === 'apptab-content-list' ? 'block' : 'none'
  })

  // ファイル一覧タブ
  document.getElementById('setting-notes-fontsize').value   = appSettings.notesFontSize   || '13px'
  document.getElementById('setting-notes-lineheight').value = appSettings.notesLineHeight || '1.5'
  document.getElementById('setting-notes-color').value      = appSettings.notesColor      || '#333333'
  document.getElementById('setting-left-fontsize').value    = appSettings.leftPaneFontSize   || '12px'
  document.getElementById('setting-left-lineheight').value  = appSettings.leftPaneLineHeight || '1.5'
  document.getElementById('setting-show-editchars').checked = appSettings.showEditChars !== false
  document.getElementById('setting-left-pane-bg').value     = appSettings.leftPaneBg  || '#ccc8c0'
  document.getElementById('setting-notes-pane-bg').value    = appSettings.notesPaneBg || '#c8c4bc'
  draftCategories = JSON.parse(JSON.stringify(getCategories()))
  const fontOptions = await getFontOptions()
  renderCategoriesList(fontOptions)

  // デフォルトのエディタ外観・ルール
  const def = await window.kami.loadDefaultConfig()
  const ap = def.appearance || {}
  const defFont = document.getElementById('def-font')
  if (defFont.options.length === 0) {
    fontOptions.forEach(o => { const op = document.createElement('option'); op.value = o.value; op.textContent = o.label; defFont.appendChild(op) })
  }
  document.getElementById('def-bg').value       = ap.bg       || '#b8b4ac'
  document.getElementById('def-color').value    = ap.color    || '#1a1a18'
  document.getElementById('def-selbg').value    = ap.selBg    || '#378ADD'
  document.getElementById('def-selcolor').value = ap.selColor || '#ffffff'
  document.getElementById('def-searchbg').value    = ap.searchBg    || '#ffd54a'
  document.getElementById('def-searchcolor').value = ap.searchColor || '#1a1a18'
  document.getElementById('def-size').value     = ap.size     || '14px'
  document.getElementById('def-lh').value       = ap.lh       || '1.8'
  defFont.value = ap.font || ''
  draftDefBlockRules = JSON.parse(JSON.stringify(def.blockRules && def.blockRules.length ? def.blockRules : DEFAULT_BLOCK_RULES))
  draftDefHlRules    = normalizeHlRules(def.hlRules && def.hlRules.length ? def.hlRules : DEFAULT_HL_RULES)
  renderDefRules()
  updateDefPreview()

  draftWrapShortcuts = JSON.parse(JSON.stringify(appSettings.wrapShortcuts || DEFAULT_WRAP_SHORTCUTS))
  renderWrapShortcuts()

  draftDeleteShortcuts = JSON.parse(JSON.stringify(getDeleteShortcuts()))
  renderDeleteShortcuts()
  document.getElementById('setting-scroll-lines').value = appSettings.editorScrollLines || ''
  document.getElementById('setting-search-key').value = getSearchKey()
  document.getElementById('setting-split-toggle-key').value = getSplitToggleKey()
  document.getElementById('setting-split-move-key').value   = getSplitMoveKey()

  openModal('app-settings')
}

async function saveAppSettingsModal(keepOpen) {
  const cats = draftCategories
    .filter(c => (c.name || '').trim() !== '')
    .map(c => ({ id: c.id || genCategoryId(), name: c.name.trim(), font: c.font || '', color: c.color || '', bold: !!c.bold, italic: !!c.italic }))
  appSettings = {
    ...appSettings,
    notesFontSize:     document.getElementById('setting-notes-fontsize').value,
    notesLineHeight:   document.getElementById('setting-notes-lineheight').value,
    notesColor:        document.getElementById('setting-notes-color').value,
    leftPaneFontSize:  document.getElementById('setting-left-fontsize').value,
    leftPaneLineHeight:document.getElementById('setting-left-lineheight').value,
    showEditChars:     document.getElementById('setting-show-editchars').checked,
    leftPaneBg:        document.getElementById('setting-left-pane-bg').value,
    notesPaneBg:       document.getElementById('setting-notes-pane-bg').value,
    categories:        cats.length ? cats : DEFAULT_CATEGORIES,
    wrapShortcuts:     draftWrapShortcuts.filter(w => w.key && (w.before || w.after)),
    deleteShortcuts:   draftDeleteShortcuts.filter(d => d.key && d.pattern),
    editorScrollLines: document.getElementById('setting-scroll-lines').value,
    splitToggleKey:    document.getElementById('setting-split-toggle-key').value || DEFAULT_SPLIT_TOGGLE_KEY,
    splitMoveKey:      document.getElementById('setting-split-move-key').value || DEFAULT_SPLIT_MOVE_KEY,
    searchKey:         document.getElementById('setting-search-key').value,  // 空なら追加キー無効
  }
  await window.kami.saveSettings(appSettings)
  applyLeftPaneTypography()

  // デフォルトのエディタ外観・ルールを保存
  const existingDef = await window.kami.loadDefaultConfig()
  const newDefault = {
    ...existingDef,
    blockRules: draftDefBlockRules,
    hlRules:    draftDefHlRules,
    appearance: {
      bg:       document.getElementById('def-bg').value,
      color:    document.getElementById('def-color').value,
      selBg:    document.getElementById('def-selbg').value,
      selColor: document.getElementById('def-selcolor').value,
      searchBg:    document.getElementById('def-searchbg').value,
      searchColor: document.getElementById('def-searchcolor').value,
      font:     document.getElementById('def-font').value,
      size:     document.getElementById('def-size').value,
      lh:       document.getElementById('def-lh').value,
    },
  }
  await window.kami.saveDefaultConfig(newDefault)

  applyPaneColors()

  // 外観・ルールはアプリ全体設定なので、変更を現在のエディタに反映する。
  // ただし keepOpen（プロファイル保存など、モーダルを開いたままの保存）のときは
  // エディタを作り直すとキーボードフォーカスが外れて入力できなくなるので作り直さない。
  const fp = getCurrentFolderPath()
  if (fp) {
    await loadActiveConfigFromDefault()
    const pane = document.getElementById('pane-editor')
    if (pane) pane.style.background = activeConfig.appearance.bg || '#b8b4ac'
    if (!keepOpen) {
      if (activeNote && cmInstance) showEditor(cmInstance.getValue())
      else if (!activeNote) showEditorPlaceholder()
    }
    await loadNotes(fp)
  }
  if (!keepOpen) {
    closeModal('app-settings')
    window.kami.focusWindow()
    setTimeout(() => { window.kami.focusWindow(); if (cmInstance) cmInstance.focus() }, 0)
  }
}

window.kami.onMenuSettings(type => {
  if (type === 'app') {
    openAppSettingsModal()
  } else if (type === 'default') {
    editingDefault = true
    window.kami.loadDefaultConfig().then(cfg => {
      activeConfig = { blockRules: cfg.blockRules || JSON.parse(JSON.stringify(DEFAULT_BLOCK_RULES)), hlRules: cfg.hlRules || JSON.parse(JSON.stringify(DEFAULT_HL_RULES)), appearance: cfg.appearance || {} }
      openBoxConfigModal(null, true, 'appearance')
    })
  }
})

window.kami.onMenuSearch(() => window.kami.openSearchWindow())

// ===== リサイズ =====
const resizeHandleLeft = document.getElementById('resize-handle-left')
const paneBoxes        = document.getElementById('pane-boxes')
const resizeHandle     = document.getElementById('resize-handle')
const paneNotes        = document.getElementById('pane-notes')
let isResizingLeft = false, startXLeft = 0, startWidthLeft = 0
let isResizing     = false, startX = 0, startWidth = 0

paneNotes.style.width = paneNotes.style.minWidth = paneNotes.style.maxWidth = notesWidth + 'px'

resizeHandleLeft.addEventListener('mousedown', e => { isResizingLeft = true; startXLeft = e.clientX; startWidthLeft = paneBoxes.offsetWidth; resizeHandleLeft.classList.add('dragging'); document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none' })
resizeHandle.addEventListener('mousedown',     e => { isResizing     = true; startX     = e.clientX; startWidth     = paneNotes.offsetWidth;  resizeHandle.classList.add('dragging');     document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none' })

document.addEventListener('mousemove', e => {
  if (isResizingLeft) { const w = Math.max(80, Math.min(300, startWidthLeft + (e.clientX - startXLeft))); paneBoxes.style.width = paneBoxes.style.minWidth = w + 'px' }
  if (isResizing)     { const w = Math.max(120, Math.min(400, startWidth + (e.clientX - startX))); notesWidth = w; paneNotes.style.width = paneNotes.style.minWidth = paneNotes.style.maxWidth = w + 'px' }
})
document.addEventListener('mouseup', () => {
  if (isResizingLeft) { isResizingLeft = false; resizeHandleLeft.classList.remove('dragging') }
  if (isResizing)     { isResizing     = false; resizeHandle.classList.remove('dragging') }
  document.body.style.cursor = ''; document.body.style.userSelect = ''
})

// ===== 左・中ペインの定期更新 =====
// ソフトの動作を妨げないよう、内容が変わったときだけ再描画する（署名比較）。
let lastNotesSig = null
async function refreshNotesPane() {
  const fp = getCurrentFolderPath()
  if (!fp) { lastNotesSig = null; return }
  const order = currentSort === 'custom' ? (customOrder[fp] || []) : []
  const notes = await window.kami.listNotes(fp, currentSort, order, currentSortDir)
  let dirs = []
  if (notesRootPath) dirs = (await window.kami.listFolder(fp)).filter(e => e.isDir)
  const sig = JSON.stringify(notes.map(n => [n.name, n.mtime])) + '|' + dirs.map(d => d.name).join('\n')
  if (sig === lastNotesSig) return
  lastNotesSig = sig
  renderNoteList(notes, fp, dirs)
  updateSelectionVisual()
}

// ツリー（左ペイン）：展開済みの各フォルダの直下を比較し、変わったところだけ作り直す。
async function refreshTree() {
  const containers = []
  const root = document.getElementById('tree-wrap')
  if (root && root.dataset.folderPath) containers.push(root)
  document.querySelectorAll('.tree-children').forEach(c => {
    if (c.style.display !== 'none' && c.dataset.folderPath) containers.push(c)
  })
  for (const c of containers) {
    let entries = []
    try { entries = await window.kami.listFolder(c.dataset.folderPath) } catch (e) { continue }
    const sig = treeEntriesSig(entries)
    if (sig === c.dataset.sig) continue
    const depth = Number(c.dataset.depth) || 0
    c.innerHTML = ''
    await appendTreeItems(c, c.dataset.folderPath, depth)
  }
}

let refreshing = false
async function refreshPanes() {
  if (refreshing) return
  if (draggedNote || draggedBoxId || nativeDragActive) return  // ドラッグ中は触らない
  refreshing = true
  try { await refreshNotesPane(); await refreshTree() } catch (e) {} finally { refreshing = false }
}
setInterval(refreshPanes, 2000)

// ===== 起動 =====
async function init() {
  const settings = await window.kami.loadSettings()
  if (settings) appSettings = settings
  if (!appSettings.wrapShortcuts) appSettings.wrapShortcuts = DEFAULT_WRAP_SHORTCUTS
  // Ctrl+F 検索の「正規表現」トグルの状態を復元
  searchUseRegex = !!appSettings.searchUseRegex
  const regexCb = document.getElementById('editor-search-regex')
  if (regexCb) regexCb.checked = searchUseRegex
  applyPaneColors()
  applyLeftPaneTypography()
  getFolderIcon()  // フォルダアイコンを先読みしておく
  await loadBoxes()
  await restoreLastState()
}
init()
