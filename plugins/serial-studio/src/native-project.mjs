import { checkPath, readChapter } from './manuscript.mjs'
import { projectChapters } from './native-chapters.mjs'
import { projectLore } from './native-lore.mjs'
import { fail } from './workspace.mjs'

const encoder = new TextEncoder()
const size = value => encoder.encode(value).length
const requestLimit = 1024 * 1024
const layouts = ['chapters','volumes','sections']
const treePath = '/project-content/manuscript'
const batchPath = '/library/items/batch'
const order = index => String(index).padStart(5,'0')
const key = name => name.trim().toLowerCase()

// Match Denova's hidden ordering prefixes and portable filename subset. Titles
// from imported text are never treated as paths, even in a restored snapshot.
function filename(title) {
  const safe = title.normalize('NFC').replace(/[\s<>:"/\\|?*\p{Cc}\p{Cs}]+/gu,'-')
  return Array.from(safe).slice(0,48).join('').replace(/^[-.]+|[-.]+$/g,'') || 'chapter'
}

function markdown(text) {
  return text.split('\n').map(line => line.replace(/^[ \t]+|[ \t]+$/g,''))
    .filter(line => line.trim())
    .map(line => line.replace(/^(?=[#>]|```|~~~|([-+*])(?:[ \t]|\1|$))/,'\\')
      .replace(/^(\d+)([.)])(?=[ \t])/,'$1\\$2'))
    .join('\n\n') + '\n'
}

function fileBody(path, content) {
  checkPath(path)
  if (typeof content !== 'string' || size(content) > 512 * 1024) fail('LIMIT_EXCEEDED')
  const body = JSON.stringify({path,content,expectedRevision:null})
  if (size(body) > requestLimit) fail('LIMIT_EXCEEDED')
  return body
}

export function chapterFiles(bundle, layout, t) {
  if (!layouts.includes(layout)) fail('INVALID_ARGUMENT')
  let volume, number = 0
  const chapters = projectChapters(bundle)
  if (chapters.length > 99999) fail('LIMIT_EXCEEDED')
  return chapters.map(({volume:arc,title,body},i) => {
    if (arc !== volume) { volume = arc; number++ }
    const parent = layout === 'chapters' ? 'chapters'
      : 'chapters/v' + order(number) + '-' + filename(volume || t('defaultVolume'))
    const base = parent + '/ch' + order(i+1) + '-' + filename(title)
    const path = (layout === 'sections' ? base + '/s00001-' + filename(t('defaultSection')) : base) + '.md'
    return {path, content:markdown(title + '\n' + body)}
  })
}

// Consumer discovery lets the same package work on released hosts without
// attempting to read hidden files or calling the desktop management API.
export async function discoverNative(client) {
  const {paths} = await client.request('/openapi.json')
  if (!paths || !paths['/library/items']?.post || !paths['/project-content/file']?.put) fail('nativeUnavailable')
  return {tree:!!paths[treePath]?.get, batch:!!paths[batchPath]?.post}
}

export async function manuscript(client) {
  const data = await client.request(treePath,{cache:'no-store'})
  if (!layouts.includes(data?.structure) || !Array.isArray(data.paths)) fail('nativeUnavailable')
  for (const path of data.paths) checkPath(path)
  return data
}

export async function listLore(client) {
  const items = []
  let total
  for (;;) {
    const page = await client.request('/library/items?limit=100&offset=' + items.length,{cache:'no-store'})
    if (total === undefined) total = page.total
    if (!Number.isSafeInteger(total) || page.total !== total || !Array.isArray(page.items)) fail('DOCUMENT_CONFLICT')
    items.push(...page.items)
    if (items.length === total) break
    if (!page.items.length || page.nextOffset !== items.length || items.length > total) fail('DOCUMENT_CONFLICT')
  }
  if (new Set(items.map(item => item.id)).size !== total) fail('DOCUMENT_CONFLICT')
  return items
}

// Reserve the complete JSON envelope. Small batches commit with one native
// collection save. Older hosts receive the identical create-only requests.
function loreRequests(writes, bulk) {
  const result = []
  let parts = [], bytes = 12
  function flush() {
    if (parts.length) result.push({batch:true,body:'{"items":[' + parts.join(',') + ']}',count:parts.length})
    parts = []
    bytes = 12
  }
  for (const write of writes) {
    const body = JSON.stringify(write)
    const length = size(body)
    if (length > requestLimit) fail('LIMIT_EXCEEDED')
    if (!bulk || 12 + length > requestLimit) {
      flush()
      result.push({batch:false,body,count:1})
      continue
    }
    if (parts.length >= 100 || bytes + length + 1 > requestLimit) flush()
    bytes += length + (parts.length ? 1 : 0)
    parts.push(body)
  }
  flush()
  return result
}

export function nativePlan({files, writes, tree, layout, catalog, batch}) {
  const paths = new Set(files.map(file => file.path))
  if (paths.size !== files.length || !layouts.includes(layout)) fail('INVALID_ARGUMENT')
  const existing = new Set(tree?.paths)
  const remaining = files.filter(f => !existing.has(f.path))
  // Never mix another manuscript into a populated book, or accidentally
  // recreate renamed chapters while filling gaps from an interrupted import.
  if (tree && (layout !== tree.structure || (remaining.length && tree.paths.some(p => !paths.has(p))))) {
    fail('nativeTreeConflict')
  }
  const ids = new Set(catalog.map(item => item.id))
  const names = new Set(catalog.map(item => key(item.name)))
  const missing = writes.filter(({item}) => !ids.has(item.id))
  if (missing.some(({item}) => names.has(key(item.name)))) fail('nativeNameConflict')
  const requests = loreRequests(missing,batch)
  const chapters = remaining.map(({path,content}) => ({path,body:fileBody(path,content)}))
  const characters = writes.filter(({item}) => item.type === 'character').length
  return {layout, chapters, requests, tree, characters, settings:writes.length - characters,
    files:files.length,
    keptItems:writes.length - missing.length, itemCount:missing.length}
}

export async function prepareNative(client,bundle,features,layout,t,copy) {
  const [categories,catalog,tree] = await Promise.all([
    client.request('/library/categories'),listLore(client),
    features.tree ? manuscript(client) : null,
  ])
  if (tree && layout !== tree.structure) fail('nativeTreeConflict')
  const {files,writes} = copy ? await copy(bundle,categories,layout) : {
    files:chapterFiles(bundle,layout,t),writes:await projectLore(bundle,categories,t),
  }
  return nativePlan({files,writes,catalog,tree,layout,batch:features.batch})
}

async function createChapter(client,chapter,legacy) {
  // Without listing support, use a scoped read before creating a missing file.
  // A second writer winning the race cannot be overwritten (null revision).
  if (legacy) {
    try { await readChapter(client,chapter.path); return false }
    catch (error) { if (error.code !== 'NOT_FOUND') throw error }
  }
  const result = await client.request('/project-content/file',{method:'PUT',body:chapter.body})
  if (!result?.revision) fail('DOCUMENT_CONFLICT')
  return true
}

/** Only fill gaps. A retry rediscovers native state; neither a stale workspace
 * nor a changed author revision can replace an existing file or Lore item. */
export async function installNative(client,plan,progress = () => {}) {
  if (plan.tree) {
    const current = await manuscript(client)
    if (current.structure !== plan.layout || current.paths.length !== plan.tree.paths.length ||
        current.paths.some((path,i) => path !== plan.tree.paths[i])) fail('nativeTreeConflict')
  }
  let created = 0, added = 0
  const count = plan.chapters.length + plan.itemCount
  for (let i = 0; i < plan.chapters.length; i += 6) {
    const results = await Promise.allSettled(plan.chapters.slice(i,i+6).map(chapter =>
      createChapter(client,chapter,!plan.tree)))
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
    created += results.filter(result => result.value).length
    progress(i+results.length,count)
  }
  let completed = plan.chapters.length
  for (const {batch,body,count:n} of plan.requests) {
    const result = await client.request(batch ? batchPath : '/library/items',{method:'POST',body})
    if (batch) {
      if (result?.created?.length + result?.existing?.length !== n) fail('DOCUMENT_CONFLICT')
      added += result.created.length
    } else {
      if (!result?.id) fail('DOCUMENT_CONFLICT')
      added++
    }
    completed += n
    progress(completed,count)
  }
  return {created,added,keptFiles:plan.files-created,keptItems:plan.keptItems+plan.itemCount-added}
}
