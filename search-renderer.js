let currentFolder = null

window.kamiSearch.onFolderChanged(fp => { currentFolder = fp })

// エディタから開いたとき、選択していたテキストを検索ワードに自動入力する
window.kamiSearch.onInit(q => {
  if (!q) return
  const input = document.getElementById('search-main-input')
  input.value = q
  input.focus(); input.select()
})

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

document.getElementById('search-main-input').addEventListener('input', () => {
  document.getElementById('search-notes-results').style.display = 'none'
  document.getElementById('search-result-info').textContent = ''
})

document.getElementById('search-main-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') performAllSearch()
})

document.getElementById('search-all-btn').addEventListener('click', performAllSearch)

async function performAllSearch() {
  const query = document.getElementById('search-main-input').value.trim()
  if (!query) return
  if (!currentFolder) currentFolder = await window.kamiSearch.request('get-folder', {})
  if (!currentFolder) { document.getElementById('search-result-info').textContent = '箱を選んでください'; return }

  const includeSubfolders = document.getElementById('search-subfolders-check').checked
  document.getElementById('search-result-info').textContent = '検索中...'
  const results = await window.kamiSearch.searchNotes(currentFolder, query, includeSubfolders)

  const container = document.getElementById('search-notes-results')
  container.style.display = 'block'
  container.innerHTML = ''
  document.getElementById('search-result-info').textContent = results.length + ' 件ヒット'

  if (results.length === 0) {
    container.innerHTML = '<div class="empty">見つかりません</div>'
    return
  }

  results.forEach(r => {
    const div = document.createElement('div')
    div.className = 'search-note-item'

    let previewHtml = ''
    if (r.preview) {
      const qLower = query.toLowerCase()
      const previewLower = r.preview.toLowerCase()
      let startIdx = 0
      let matchIdx = previewLower.indexOf(qLower, startIdx)
      while (matchIdx !== -1) {
        previewHtml += esc(r.preview.substring(startIdx, matchIdx))
        previewHtml += '<mark>' + esc(r.preview.substring(matchIdx, matchIdx + query.length)) + '</mark>'
        startIdx = matchIdx + query.length
        matchIdx = previewLower.indexOf(qLower, startIdx)
      }
      previewHtml += esc(r.preview.substring(startIdx))
    }

    div.innerHTML = '<div class="search-note-name">' + esc(r.relPath || r.name) + '</div>' +
      (previewHtml ? '<div class="search-note-preview">' + previewHtml + '</div>' : '')

    div.addEventListener('click', () => {
      window.kamiSearch.request('open-note', { path: r.path, name: r.name, relPath: r.relPath })
    })
    container.appendChild(div)
  })
}

document.getElementById('search-main-input').focus()
