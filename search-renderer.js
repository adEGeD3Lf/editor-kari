let searchMode = 'file' // 'file' or 'all'
let currentFolder = null

window.kamiSearch.onFolderChanged(fp => { currentFolder = fp })

// Ctrl+F 起動時に、エディタで選択していたテキストを検索ワードに自動入力する
window.kamiSearch.onInit(q => {
  if (!q) return
  const input = document.getElementById('search-main-input')
  input.value = q
  input.focus(); input.select()
  if (searchMode === 'file') fileQuery()
})

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

document.querySelectorAll('.search-mode-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    searchMode = tab.dataset.smode
    document.querySelectorAll('.search-mode-tab').forEach(t => t.classList.toggle('active', t.dataset.smode === searchMode))

    const isFile = searchMode === 'file'
    document.getElementById('search-prev').style.display = isFile ? '' : 'none'
    document.getElementById('search-next').style.display = isFile ? '' : 'none'
    document.getElementById('search-all-btn').style.display = isFile ? 'none' : ''
    document.getElementById('search-subfolders-row').style.display = isFile ? 'none' : 'flex'

    document.getElementById('search-result-info').textContent = ''
    document.getElementById('search-notes-results').style.display = 'none'
    document.getElementById('search-main-input').focus()

    if (isFile) fileQuery()
  })
})

function updateFileInfo(r) {
  if (!r || r.count === 0) document.getElementById('search-result-info').textContent = '見つかりません'
  else document.getElementById('search-result-info').textContent = r.current + ' / ' + r.count + ' 件'
}

async function fileQuery() {
  const query = document.getElementById('search-main-input').value
  if (!query) { document.getElementById('search-result-info').textContent = ''; return }
  const r = await window.kamiSearch.request('file-query', { query })
  updateFileInfo(r)
}

async function fileNav(dir) {
  const r = await window.kamiSearch.request('file-nav', { dir })
  updateFileInfo(r)
}

document.getElementById('search-main-input').addEventListener('input', () => {
  if (searchMode === 'file') {
    fileQuery()
  } else {
    document.getElementById('search-notes-results').style.display = 'none'
    document.getElementById('search-result-info').textContent = ''
  }
})

document.getElementById('search-main-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    if (searchMode === 'file') {
      fileNav(e.shiftKey ? 'prev' : 'next')
    } else {
      performAllSearch()
    }
  }
})

document.getElementById('search-next').addEventListener('click', () => fileNav('next'))
document.getElementById('search-prev').addEventListener('click', () => fileNav('prev'))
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
