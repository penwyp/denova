// The catalog is a local projection of a validated workspace. Opening a source,
// filtering the index and reviewing a card never invoke the writing assistant.
const states = ['pending', 'approved', 'rejected']
const size = 36
const norm = text => text.normalize('NFKC').toLowerCase()
const normalizeSection = section => section.text.split(/\r\n?|\n/)
const node = (tag, text) => {
  const el = document.createElement(tag)
  el.textContent = text
  return el
}

export function searchCatalog(rows, {kind, arc, query = '', state}, reviews) {
  const terms = norm(query).trim().split(/\s+/).filter(Boolean)
  return rows.filter(row => {
    const card = row.card
    const review = reviews[card.id]
    return (!kind || card.kind === kind) && (!arc || row.arcs.has(arc)) &&
      (!state || (review?.state ?? 'pending') === state) &&
      terms.every(term => row.index.includes(term) ||
        (review && norm((review.body || '') + ' ' + review.note).includes(term)))
  })
}

export function catalog({$, t, on, confirm, notify, dirty, save, write}) {
  let data, rows, results, sections, lines, current
  let offset = 0
  let hits, term, hitIndex
  let changed = false
  const kindName = kind => t('type_' + kind) === t('unknown') ? kind : t('type_' + kind)
  const source = ref => lines.get(ref.s)[ref.l - sections.get(ref.s).start].trim()
  const state = card => data.reviews[card.id]?.state ?? 'pending'
  function options(id, title, values, label) {
    const select = $(id)
    const saved = select.value
    select.replaceChildren(new Option(t(title),''), ...values.map(key => new Option(label(key),key)))
    select.value = values.includes(saved) ? saved : ''
  }
  function metrics() {
    const decisions = Object.values(data.reviews)
    $('libName').textContent = data.title
    $('libCredit').textContent = [data.author, data.sourceHash.slice(0,12)].filter(Boolean).join('  /  ')
    $('libCount').textContent = [data.sections.length + ' ' + t('sectionUnit'),
      data.cards.length + ' ' + t('cardUnit'), ...states.slice(1).map(key =>
        decisions.filter(item => item.state === key).length + ' ' + t(key))].join('   ·   ')
  }
  function render() {
    if (!data) return
    metrics()
    options('cardKind','allKinds',[...new Set(data.cards.map(card => card.kind))],kindName)
    options('libArc','allArcs',[...new Set(data.sections.map(section => section.arc))].filter(Boolean),s => s)
    options('libState','anyReview',states,t)
    list()
    if (!changed) detail(current)
  }
  function attach(bundle) {
    data = bundle
    sections = new Map(data.sections.map(s => [s.id,s]))
    lines = new Map(data.sections.map(s => [s.id,normalizeSection(s)]))
    rows = data.cards.map(card => ({
      card, arcs:new Set(card.refs.map(ref => sections.get(ref.s).arc)),
      index:norm([card.id,card.title,...card.tags,card.body,...card.refs.map(ref => ref.s + ' L' + ref.l)].join(' ')),
    }))
    $('sourceChoice').replaceChildren(...data.sections.map(s => new Option(s.id + '  ' + s.title,s.id)))
    $('libDesk').hidden = $('libStats').hidden = $('bundleExport').hidden = $('feedback').hidden = false
    $('libEmpty').hidden = true
    $('returnEnd').hidden = !write
    $('lineQuery').value = ''
    clearHits()
    reset()
    render()
  }
  function reset() {
    for (const id of ['cardKind','libArc','libState','libQuery']) $(id).value = ''
    results = rows
    offset = 0
    current = rows[0]?.card
    setChanged(false)
  }
  function list() {
    const stack = $('libResults')
    stack.replaceChildren()
    $('libPosition').textContent = results.length
      ? (offset+1) + '–' + Math.min(offset+size,results.length) + ' / ' + results.length : '0'
    $('listBack').disabled = offset <= 0
    $('listMore').disabled = offset+size >= results.length
    for (const { card } of results.slice(offset,offset+size)) {
      const button = node('button','')
      const code = card.refs[0]?.s
      button.append(node('small',[kindName(card.kind),code,t(state(card))].filter(Boolean).join('  ·  ')),
        node('span',card.title))
      button.setAttribute('aria-pressed', String(card === current))
      on(button, async () => {
        if (!await canLeave()) return
        detail(card)
        list()
        if (window.innerWidth <= 740) $('cardDetail').scrollIntoView({block:'nearest'})
      })
      stack.append(button)
    }
  }
  function setChanged(value) {
    changed = value
    dirty('review',value)
    $('saveCard').classList.toggle('unsaved',value)
    $('useCard').disabled = $('openTask').disabled = value || !current || state(current) !== 'approved'
    for (const id of ['cardKind','libArc','libState','libQuery']) $(id).disabled = value
  }
  async function canLeave() {
    return !changed || await confirm(t('leaveCard'), t('loseCard'))
  }
  function filter() {
    results = searchCatalog(rows,{kind:$('cardKind').value,arc:$('libArc').value,
      state:$('libState').value,query:$('libQuery').value},data.reviews)
    offset = 0
    detail(results[0]?.card)
    list()
  }
  function detail(card) {
    current = card
    $('cardDetail').hidden = !card
    $('noCard').hidden = !!card
    setChanged(false)
    if (!card) return
    const decision = data.reviews[card.id]
    $('cardTitle').textContent = card.title
    $('cardMeta').textContent = kindName(card.kind) + '   /   ' + card.id
    $('reviewState').textContent = t(state(card))
    $('cardBody').textContent = $('revBody').value = decision?.body ?? card.body
    $('originalRecord').hidden = !decision?.body
    $('cardBase').textContent = decision?.body ? card.body : ''
    $('reviewEdit').open = $('originalRecord').open = false
    $('reviewNote').value = decision?.note ?? ''
    $('cardTags').replaceChildren(...card.tags.map(tag => {
      const btn = node('button',tag)
      on(btn,async () => {
        if (!await canLeave()) return
        reset()
        $('libQuery').value = tag
        filter()
      })
      return btn
    }))
    $('cardRefs').replaceChildren(...card.refs.map(ref => {
      const btn = node('button','')
      const chapter = sections.get(ref.s)
      btn.append(node('small', [ref.s,chapter.title,'L'+ref.l].join('   ·   ')),
        node('span',source(ref)))
      on(btn, () => showSource(ref.s,ref.l))
      return btn
    }))
    if (!card.refs.length) $('cardRefs').textContent = t('noSource')
    $('useCard').hidden = $('openTask').hidden = !write
    $('nextCard').disabled = results.at(-1)?.card === current
  }
  function clearHits() {
    hits = []
    term = ''
    hitIndex = -1
    $('hitNumber').textContent = ''
  }
  function findLine(step) {
    const search = norm($('lineQuery').value.trim())
    if (!search) return clearHits()
    if (term !== search) {
      clearHits()
      term = search
      for (const section of data.sections) {
        lines.get(section.id).forEach((text,i) => {
          if (norm(text).includes(search)) hits.push({s:section.id,l:section.start+i})
        })
      }
      if (step < 0) hitIndex = 0
    }
    if (!hits.length) {
      $('hitNumber').textContent = t('notInText')
      return
    }
    hitIndex = (hitIndex + step + hits.length) % hits.length
    const ref = hits[hitIndex]
    showSource(ref.s,ref.l,true)
    $('hitNumber').textContent = (hitIndex+1)+' / '+hits.length
  }
  function showSource(id, line, keepHits = false) {
    if (!keepHits) clearHits()
    $('sourceSearch').hidden = false
    const chapter = sections.get(id) || data.sections[0]
    $('sourceTitle').textContent = chapter.arc || chapter.title
    $('sourceChoice').hidden = false
    $('sourceChoice').value = chapter.id
    const index = data.sections.indexOf(chapter)
    $('sectionPrev').disabled = index === 0
    $('sectionNext').disabled = index === data.sections.length - 1
    $('toChapter').hidden = !write
    const body = $('sourceBody')
    body.replaceChildren()
    const focus = line ?? chapter.start
    for (const [i,text] of lines.get(chapter.id).entries()) {
      const n = chapter.start + i
      if (text || n === focus) body.append(node(n === focus ? 'mark':'span',n + '  ' + text + '\n'))
    }
    if (!$('sourceDialog').open) $('sourceDialog').showModal()
    body.querySelector('mark')?.scrollIntoView({block:'center'})
  }
  for (const id of ['reviewNote','revBody']) $(id).oninput = () => setChanged(true)
  for (const [i,id] of ['saveCard','approveCard','rejectCard'].entries()) on(id, async () => {
    const body = $('revBody').value.trim()
    if (!body) return notify(t('EMPTY'),true)
    const review = {state:states[i],note:$('reviewNote').value}
    if (body !== current.body) review.body = body
    const updates = {...data.reviews,[current.id]:review}
    await save(updates)
    data.reviews = updates
    metrics()
    detail(current)
    list()
    notify(t('reviewSaved'))
  })
  for (const id of ['cardKind','libArc','libState','libQuery']) on(id,filter,id === 'libQuery' ? 'input':'change')
  for (const [id,step] of [['listBack',-size],['listMore',size]]) on(id,async () => {
    if (!await canLeave()) return
    offset += step
    detail(results[offset]?.card)
    list()
    $('libResults').scrollTop = 0
  })
  on('libReset',async () => { if (await canLeave()) { reset(); filter() } })
  on('nextCard',async () => {
    if (!await canLeave()) return
    const i = results.findIndex(row => row.card === current) + 1
    if (!results[i]) return
    offset = Math.floor(i/size)*size
    detail(results[i].card)
    list()
    $('libResults').querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'})
  })
  on('readSource', () => showSource())
  on('findEarlier', () => findLine(-1))
  on('findLater', () => findLine(1))
  $('lineQuery').oninput = clearHits
  $('lineQuery').onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      findLine(event.shiftKey ? -1 : 1)
    }
  }
  on('sourceOpen', () => showSource(current.refs[0]?.s,current.refs[0]?.l))
  on('sourceClose', () => $('sourceDialog').close())
  on('sourceChoice', () => showSource($('sourceChoice').value),'change')
  for (const [id,step] of [['sectionPrev',-1],['sectionNext',1]]) on(id,() => {
    showSource(data.sections[$('sourceChoice').selectedIndex + step].id)
  })
  on('showPlan', () => {
    $('sourceSearch').hidden = $('sourceChoice').hidden = $('toChapter').hidden = true
    $('sectionPrev').disabled = $('sectionNext').disabled = true
    $('sourceTitle').textContent = t('showPlan')
    $('sourceBody').textContent = data.plan
    $('sourceDialog').showModal()
    $('sourceBody').scrollTop = 0
  })
  const tail = () => data.sections.findLast(s => /^C\d+$/.test(s.id)) || data.sections.at(-1)
  on('returnEnd', () => write('next',tail()))
  on('toChapter', () => {
    $('sourceDialog').close()
    return write('edit',sections.get($('sourceChoice').value))
  })
  for (const id of ['useCard','openTask']) on(id, () => {
    if (changed || state(current) !== 'approved') return
    return write(id,tail(),{title:current.title,body:data.reviews[current.id].body ?? current.body})
  })
  return { attach, render }
}
