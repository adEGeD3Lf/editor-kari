import { EditorView, keymap, drawSelection, highlightActiveLine, highlightWhitespace, WidgetType, ViewPlugin } from '@codemirror/view'
import { EditorState, StateField, StateEffect, RangeSet, EditorSelection } from '@codemirror/state'
import { defaultKeymap, historyKeymap, history, indentWithTab, insertNewline } from '@codemirror/commands'
import { Decoration } from '@codemirror/view'
import { indentUnit } from '@codemirror/language'

// 改行マーク（行末に表示。空行では行頭=唯一の位置に表示される）
class NewlineWidget extends WidgetType {
  toDOM() { const s = document.createElement('span'); s.className = 'cm-nl-mark'; s.textContent = '↵'; return s }
  ignoreEvent() { return false }
}
const newlineWidget = new NewlineWidget()

// 1行目が空のときに表示する (無題…) のゴースト（実テキストではない・色付けルールも当たらない）
class UntitledWidget extends WidgetType {
  constructor(text) { super(); this.text = text }
  eq(o) { return o.text === this.text }
  toDOM() { const s = document.createElement('span'); s.className = 'cm-untitled'; s.textContent = this.text; return s }
  ignoreEvent() { return false }
}

function mixColor(a, b) {
  const p = h => { h = (h || '').replace('#', ''); if (h.length === 3) h = h.split('').map(c => c + c).join(''); return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)] }
  try { const x = p(a), y = p(b); return '#' + x.map((v, i) => Math.round((v + y[i]) / 2).toString(16).padStart(2, '0')).join('') } catch (e) { return a }
}

// ===== 検索ヒットのハイライト =====
// renderer の Ctrl+F 検索ボックスから setSearchHighlight(query, {bg,fg}) で語を渡す。
const setSearchEffect = StateEffect.define()
function styleFor(bg, fg) {
  let s = ''
  if (bg) s += 'background:' + bg + ';border-radius:2px;'
  if (fg) s += 'color:' + fg + ';'
  return s
}
// opts = { query, regex, bg, fg, selBg, selColor, curFrom }
// 現在ヒット（curFrom の位置）は「選択範囲の色」、それ以外は「検索ヒットの色」にする。
// regex=true のときは query を正規表現として扱う（大文字小文字は無視＝i フラグ）。
function buildSearchDeco(state, opts) {
  const query = opts.query || ''
  if (!query) return Decoration.none
  const text = state.doc.toString()
  const searchMark = Decoration.mark({ attributes: { style: styleFor(opts.bg, opts.fg) } })
  const selMark    = Decoration.mark({ attributes: { style: styleFor(opts.selBg, opts.selColor) } })
  const ranges = []
  if (opts.regex) {
    let re
    try { re = new RegExp(query, 'gi') } catch (e) { return Decoration.none }
    let m
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue }  // 空マッチで無限ループしないように
      const idx = m.index
      ranges.push((idx === opts.curFrom ? selMark : searchMark).range(idx, idx + m[0].length))
    }
  } else {
    const lower = text.toLowerCase()
    const q = query.toLowerCase()
    let i = 0
    while (true) {
      const idx = lower.indexOf(q, i)
      if (idx === -1) break
      ranges.push((idx === opts.curFrom ? selMark : searchMark).range(idx, idx + query.length))
      i = idx + query.length
    }
  }
  return ranges.length ? Decoration.set(ranges) : Decoration.none
}
const searchHighlightField = StateField.define({
  create() { return { opts: { query: '' }, deco: Decoration.none } },
  update(value, tr) {
    let opts = value.opts
    let changed = false
    for (const e of tr.effects) if (e.is(setSearchEffect)) { opts = e.value; changed = true }
    if (!changed && !tr.docChanged) return value
    return { opts, deco: buildSearchDeco(tr.state, opts) }
  },
  provide: f => EditorView.decorations.from(f, v => v.deco),
})

function createEditor({ parent, initialDoc, onChange, blockRules, hlRules, appearance, onCtrlF, onCtrlN, showEditChars, wrapShortcuts, deleteShortcuts, scrollLines, untitledPlaceholder, splitToggleKey, splitMoveKey, searchKey, onSearchKey, onSplitToggle, onSplitMove, onFocusChange, onEscape, onSelectionChange }) {
  const showWS = !!showEditChars
  const untitledText = untitledPlaceholder || ''

  // 選択範囲を記号で囲むショートカット
  const wrapKeymap = (wrapShortcuts || []).filter(w => w && w.cmKey).map(w => ({
    key: w.cmKey,
    run(view) {
      const before = w.before || '', after = w.after || ''
      const r = view.state.selection.main
      const caret = r.to + before.length + after.length
      view.dispatch(view.state.update({
        changes: [{ from: r.from, insert: before }, { from: r.to, insert: after }],
        selection: EditorSelection.cursor(caret),
        scrollIntoView: true,
      }))
      return true
    },
  }))

  // 選択範囲から、指定した正規表現にマッチする文字を削除するショートカット
  const deleteKeymap = (deleteShortcuts || []).filter(d => d && d.cmKey && d.pattern).map(d => {
    let re = null
    try { re = new RegExp(d.pattern, 'g') } catch (e) { re = null }
    return {
      key: d.cmKey,
      run(view) {
        if (!re) return false
        const changes = []
        for (const r of view.state.selection.ranges) {
          if (r.empty) continue
          const text = view.state.sliceDoc(r.from, r.to)
          re.lastIndex = 0
          const replaced = text.replace(re, '')
          if (replaced !== text) changes.push({ from: r.from, to: r.to, insert: replaced })
        }
        if (!changes.length) return false
        view.dispatch(view.state.update({ changes, scrollIntoView: true }))
        return true
      },
    }
  })

  // 記号で囲むショートカットの対と対応する片方を削除したとき、もう片方も一緒に削除する
  // 対応関係は行ごとに前から判定する（スタック方式：before/afterが同じ文字でも開閉が交互に対応する）
  const pairSymbols = (wrapShortcuts || []).filter(w => w && w.before && w.after)
    .map(w => ({ before: w.before, after: w.after }))
  function findPairPartner(lineText, idx, before, after) {
    const stack = []
    for (let i = 0; i < lineText.length; i++) {
      const ch = lineText[i]
      if (before === after) {
        if (ch !== before) continue
        if (stack.length === 0) { stack.push(i); continue }
        const open = stack.pop()
        if (open === idx) return i
        if (i === idx) return open
      } else {
        if (ch === before) { stack.push(i); continue }
        if (ch !== after) continue
        if (stack.length === 0) continue
        const open = stack.pop()
        if (open === idx) return i
        if (i === idx) return open
      }
    }
    return -1
  }
  const pairDeleteFilter = EditorState.transactionFilter.of(tr => {
    if (!pairSymbols.length || !tr.docChanged) return tr
    const oldDoc = tr.startState.doc
    let delFrom = -1, delTo = -1, changeCount = 0
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      changeCount++
      if (inserted.length === 0 && toA - fromA === 1) { delFrom = fromA; delTo = toA }
    })
    if (changeCount !== 1 || delFrom < 0) return tr
    const ch = oldDoc.sliceString(delFrom, delTo)
    const pair = pairSymbols.find(p => p.before === ch || p.after === ch)
    if (!pair) return tr
    const line = oldDoc.lineAt(delFrom)
    const idx = delFrom - line.from
    const partnerIdx = findPairPartner(line.text, idx, pair.before, pair.after)
    if (partnerIdx < 0) return tr
    const partnerPos = line.from + partnerIdx
    const changes = [{ from: delFrom, to: delTo, insert: '' }, { from: partnerPos, to: partnerPos + 1, insert: '' }]
    changes.sort((a, b) => a.from - b.from)
    return tr.startState.update({ changes, scrollIntoView: true })
  })

  // マウスホイールのスクロール量（1ノッチあたり何行動かすか）。未指定ならブラウザ標準。
  const wheelLines = Number(scrollLines) > 0 ? Number(scrollLines) : 0
  let cachedLineH = 0
  const wheelHandler = EditorView.domEventHandlers({
    wheel(e, view) {
      if (!wheelLines || e.ctrlKey) return false
      if (!cachedLineH) { cachedLineH = parseFloat(getComputedStyle(view.contentDOM).lineHeight) || 20 }
      const dir = e.deltaY > 0 ? 1 : (e.deltaY < 0 ? -1 : 0)
      if (dir === 0) return false
      e.preventDefault()
      view.scrollDOM.scrollTop += dir * wheelLines * cachedLineH
      return true
    },
  })
  const ap = appearance || {}
  const bg    = ap.bg    || '#b8b4ac'
  const color = ap.color || '#1a1a18'
  const font  = ap.font  || 'sans-serif'
  const size  = ap.size  || '14px'
  const lh    = ap.lh   || '1.8'
  const selBg    = ap.selBg    || (color + '33')
  const selColor = ap.selColor || color

  const hlRulesParsed = (hlRules || []).map(r => {
    try {
      let bg, fg
      if (r.bg !== undefined || r.fg !== undefined) { bg = r.bg || ''; fg = r.fg || '' }
      else { bg = r.color || ''; fg = '' } // 旧形式（color）は背景色として扱う
      // 文書全体に対して検索するため g は必須。^ / $ を秀丸同様「行頭/行末」にするため m も付与
      let flags = r.flags || 'g'
      if (!flags.includes('g')) flags += 'g'
      if (!flags.includes('m')) flags += 'm'
      return { re: new RegExp(r.pattern, flags), bg, fg, bold: !!r.bold }
    } catch (e) { return null }
  }).filter(Boolean)

  const blockRulesParsed = (blockRules || []).map(r => {
    try { return { re: new RegExp(r.pattern, r.flags || 'm'), color: r.color } } catch (e) { return null }
  }).filter(Boolean)

  // 装飾は「画面に見えている範囲」だけ生成する。
  // 以前は1キー入力ごとに文書全体を走査して全行ぶんの装飾を作り直していたため、
  // 長いノートでは入力がもたついていた。可視範囲に限定することで大幅に軽くなる。
  function buildDecorations(view) {
    const decorations = []
    const state = view.state
    const doc = state.doc
    const ranges = view.visibleRanges
    if (ranges.length === 0) return Decoration.none
    const visFrom = ranges[0].from
    const visTo = ranges[ranges.length - 1].to
    const text = doc.toString()

    // ハイライトルール（排他：優先度の高い＝上のルールが当たった文字は下位で塗らない／文字色＋太字）
    // 正規表現は ^ / $ を正しく扱うため文書全体に対して走査するが、装飾の生成は可視範囲だけに絞る。
    const taken = text.length ? new Uint8Array(text.length) : null
    hlRulesParsed.forEach(({ re, bg, fg, bold }) => {
      if (!taken) return
      re.lastIndex = 0
      let m
      while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++
          if (re.lastIndex > text.length) break
          continue
        }
        const start = m.index, end = m.index + m[0].length
        if (end < visFrom || start > visTo) continue   // 画面外はスキップ
        let style = ''
        if (fg) style += 'color:' + fg + ';'
        if (bg) style += 'background:' + bg + ';border-radius:2px;'
        if (bold) style += 'font-weight:bold;'
        let i = start
        while (i < end) {
          if (taken[i]) { i++; continue }
          let j = i
          while (j < end && !taken[j]) j++
          decorations.push(Decoration.mark({ attributes: { style } }).range(i, j))
          for (let k = i; k < j; k++) taken[k] = 1
          i = j
        }
      }
    })

    // 可視範囲の各行をたどって、ブロック区切り線・改行マークを付ける
    for (const r of ranges) {
      let pos = r.from
      while (pos <= r.to) {
        const line = doc.lineAt(pos)
        // ブロック分割ルール：マッチ行の上に区切り線（2行目以降）
        if (line.number >= 2) {
          for (const { re, color: c } of blockRulesParsed) {
            re.lastIndex = 0
            if (re.test(line.text)) {
              decorations.push(Decoration.line({ attributes: { style: 'border-top:1px solid ' + c + ';' } }).range(line.from))
              break
            }
          }
        }
        // 改行マーク：最終行以外の各行末（＝改行の位置）
        if (showWS && line.number < doc.lines) {
          decorations.push(Decoration.widget({ widget: newlineWidget, side: 1 }).range(line.to))
        }
        if (line.to + 1 > doc.length) break
        pos = line.to + 1
      }
    }

    // 1行目が空なら (無題…) のゴーストを表示（先頭は常に可視範囲に入る）
    if (untitledText && doc.lines >= 1 && doc.line(1).length === 0 && visFrom === 0) {
      decorations.push(Decoration.widget({ widget: new UntitledWidget(untitledText), side: 1 }).range(0))
    }

    decorations.sort((a, b) => a.from - b.from)
    return RangeSet.of(decorations, true)
  }

  const decoPlugin = ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = buildDecorations(view) }
    update(u) {
      // 文書変更・スクロール（可視範囲変更）時のみ作り直す
      if (u.docChanged || u.viewportChanged) this.decorations = buildDecorations(u.view)
    }
  }, { decorations: v => v.decorations })

  // Ctrl+F / Ctrl+N / 分割キーをキャプチャしてコールバックへ
  const captureKeys = [
    { key: 'Mod-f', run() { if (onCtrlF) onCtrlF(); return true } },
    { key: 'Mod-n', preventDefault: true, run() { if (onCtrlN) onCtrlN(); return true } },
  ]
  // Ctrl+F 以外の検索ショートカット（設定可能。既定 Ctrl+W）。
  // こちらは検索ボックスを出さずに、選択テキストでファイル内検索する（onSearchKey）。
  if (searchKey && searchKey !== 'Mod-f') captureKeys.push({ key: searchKey, preventDefault: true, run() { if (onSearchKey) onSearchKey(); return true } })
  if (splitToggleKey) captureKeys.push({ key: splitToggleKey, preventDefault: true, run() { if (onSplitToggle) onSplitToggle(); return true } })
  if (splitMoveKey)   captureKeys.push({ key: splitMoveKey,   preventDefault: true, run() { if (onSplitMove)   onSplitMove();   return true } })
  // エディタにフォーカスがある状態でEscapeを押したとき、エディタ内検索が開いていれば閉じる
  // （falseを返す＝エディタ標準のEscape処理（選択解除等）は妨げない）
  captureKeys.push({ key: 'Escape', run() { if (onEscape) onEscape(); return false } })
  const ctrlFKeymap = keymap.of(captureKeys)

  const view = new EditorView({
    state: EditorState.create({
      doc: initialDoc || '',
      extensions: [
        history(),
        // Enter は自動インデント無しの素の改行にする（次行に余計な空白が入らないように）
        keymap.of([{ key: 'Enter', run: insertNewline }, { key: 'Shift-Enter', run: insertNewline }]),
        keymap.of(wrapKeymap),
        keymap.of(deleteKeymap),
        pairDeleteFilter,
        wheelHandler,
        // タブは本物のタブ文字（\t）を挿入する（正規表現の \t がマッチするように）
        indentUnit.of('\t'),
        keymap.of([indentWithTab]),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        ctrlFKeymap,
        // drawSelection は使わず、ネイティブ選択(::selection)を使う。
        // これでハイライトの背景色より選択範囲の色が優先して表示される
        highlightActiveLine(),
        EditorView.lineWrapping,
        ...(showWS ? [highlightWhitespace()] : []),
        decoPlugin,
        searchHighlightField,
        EditorView.theme({
          '&':              { height: '100%', background: bg, color },
          '.cm-scroller':   { overflow: 'auto', fontFamily: font, fontSize: size, lineHeight: lh },
          '.cm-content':    { padding: '14px 10px', caretColor: color },
          '.cm-line':       { padding: '0 2px' },
          '.cm-nl-mark':    { color: color + '40' },
          '.cm-untitled':   { color: mixColor(color, bg), pointerEvents: 'none', userSelect: 'none' },
          '.cm-highlightSpace:before': { color: color + '40' },
          '.cm-highlightTab': { backgroundImage: 'none' },
          '.cm-highlightTab:before': { content: "'\\2192'", color: color + '40', position: 'absolute' },
          '&.cm-focused':   { outline: 'none' },
          '.cm-activeLine': { background: color + '0d' },
          '.cm-cursor':     { borderLeftColor: color },
          // 選択範囲はハイライトの背景色より優先（ネイティブ選択が文字背景の上に描画される）
          '.cm-content ::selection': { background: selBg + ' !important', color: selColor + ' !important' },
          '.cm-line::selection':     { background: selBg + ' !important', color: selColor + ' !important' },
          // IME変換中（未確定文字）は、変換中の文節をブラウザが内部的に「選択範囲」として
          // 描画することがあり、上の ::selection 上書きが変換中だけ混ざって背景色が
          // 微妙にちらつく原因になる。変換中はOS標準の選択色に戻して、ちらつきを防ぐ。
          '&.cm-ime-composing .cm-content ::selection': { background: 'Highlight !important', color: 'HighlightText !important' },
          '&.cm-ime-composing .cm-line::selection':     { background: 'Highlight !important', color: 'HighlightText !important' },
        }),
        EditorView.domEventHandlers({
          compositionstart(_, view) { view.dom.classList.add('cm-ime-composing') },
          compositionend(_, view) { view.dom.classList.remove('cm-ime-composing') },
        }),
        EditorView.updateListener.of(update => {
          if (update.focusChanged && onFocusChange) onFocusChange(update.view.hasFocus)
          if (update.docChanged && onChange) onChange(update.state.doc.toString())
          // クリック・矢印キーなどユーザー操作によるカーソル移動だけを通知する。
          // F3移動やジャンプ処理はプログラムからの選択変更（userEventが付かない）なので対象外。
          // これにより「検索ヒットの点滅」を、実際にユーザーがカーソルを動かしたときだけ止められる。
          if (onSelectionChange && update.selectionSet &&
              update.transactions.some(tr => tr.isUserEvent('select'))) {
            onSelectionChange()
          }
        }),
      ]
    }),
    parent
  })

  return {
    view,
    getValue: ()     => view.state.doc.toString(),
    setValue: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
    focus:    ()     => view.focus(),
    // 検索ヒットのハイライトを設定（query 空でクリア）。
    // opts: { bg, fg, selBg, selColor, curFrom } 現在ヒット(curFrom)は選択範囲の色にする。
    setSearchHighlight: (query, opts) => {
      const o = opts || {}
      view.dispatch({ effects: setSearchEffect.of({
        query: query || '', regex: !!o.regex, bg: o.bg || '', fg: o.fg || '',
        selBg: o.selBg || '', selColor: o.selColor || '',
        curFrom: (o.curFrom != null ? o.curFrom : -1),
      }) })
    },
    // 指定した文書位置の行を、画面分割の直後など「正規のCodeMirror更新サイクル」を経由して
    // スクロール表示する。scrollDOM.scrollTopを直接書き換える方式は、CodeMirrorの
    // 表示範囲（viewport）計算がまだ追いつかず一瞬何も描画されない不具合が起きるため、
    // 必ずこちらを使う
    scrollToPos: (pos, align) => {
      view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: align || 'start' }) })
    },
  }
}

window.createKamiEditor = createEditor
