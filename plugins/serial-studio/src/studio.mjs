import { connect } from '../client.mjs'
import { generate } from './agent.mjs'
import { readBook, readChapter, assertFresh, appendChapter } from './manuscript.mjs'
import { buildPrompt, rankFacts, reviewDraft } from './context.mjs'
import { fail, mergeCandidate, privateDoc, additionFor } from './workspace.mjs'
import { editions } from './editions.mjs'
import { library } from './library.mjs'
import { outlineView } from './outline-view.mjs'

const $ = id => document.getElementById(id)
const val = id => $(id).value
const put = (id, value) => { $(id).value = value }
const count = value => Array.from(value).length
const excerpt = text => Array.from(text.slice(-2401)).slice(-1200).join('')
const client = await connect()
const pending = new Set()
const draft = privateDoc(client, 'working')
const fields = ['title', 'body', 'tail', 'goal', 'rules', 'stop', 'pov', 'words', 'mode', 'result']
let chapterId = crypto.randomUUID()
let manual = false
let book = null
let position = -1
let projectFile = null
let undoSnapshot = null
let candidate = null
let variants = []
let selected = []
let running = null
let labels = {}
let permissions = {}
const t = key => Object.hasOwn(labels, key) ? labels[key] : labels.unknown
const capable = key => {
  const state = permissions[key]
  return state?.implemented && state.granted && state.applicable && state.configured
}

function notify(text, warn = false) {
  $('notice').classList.toggle('warn', warn)
  $('notice').textContent = text
}
function handle(error) {
  console.warn('Serial Studio operation failed', error.code || error.name)
  notify(t(error.code), true)
}
// Serialize operations across the whole panel. Author input remains available
// during saves, but a pending load must never replace newly typed text.
let operating = true
function reading(value) {
  for (const panel of document.querySelectorAll('header,main')) panel.inert = value
}
function on(target, fn, event = 'click') {
  const el = typeof target === 'string' ? $(target) : target
  el.addEventListener(event, async e => {
    if (operating || running) return
    operating = true
    const loading = ['file', 'resume', 'read', 'apply', 'searchBtn', 'saveEdition', 'bundleFile', 'nativeFill', 'nativeExport', 'bundleRoll', 'bundleExport', 'saveCard', 'approveCard', 'rejectCard'].includes(el.id)
    if (loading) { reading(true); client.setState({busy:true,dirty:pending.size > 0}) }
    try { await fn(e) } catch (err) { handle(err) }
    finally {
      if (loading) { reading(false); client.setState({busy:false,dirty:pending.size > 0}) }
      operating = false
    }
  })
}
function dirty(name = 'draft', value = true) {
  if (value) pending.add(name)
  else pending.delete(name)
  client.setState({ busy: Boolean(running), dirty: pending.size > 0 })
  $('saveDraft').classList.toggle('unsaved', pending.has('draft'))
}

async function appearance() {
  const lang = client.context.locale === 'zh-CN' ? 'zh-CN' : 'en-US'
  // The host also emits appearance updates when a panel changes its busy
  // state. Reapplying static labels would replace the active book title.
  if (labels.brand && document.documentElement.lang === lang) {
    document.documentElement.dataset.theme = client.context.theme
    return
  }
  const strings = await (await fetch('./locales/' + lang + '.json')).json()
  if ((client.context.locale === 'zh-CN' ? 'zh-CN' : 'en-US') !== lang) return
  labels = strings
  document.documentElement.lang = lang
  document.documentElement.dataset.theme = client.context.theme
  document.title = t('brand')
  document.querySelector('nav').setAttribute('aria-label', t('brand'))
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t)
  for (const el of document.querySelectorAll('[data-label]')) el.setAttribute('aria-label', t(el.dataset.label))
  for (const el of document.querySelectorAll('[data-ph]')) el.placeholder = t(el.dataset.ph)
}
function confirm(title, detail, payload = '') {
  if ($('modal').open) return Promise.resolve(false)
  $('question').textContent = title
  $('detail').textContent = detail
  put('payload', payload)
  $('payload').hidden = $('copyPrompt').hidden = !payload
  $('modal').returnValue = 'no'
  $('modal').showModal()
  $('no').focus()
  return new Promise(resolve => $('modal').addEventListener('close', () => {
    const approved = $('modal').returnValue === 'yes'
    put('payload', '')
    resolve(approved)
  }, {once:true}))
}
$('yes').onclick = () => $('modal').close('yes')
$('no').onclick = () => $('modal').close('no')

function copy(id) {
  if (!val(id)) fail('EMPTY')
  $(id).select()
  if (!document.execCommand('copy')) fail('COPY_ERROR')
  notify(t('copied'))
}
function download(filename, content) {
  if (!content.trim()) fail('EMPTY')
  const url = URL.createObjectURL(new Blob([content], {type:'text/plain;charset=utf-8'}))
  const link = document.createElement('a')
  link.href = url
  link.download = filename.replace(/[\\/:*?"<>|]/g, '_')
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
  notify(t('readyExport'))
}

const api = { client, $, t, on, capable, confirm, notify, download, dirty, runModel }
const archive = editions({ ...api, edit, getChapter: () => chapterId })
const outline = outlineView(api)
const shelf = library(api, { pending, refresh:refreshSaved, write:useLibrary })
async function refreshSaved() {
  await Promise.all([draft.read(),archive.refresh(),outline.init()])
  render()
}
async function useLibrary(action, chapter, card) {
  const text = card ? card.title + '\n' + card.body : ''
  if (action === 'useCard') {
    const next = [val('rules'),text].filter(Boolean).join('\n')
    if (count(next) > 16000) fail('contextTooLong')
    put('rules',next)
    markChanged()
  } else {
    if (!await mayReplace()) return
    const body = chapter.text.replace(/\r\n?/g,'\n').trimEnd()
    const prose = body.startsWith(chapter.title+'\n') ? body.slice(chapter.title.length+1) : body
    loadChapter(action === 'edit'
      ? {chapter:'source-' + chapter.id,title:chapter.title,body:prose}
      : {tail:excerpt(prose)})
    $('fileRow').hidden = true
    if (card) { put('title',card.title); put('goal',card.body) }
  }
  dirty()
  page('Write')
  render()
  notify(t('checkBrief'))
}
function page(name) {
  for (const tab of ['Write', 'Outline', 'Archive', 'Reader', 'Library']) {
    const active = name === tab
    $(tab.toLowerCase()).hidden = !active
    $('to' + tab).setAttribute('aria-current', active ? 'page' : 'false')
  }
  document.querySelector('header .tools').hidden = name === 'Reader' || name === 'Library'
  notify('')
  window.scrollTo(0,0)
}
on('toLibrary', () => page('Library'))
on('toWrite', () => page('Write'))
on('toOutline', () => page('Outline'))
on('toArchive', () => { archive.render(); page('Archive') })
on('edit', () => page('Write'))
on('toReader', async () => {
  await archive.readPublished()
  page('Reader')
})

function render() {
  $('total').textContent = count(val('body')) + ' ' + t('units')
  $('scope').textContent = t(manual ? 'manual' : 'auto')
  $('tailSize').textContent = count(val('tail')) + ' / 4,000'
  $('source').textContent = projectFile?.path ?? t('local')
  $('apply').hidden = !projectFile || !capable('project.content.write')
  $('undo').disabled = !undoSnapshot || !!val('result') || val('body') !== undoSnapshot.after
  $('aiHint').textContent = t(capable('agents.run') ? 'requestHint' : 'offline')
  $('generate').disabled = $('extract').disabled = !capable('agents.run')
  $('resume').disabled = !draft.exists
  const result = val('result')
  $('resultCount').textContent = count(result) + ' ' + t('units')
  const flags = reviewDraft({tail:val('tail'),candidate:result,rules:val('rules'),stop:val('stop')})
  const blocked = candidate?.partial || candidate?.stale
  const status = candidate?.partial ? t('partial') : candidate?.stale ? t('CANDIDATE_STALE') : flags.map(t).join(' · ')
  $('checks').textContent = status
  $('accept').disabled = !result.trim() || !!blocked || !['continue','rewrite'].includes(val('mode'))
  $('discard').disabled = $('copy').disabled = !result
  $('alt').disabled = !result || !!blocked
}

function clearSelection() {
  selected = []
  $('matches').replaceChildren()
}
function resetCandidate() {
  candidate = null
  put('result','')
}
function markChanged() {
  if (candidate) candidate.stale = true
  for (const item of variants) item.stale = true
  if (undoSnapshot) undoSnapshot.stale = true
}
function resetTail() {
  manual = false
  put('tail',excerpt(val('body')))
}
function loadChapter({title, body, chapter, link, tail, file = null}) {
  chapterId = chapter ?? crypto.randomUUID()
  projectFile = file
  undoSnapshot = null
  for (const id of fields) put(id, '')
  put('mode','continue')
  put('words','600')
  put('title',title ?? '')
  put('body',body ?? '')
  if (tail) { manual = true; put('tail',tail) }
  else resetTail()
  resetCandidate()
  variants = []
  renderVariants()
  clearSelection()
  archive.reset(link)
  render()
}
const mayReplace = () => !pending.has('draft') || confirm(t('replace'), t('lose'))

async function edit(edition, fork) {
  if (!await mayReplace()) return
  const branch = fork ? t('privateFork') + '-' + crypto.randomUUID().slice(0,6) : edition.branch
  loadChapter(fork
    ? {tail:excerpt(edition.body),link:{parentId:edition.id,branch}}
    : {...edition,link:edition})
  $('fileRow').hidden = true
  dirty()
  page('Write')
}
on('newChapter', async () => {
  if (!await confirm(t('next'), t('nextDetail'))) return
  const link = {branch:val('branch'),parentId:archive.lastId}
  loadChapter({tail:excerpt(val('body')),link})
  $('fileRow').hidden = true
  dirty()
  $('title').focus()
})
on('choose', () => $('file').click())
function openImported(index) {
  const row = book.chapters[index]
  position = index
  put('chapter',String(index))
  const title = row.title || t('unnamed') + ' ' + (index+1)
  loadChapter({...row,title,chapter:book.ids[index]})
  $('fileRow').hidden = false
  notify([book.encoding,book.chapters.length + ' ' + t('chapters'),t('draftDetached')].join(' · '))
}
on('file', async () => {
  const file = $('file').files[0]
  put('file','')
  if (!file || !await mayReplace()) return
  const imported = await readBook(file)
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  const key = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('')
  book = {...imported,ids:imported.chapters.map((_,i) => 'import-' + key + '-' + i)}
  $('chapter').replaceChildren(...book.chapters.map(({title},i) => new Option((i+1)+' · '+(title || t('unnamed')),String(i))))
  openImported(book.chapters.length-1)
  outline.setBook(book.chapters)
  dirty('draft',false)
}, 'change')
on('chapter', async () => {
  const next = Number(val('chapter'))
  put('chapter',String(position))
  if (await mayReplace()) {
    openImported(next)
    dirty('draft',false)
  }
}, 'change')
on('project', () => {
  if (!capable('project.content.read')) fail('readOnly')
  $('pathRow').hidden = !$('pathRow').hidden
  if (!$('pathRow').hidden) $('path').focus()
})
on('read', async () => {
  if (!await mayReplace()) return
  const path = val('path').trim()
  const {content,revision} = await readChapter(client,path)
  const original = content.replace(/\r\n?/g,'\n')
  const header = original.match(/^(?:#{1,6}\s+)?(第[^\n]{1,100}[章回节][^\n]*|Chapter [^\n]+)\n+/i)
  const title = header?.[1] || path.split('/').pop().replace(/\.[^.]+$/,'')
  const body = original.slice(header?.[0].length ?? 0)
  loadChapter({ title, body, chapter:path, file:{path,revision,body} })
  $('fileRow').hidden = true
  dirty('draft',false)
})
on('apply', async () => {
  if (!projectFile) fail('CHAPTER_PATH')
  const {path,revision,body} = projectFile
  const submitted = val('body')
  const added = additionFor(body,submitted)
  if (!await confirm(t('apply'),path+'\n'+t('applyDetail'),added)) return
  const saved = await appendChapter(client,path,revision,added)
  projectFile = {path,revision:saved.revision,body:submitted}
  undoSnapshot = null
  render()
  notify(t('appended'))
})
on('resetTail', () => { resetTail(); markChanged(); dirty(); render() })
on('copyDraft', () => copy('body'))
on('copy', () => copy('result'))
$('copyPrompt').onclick = () => {
  try { copy('payload') } catch (error) { handle(error) }
}
on('discard', () => { resetCandidate(); dirty(); render() })

for (const id of fields) $(id).addEventListener('input', () => {
  if (id === 'body' && !manual) resetTail()
  if (id === 'tail') manual = true
  if (id === 'result') candidate = {mode:val('mode')}
  else markChanged()
  dirty()
  render()
})
for (const id of ['branch','parent']) $(id).addEventListener('input', () => {
  clearSelection()
  markChanged()
  dirty()
  render()
})

async function prompt() {
  if (projectFile) await assertFresh(client,projectFile.path,projectFile.revision)
  if (selected.length) {
    const current = await archive.evidence()
    if (!selected.every(card => current.some(item => item.sourceId === card.sourceId &&
      ['text','quote','kind','who'].every(key => item[key] === card[key])))) fail('staleLookup')
  }
  return buildPrompt({ ...Object.fromEntries(fields.map(id => [id,val(id)])),facts:selected })
}
on('preview',async () => { await confirm(t('preview'), t('promptHelp'),await prompt()) })
on('searchBtn',async () => {
  clearSelection()
  markChanged()
  const matches = rankFacts(await archive.evidence(),val('search'))
  if (!matches.length) $('matches').textContent = t('noFacts')
  for (const card of matches) {
    const label = document.createElement('label')
    const check = document.createElement('input')
    check.type = 'checkbox'
    const kind = document.createElement('span')
    kind.dataset.t = card.kind
    kind.textContent = t(card.kind)
    label.append(check, kind, document.createTextNode([card.title,card.who,card.text,'“'+card.quote+'”'].filter(Boolean).join(' · ')))
    check.onchange = () => {
      selected = check.checked ? [...selected,card] : selected.filter(item => item !== card)
      markChanged()
      render()
    }
    $('matches').append(label)
  }
  render()
})

async function runModel(cancelId, work) {
  if (running) return
  const abort = new AbortController()
  running = abort
  // Keep cancellation available while fixing the exact source of this request.
  const locked = [...document.querySelectorAll('button:enabled,input:enabled,select:enabled,textarea:enabled')]
    .filter(el => el.id !== cancelId)
  locked.forEach(el => { el.disabled = true })
  $(cancelId).hidden = false
  $(cancelId).onclick = () => abort.abort()
  client.setState({busy:true,dirty:pending.size > 0})
  notify(t('thinking'))
  try { return await work(abort.signal) }
  finally {
    running = null
    locked.forEach(el => { el.disabled = false })
    $(cancelId).hidden = true
    $(cancelId).onclick = null
    client.setState({busy:false,dirty:pending.size > 0})
    render()
  }
}
on('generate',async () => {
  if (val('result') && !await confirm(t('taskDiscard'),t('keepHint'))) return
  await runModel('cancel', async signal => {
    const input = await prompt()
    resetCandidate()
    candidate = {mode:val('mode'),partial:true}
    dirty()
    const output = await generate(client,input,{signal,onDelta(text) {
      put('result',text)
      $('result').scrollTop = $('result').scrollHeight
    }})
    put('result',output)
    candidate.partial = false
  })
  notify(t('generated'))
})
on('accept', () => {
  if (!candidate || candidate.stale || candidate.partial) fail('CANDIDATE_STALE')
  const before = val('body')
  const after = mergeCandidate(before,val('tail'),val('result'),candidate.mode)
  undoSnapshot = {before,after,tail:val('tail'),manual,result:val('result'),mode:candidate.mode,variants:structuredClone(variants)}
  put('body',after)
  resetTail()
  resetCandidate()
  for (const item of variants) item.stale = true
  renderVariants()
  dirty()
  render()
  $('body').scrollTop = $('body').scrollHeight
  notify(t('accepted'))
})
on('undo', () => {
  if (!undoSnapshot || val('result') || val('body') !== undoSnapshot.after) fail('STALE')
  const prior = undoSnapshot
  put('body',prior.before)
  put('tail',prior.tail)
  manual = prior.manual
  put('mode',prior.mode)
  put('result',prior.result)
  candidate = {mode:prior.mode, stale:prior.stale}
  variants = prior.variants
  if (prior.stale) markChanged()
  renderVariants()
  undoSnapshot = null
  dirty()
  render()
})

function renderVariants() {
  $('alternatives').replaceChildren()
  variants.forEach((item,i) => {
    const button = document.createElement('button')
    button.textContent = String.fromCharCode(65+i)+' · '+Array.from(item.text).slice(0,12).join('')+'…'
    on(button,async () => {
      if (val('result') && !await confirm(t('switchVariant'),t('keepHint'))) return
      put('result', item.text)
      put('mode',item.mode)
      candidate = {mode:item.mode, stale:item.stale}
      dirty()
      render()
    })
    const remove = document.createElement('button')
    remove.textContent = '×'
    remove.setAttribute('aria-label',t('removeVariant'))
    on(remove, () => { variants.splice(i,1); undoSnapshot = null; dirty(); render(); renderVariants() })
    $('alternatives').append(button,remove)
  })
}
on('alt', () => {
  if (variants.length >= 5) fail('candidateLimit')
  undoSnapshot = null
  variants.push({text:val('result'),mode:val('mode')})
  resetCandidate()
  dirty()
  renderVariants()
  render()
})
function serializeDraft() {
  const values = Object.fromEntries(fields.map(id => [id,val(id)]))
  return JSON.stringify({chapterId, values, manual, variants, candidate, link:archive.snapshot()})
}
on('saveDraft',async () => {
  if (draft.exists && !await confirm(t('saveOverwrite'),t('oneDraft'))) return
  const saved = serializeDraft()
  await draft.save(JSON.parse(saved))
  if (saved === serializeDraft()) {
    dirty('draft',false)
    notify(t('draftSaved'))
  } else notify(t('DOCUMENT_CONFLICT'), true)
  render()
})
on('resume', async () => {
  if (!await mayReplace()) return
  const saved = await draft.read()
  if (!saved?.values || !saved.chapterId || !Array.isArray(saved.variants)) fail('ARCHIVE_CORRUPT')
  loadChapter({chapter:saved.chapterId,link:saved.link})
  for (const id of fields) put(id,saved.values[id])
  manual = saved.manual
  candidate = saved.candidate
  variants = saved.variants
  $('fileRow').hidden = true
  dirty('draft',false)
  renderVariants()
  render()
  page('Write')
  notify(t('restored'))
})

async function start() {
  await appearance()
  permissions = (await client.request('/capabilities')).capabilities
  await Promise.all([refreshSaved(),shelf.init()])
  if (!$('libDesk').hidden) page('Library')
  notify(t('ready'))
  window.addEventListener('denova:appearance', async () => {
    const previous = document.documentElement.lang
    await appearance()
    if (previous === document.documentElement.lang) return
    if (!running) {
      render()
      renderVariants()
    }
    notify(running ? t('thinking') : '')
    shelf.render()
    outline.render()
    archive.render()
  })
}
reading(true)
start().catch(handle).finally(() => { reading(false); operating = false })
