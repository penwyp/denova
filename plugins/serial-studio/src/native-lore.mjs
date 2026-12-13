import { digest } from './archive.mjs'
import { fail } from './workspace.mjs'

// Only reference material belongs in project Lore. Drafts, instructions, future
// plans and private review notes must not enter the native retrieval index.
const kinds = new Set([
  'character', 'dossier', 'people', 'identity', 'relation', 'advance',
  'setting', 'world', 'worldbook', 'location', 'faction', 'item', 'powers',
  'system', 'progression', 'preface', 'appendix',
])
const characters = new Set(['character', 'dossier', 'people', 'advance'])
const categoriesWithOwnNames = new Set(['location', 'faction', 'item'])
const longTail = new Map([['people', 10], ['world', 10], ['powers', 10], ['item', 3]])
const encoder = new TextEncoder()
const unique = words => [...new Set(words.map(value => value.trim()).filter(Boolean))]
const display = name => name.trim().replace(/\s+/gu,' ').replace(/\[{2,}/g,'［').replace(/\]{2,}/g,'］')
// Mirror Go's per-rune strings.ToLower for native case-insensitive uniqueness.
const keyOf = name => Array.from(name, c => c === 'İ' ? 'i' : c.toLowerCase()).join('')
const label = (t, kind) => t('type_' + (['setting','location','faction'].includes(kind) ? 'world' : kind))

function category(kind, title) {
  if (characters.has(kind)) return 'character'
  if (categoriesWithOwnNames.has(kind)) return kind
  if (kind === 'world' || kind === 'worldbook') {
    if (/(组织|势力|帮会|家族|公会|公司|联盟|教会|研究院|帮|会|派|集团|衙门|\b(?:guild|faction|clan|society|company))$/iu.test(title)) return 'faction'
    if (/(地点|地理|城寨|城市|广场|大厦|公园|山|岛|塔|宫|洞|湖|港|区|镇|城|村|\b(?:city|town|island|harbor|village))$/iu.test(title)) return 'location'
  }
  return 'world'
}

// Reference both the card ID and its original physical lines. A grouped entry
// is disabled unless every component was approved by the author.
function describe(group, t) {
  const rows = group.rows
  const enabled = rows.every(row => row.approved)
  const content = rows.map(({card, body}) => {
    const refs = card.refs.map(ref => ref.s + ' L' + ref.l)
    const header = display(card.title) === group.name ? label(t,card.kind) : display(card.title)
    return '### ' + header + '\n\n' + body + '\n\n' + [card.id,...refs].join(' · ')
  }).join('\n\n')
  const tags = unique(rows.map(({card}) => label(t,card.kind)))
  const keywords = unique(rows.flatMap(({card}) => {
    const title = display(card.title)
    const tags = longTail.has(card.kind) ? [] : card.tags
    return title === group.name ? tags : [title,...tags]
  }))
  const preview = Array.from(rows[0].body.replace(/\s+/gu,' ')).slice(0,120).join('')
  const briefDescription = t(enabled ? 'approved' : 'pending') + ' · ' + preview
  return {enabled, content, briefDescription, tags, keywords}
}

// Use chapter and volume references supplied by the bundle, never infer a
// character's identity from resemblance, aliases or free-form descriptions.
function collect(bundle, t) {
  const sections = new Map(bundle.sections.map(s => [s.id,s]))
  const volumes = new Set(bundle.sections.filter(s => /^V\d+$/.test(s.id)).map(s => s.title))
  const profiles = new Map()
  const people = new Set()
  const counts = new Map()
  const rows = []
  for (const card of bundle.cards) {
    if (!kinds.has(card.kind)) continue
    const review = bundle.reviews[card.id]
    const name = display(card.title)
    const key = keyOf(name)
    if (card.kind === 'people') people.add(key)
    const body = (review?.body ?? card.body).trim()
    if (review?.state === 'rejected' || !body) continue
    if (card.kind === 'dossier' || card.kind === 'character') profiles.set(key,name)
    if (!counts.has(card.kind)) counts.set(card.kind,new Map())
    const titles = counts.get(card.kind)
    titles.set(key,(titles.get(key) || 0) + 1)
    rows.push({card, name, key, body, approved:review?.state === 'approved', revised:!!review?.body})
  }

  const groups = new Map()
  function append(domain, id, name, type, row) {
    const key = JSON.stringify([domain,id])
    if (!groups.has(key)) groups.set(key,{key,name,type,rows:[]})
    groups.get(key).rows.push(row)
  }
  for (const row of rows) {
    const {card,name,key} = row
    const {kind,tags,refs} = card
    let owner = key
    if (kind === 'identity' || kind === 'relation') owner = keyOf(display(tags[0] || ''))
    if (kind === 'preface') owner = keyOf(name.split(/[｜|]/)[0].trim())
    if (kind === 'dossier') {
      const primary = key.replace(/[（(][ce]\d+[^）)]*[）)]$/u,'').trim()
      if (profiles.has(primary)) owner = primary
    }
    if (kind === 'advance') {
      const first = display(tags[0] || '')
      if (first && (name === first || name.startsWith(first + ' '))) owner = keyOf(first)
      // Generated tracks repeat chapter observations. Avoid reintroducing a
      // rejected observation through a second, unchanged derived snapshot.
      if (people.has(owner) && !row.revised && !row.approved) continue
    }
    if ((characters.has(kind) || ['identity','relation','preface'].includes(kind)) && profiles.has(owner)) {
      append('person',owner,profiles.get(owner),'character',row)
      continue
    }
    const titles = counts.get(kind)
    if (longTail.has(kind) && titles.size > 80 && titles.get(key) < longTail.get(kind)) {
      // Denova 0.9 rewrites the whole library on each create. Keep rare names
      // searchable as keywords in volume digests instead of thousands of writes.
      const arc = tags.find(tag => volumes.has(tag)) || sections.get(refs[0]?.s)?.arc || ''
      const name = [label(t,kind), display(arc)].filter(Boolean).join(' · ')
      append(kind,arc,name,category(kind,''),row)
    } else if (['identity','relation','preface','progression'].includes(kind) && titles.size > 12) {
      append('index',kind,label(t,kind),'world',row)
    } else {
      const type = category(kind,name)
      append(type === 'character' ? 'person' : 'topic-' + kind,key,name,type,row)
    }
  }
  return Array.from(groups.values())
}

function priority({card}) {
  if (card.kind === 'dossier' || card.kind === 'character') return 0
  return card.kind === 'people' ? 2 : 1
}

/** Build create-only LibraryWrite bodies after workspace validation. Stable IDs
 * depend on the source and semantic group, not on locale, edits or review notes. */
export async function projectLore(bundle, categories, t) {
  const ids = new Set(categories.map(c => c.id))
  const fallback = ids.has('world') ? 'world' : categories.find(c => c.id !== 'character')?.id
  const names = new Set()
  const writes = []
  const groups = collect(bundle,t).sort((a,b) => Number(b.type === 'character') - Number(a.type === 'character') ||
    (a.key < b.key ? -1 : 1))
  for (const group of groups) {
    const type = ids.has(group.type) ? group.type : group.type === 'character' ? null : fallback
    if (!type) fail('INVALID_ARGUMENT')
    group.rows.sort((a,b) => priority(a) - priority(b) || (a.card.refs[0]?.l ?? 0) - (b.card.refs[0]?.l ?? 0))
    const sourceId = group.rows[0].card.id
    let name = group.name
    let suffix = 1
    while (names.has(keyOf(name))) name = group.name + '-' + ++suffix
    names.add(keyOf(name))
    const id = 'ss-' + await digest(bundle.sourceHash + '/' + group.key)
    const item = {id, type, name, ...describe(group,t)}
    const write = {item,sourceId,sourceName:bundle.title,sourceHash:bundle.sourceHash}
    const bytes = encoder.encode(JSON.stringify(write)).length
    if (bytes > 1024 * 1024) fail('LIMIT_EXCEEDED')
    writes.push({write,bytes})
  }
  return writes.sort((a,b) => a.bytes - b.bytes).map(row => row.write)
}
