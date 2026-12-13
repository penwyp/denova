import { loadIndex, publishEdition, readEdition, saveEdition, staleIds } from './archive.mjs'

const visibleKinds = ['fact', 'claim', 'promise']
const kinds = [...visibleKinds, 'secret']

function node(tag, text, className) {
  const element = document.createElement(tag)
  if (text !== undefined) element.textContent = text
  if (className) element.className = className
  return element
}

/** Bind one studio's edition history, evidence editor and read-only local reader. */
export function editions({ client, $, t, on, confirm, notify, edit, download, dirty, getChapter }) {
  let index, selected, pending, saved, dateFormat
  let requestId = 0
  let published = []

  function addCard(fact = {}) {
    const card = node('div', '', 'fact')
    const row = node('div', '', 'line')
    const kind = node('select')
    kind.dataset.label = 'evidence'
    kind.setAttribute('aria-label', t('evidence'))
    for (const name of kinds) {
      const option = new Option(t(name), name)
      option.dataset.t = name
      kind.add(option)
    }
    kind.value = fact.kind ?? 'fact'
    function field(name, tag = 'input') {
      const input = node(tag)
      input.dataset.ph = input.dataset.label = name
      input.placeholder = t(name)
      input.setAttribute('aria-label', t(name))
      input.value = fact[name] ?? ''
      return input
    }
    const remove = node('button', t('remove'), 'bad')
    remove.dataset.t = 'remove'
    on(remove, () => { card.remove(); dirty() })
    row.append(kind, field('who'), remove)
    card.append(row, field('text'), field('quote', 'textarea'))
    $('facts').append(card)
    return card
  }

  function snapshot() {
    const facts = Array.from($('facts').children, card => {
      const [kind, who, text, quote] = card.querySelectorAll('select, input, textarea')
      return { kind: kind.value, who: who.value, text: text.value, quote: quote.value }
    })
    return { parentId: $('parent').value || null, branch: $('branch').value.trim(), note: $('note').value, facts }
  }

  function render() {
    $('submission').textContent = $('body').value
    $('archiveTitle').textContent = $('title').value.trim() || t('unnamed')
    if (index && dateFormat?.resolvedOptions().locale !== document.documentElement.lang) {
      history()
      if (!published.length) $('readerText').textContent = t('unpublished')
    }
  }

  function reset({ parentId = null, branch = 'main', facts = [], note = '' } = {}) {
    saved = pending = undefined
    $('branch').value = branch
    $('note').value = note
    $('facts').replaceChildren()
    for (const fact of facts) addCard(fact)
    parents(parentId)
    render()
  }

  function label(entry, stale) {
    const status = [entry.publishedAt && t('live'), stale.has(entry.id) && t('stale')]
    return [entry.title, entry.branch, dateFormat.format(new Date(entry.createdAt)), ...status].filter(Boolean).join(' · ')
  }

  function parents(id = $('parent').value) {
    const select = $('parent')
    const branch = $('branch').value.trim()
    const stale = index ? staleIds(index) : new Set()
    select.replaceChildren(new Option(t('empty'), ''))
    for (const entry of [...(index?.entries ?? [])].reverse()) {
      if (entry.branch !== 'main' && entry.branch !== branch) continue
      const option = new Option(label(entry, stale), entry.id)
      option.disabled = entry.branch === branch && stale.has(entry.id)
      select.add(option)
    }
    // Retain a missing reference until the author chooses a replacement explicitly.
    if (id && !Array.from(select.options).some(option => option.value === id)) {
      const missing = new Option(t('NOT_FOUND'), id)
      missing.disabled = true
      select.add(missing)
    }
    select.value = id ?? ''
  }

  function history() {
    dateFormat = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'short', timeStyle: 'medium' })
    parents()
    const stale = staleIds(index)
    const list = $('editions')
    list.replaceChildren()
    if (!index.entries.length) list.append(node('small', t('noEdition')))
    for (const entry of [...index.entries].reverse()) {
      const button = node('button', label(entry, stale), 'entry')
      button.setAttribute('aria-pressed', String(entry.id === selected?.id))
      on(button, () => inspect(entry))
      list.append(button)
    }
    $('publish').disabled = !selected || selected.branch !== 'main' ||
      stale.has(selected.id) || index.entries.some(entry => entry.id === selected.id && entry.publishedAt)
    $('fork').disabled = selected?.branch !== 'main'
  }

  async function inspect(entry) {
    const request = ++requestId
    selected = undefined
    $('editionView').hidden = true
    const edition = await readEdition(client, entry)
    if (request !== requestId) return
    selected = edition
    $('editionTitle').textContent = edition.title
    $('hash').textContent = [edition.branch, edition.createdAt, 'SHA-256 ' + entry.sha256].join(' · ')
    $('verified').textContent = edition.body
    $('handoff').textContent = edition.note
    $('approvedFacts').replaceChildren()
    for (const fact of edition.facts ?? []) {
      const card = node('div', '', 'fact')
      const kind = node('small', t(fact.kind))
      kind.dataset.t = fact.kind
      card.append(kind)
      if (fact.who) card.append(node('small', ' · ' + fact.who))
      card.append(node('p', fact.text), node('blockquote', fact.quote))
      $('approvedFacts').append(card)
    }
    $('editionView').hidden = false
    history()
  }

  async function refresh() {
    index = await loadIndex(client)
    const entry = index.entries.find(item => item.id === selected?.id)
    if (entry) await inspect(entry)
    else {
      requestId++
      selected = undefined
      $('editionView').hidden = true
      history()
    }
    render()
  }

  function draft() {
    return { chapter: getChapter(), title: $('title').value.trim(), body: $('body').value, ...snapshot() }
  }

  on('saveEdition', async () => {
    if (!index) await refresh()
    const content = draft()
    if (!content.body.trim() || !content.title) return notify(t('saveFirst'), true)
    const signature = JSON.stringify(content)
    if (!await confirm(t('confirmTitle'), t('confirmDetail'))) return
    if (signature !== JSON.stringify(draft())) return notify(t('DOCUMENT_CONFLICT'), true)
    // A lost response must be retried with the exact same ID and approval time.
    if (pending?.signature !== signature) {
      pending = { signature, edition: { ...content, id: crypto.randomUUID(), createdAt: new Date().toISOString() } }
    }
    const attempt = pending
    index = await saveEdition(client, index, attempt.edition)
    if (pending !== attempt) return history()
    saved = attempt
    await inspect(index.entries.find(entry => entry.id === saved.edition.id))
    notify(t('editionSaved'))
  })
  on('reload', refresh)
  on('addFact', () => {
    const card = addCard()
    card.querySelector('input').focus()
    dirty()
  })
  for (const id of ['facts', 'note']) $(id).addEventListener('input', () => dirty())
  $('branch').addEventListener('change', () => parents())
  on('publish', async () => {
    const entry = selected
    if (!entry || !await confirm(t('publish'), t('publishDetail'))) return
    index = await publishEdition(client, index, entry.id)
    history()
    notify(t('live'))
  })
  on('fork', () => edit(selected, true))
  on('revise', () => edit(selected, false))
  on('export', () => download('chapter-' + selected.id + '.txt', selected.body))

  async function evidence() {
    const { parentId, branch } = snapshot()
    if (!parentId) return []
    // Search and send must see changes from other panels, even before the next manual reload.
    const current = await loadIndex(client)
    const byId = new Map(current.entries.map(entry => [entry.id, entry]))
    const stale = staleIds(current)
    const cards = []
    for (let entry = byId.get(parentId); entry; entry = byId.get(entry.parentId)) {
      if (entry.branch !== branch && entry.branch !== 'main') break
      if (stale.has(entry.id)) continue
      const edition = await readEdition(client, entry)
      for (const fact of edition.facts ?? []) {
        if (visibleKinds.includes(fact.kind)) cards.push({ ...fact, title: entry.title, sourceId: entry.id })
      }
    }
    return cards
  }

  async function showPage(position) {
    const entry = published[position]
    $('readerTitle').textContent = ''
    $('readerText').textContent = entry ? '' : t('unpublished')
    $('readerPosition').textContent = entry ? (position + 1) + ' / ' + published.length : ''
    $('prev').disabled = position <= 0
    $('next').disabled = position >= published.length - 1
    if (!entry) return
    $('published').value = entry.id
    const edition = await readEdition(client, entry)
    if ($('published').value !== entry.id) return
    $('readerTitle').textContent = edition.title
    $('readerText').textContent = edition.body
    $('readerText').scrollTop = 0
  }

  async function readPublished() {
    const current = await loadIndex(client)
    const select = $('published')
    const previous = select.value
    // Keep each chapter's first position while replacing only its explicitly released text.
    const chapters = new Map()
    for (const entry of current.entries) {
      if (entry.branch !== 'main') continue
      if (!chapters.has(entry.chapter) || entry.publishedAt) chapters.set(entry.chapter, entry)
    }
    published = [...chapters.values()].filter(entry => entry.publishedAt)
    select.replaceChildren(...published.map(entry => new Option(entry.title, entry.id)))
    select.hidden = published.length === 0
    await showPage(Math.max(0, published.findIndex(entry => entry.id === previous)))
  }
  on('published', () => showPage($('published').selectedIndex), 'change')
  on('prev', () => showPage($('published').selectedIndex - 1))
  on('next', () => showPage($('published').selectedIndex + 1))
  on('font', () => $('font').setAttribute('aria-pressed', String($('readerText').classList.toggle('large'))))

  return {
    refresh, render, readPublished, evidence, reset, snapshot,
    get lastId() {
      return saved && saved.signature === JSON.stringify(draft()) ? saved.edition.id : null
    },
  }
}
