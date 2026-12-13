import { digest } from './archive.mjs'
import { checkPath, readChapter } from './manuscript.mjs'
import { listLore, manuscript, nativePlan } from './native-project.mjs'
import { fail } from './workspace.mjs'

const depth = new Map([['chapters',2],['volumes',3],['sections',4]])
const bytes = new TextEncoder()
const validID = id => typeof id === 'string' && /^[\p{L}\p{Nd}_-]+$/u.test(id) && bytes.encode(id).length <= 200
const text = value => typeof value === 'string' && !!value.trim()
const strings = value => Array.isArray(value) && value.every(entry => typeof entry === 'string')
const checksum = ({sourceHash,layout,files,items}) => digest(JSON.stringify([sourceHash,layout,files,items]))

// Whitelist the public text fields on both export and restore. No paths to
// assets, revision tokens, history or project-specific configuration migrate.
function fields({id,type,name,content,enabled,tags,keywords,briefDescription}) {
  return {id,type,name,content,enabled,tags:tags ?? [],keywords:keywords ?? [],briefDescription:briefDescription ?? ''}
}

export async function readNativeCopy(bundle,categories,layout) {
  const copy = bundle.nativeCopy
  if (copy?.version !== 1 || copy.sourceHash !== bundle.sourceHash || !depth.has(copy.layout) ||
      !Array.isArray(copy.files) || !Array.isArray(copy.items) || copy.digest !== await checksum(copy)) {
    fail('ARCHIVE_CORRUPT')
  }
  if (layout !== copy.layout) fail('nativeTreeConflict')
  const paths = new Set(), ids = new Set(), names = new Set()
  const types = new Set(categories.map(category => category.id))
  const files = copy.files.map(file => {
    checkPath(file?.path)
    const {path,content} = file
    if (path.split('/').length !== depth.get(layout) || paths.has(path.toLowerCase()) ||
        typeof content !== 'string') fail('INVALID_ARGUMENT')
    paths.add(path.toLowerCase())
    return {path,content}
  })
  const writes = copy.items.map(record => {
    if (!validID(record?.id)) fail('INVALID_ARGUMENT')
    const item = fields(record)
    if (!types.has(item.type)) fail('nativeCategoryMissing')
    if (ids.has(item.id) || !text(item.name) || /\[\[|\]\]/.test(item.name) ||
        names.has(item.name.trim().toLowerCase()) || !text(item.content) ||
        typeof item.enabled !== 'boolean' || !strings(item.tags) || !strings(item.keywords) ||
        typeof item.briefDescription !== 'string') fail('INVALID_ARGUMENT')
    ids.add(item.id)
    names.add(item.name.trim().toLowerCase())
    return {item,sourceId:item.id,sourceName:bundle.title,sourceHash:bundle.sourceHash}
  })
  return {files,writes}
}

async function collect(rows,read,progress) {
  const results = []
  for (let i = 0; i < rows.length; i += 4) {
    results.push(...await Promise.all(rows.slice(i,i+4).map(read)))
    progress(results.length)
  }
  return results
}

// Require an explicit export gesture and use the same scoped resources as
// the importer. Fail on a changed catalogue or tree instead of omitting data.
export async function captureNative(client,bundle,progress = () => {}) {
  const [tree,catalog,categories] = await Promise.all([
    manuscript(client),listLore(client),client.request('/library/categories'),
  ])
  const total = tree.paths.length + catalog.length
  const files = await collect(tree.paths,async path => {
    const {content} = await readChapter(client,path)
    return {path,content}
  },n => progress(n,total))
  const items = await collect(catalog,async row => {
    if (!validID(row.id)) fail('INVALID_ARGUMENT')
    const item = await client.request('/library/items/' + encodeURIComponent(row.id),{cache:'no-store'})
    if (item.id !== row.id || item.updatedAt !== row.updatedAt) fail('DOCUMENT_CONFLICT')
    return fields(item)
  },n => progress(files.length+n,total))
  const [current,latest] = await Promise.all([manuscript(client),listLore(client)])
  if (JSON.stringify(tree) !== JSON.stringify(current) || latest.length !== catalog.length ||
      latest.some((row,i) => row.id !== catalog[i].id || row.updatedAt !== catalog[i].updatedAt)) fail('DOCUMENT_CONFLICT')
  const layout = tree.structure
  const nativeCopy = {version:1,sourceHash:bundle.sourceHash,layout,files,items}
  nativeCopy.digest = await checksum(nativeCopy)
  // Ensure this snapshot fits the create requests of an empty target book.
  const projections = await readNativeCopy({...bundle,nativeCopy},categories,layout)
  nativePlan({...projections,layout,catalog:[],batch:true})
  return nativeCopy
}
