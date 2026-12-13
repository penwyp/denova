// The Consumer API scopes these private JSON documents to the project and plugin.
// Only a successful compare-and-swap on the index makes a new edition visible.
const indexPath = 'serial-index.json'
const editionPath = id => `edition-${id}.json`
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const hash = /^[0-9a-f]{64}$/
const encoder = new TextEncoder()
const nonempty = value => typeof value === 'string' && value.trim() !== ''
const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))

function fail(code, diagnostic) {
  throw Object.assign(new Error(diagnostic), { code })
}

export async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

function validMetadata(entry) {
  return typeof entry?.id === 'string' && uuid.test(entry.id) &&
    [entry.chapter, entry.title, entry.branch].every(nonempty) &&
    (entry.parentId === null || typeof entry.parentId === 'string' && uuid.test(entry.parentId)) &&
    timestamp(entry.createdAt)
}

function validEdition(edition) {
  if (!validMetadata(edition) || !nonempty(edition.body) || typeof edition.note !== 'string') return false
  const { body, facts = [] } = edition
  return Array.isArray(facts) && facts.every(fact =>
    nonempty(fact?.text) && nonempty(fact.kind) &&
    (fact.who === undefined || typeof fact.who === 'string') &&
    nonempty(fact.quote) && body.includes(fact.quote) && body.indexOf(fact.quote) === body.lastIndexOf(fact.quote))
}

function validEntries(entries) {
  if (!Array.isArray(entries)) return false
  const seen = new Map()
  for (const entry of entries) {
    if (!validMetadata(entry) || seen.has(entry.id) || !hash.test(entry.sha256) || !hash.test(entry.digest)) return false
    if (entry.publishedAt !== null && (entry.branch !== 'main' || !timestamp(entry.publishedAt))) return false
    if (entry.parentId !== null) {
      const parent = seen.get(entry.parentId)
      if (!parent || parent.branch !== 'main' && parent.branch !== entry.branch) return false
    }
    seen.set(entry.id, entry)
  }
  return true
}

function parse(content) {
  let data
  try { data = JSON.parse(content) } catch { fail('ARCHIVE_CORRUPT', 'Invalid archive JSON') }
  if (data?.format !== 1) fail('ARCHIVE_CORRUPT', 'Unsupported archive format')
  return data
}

function mutation(path, content, expectedRevision) {
  // An empty revision can bypass the host's compare-and-swap guard.
  if (expectedRevision !== null && !nonempty(expectedRevision)) fail('ARCHIVE_CORRUPT', 'Missing archive revision')
  const body = JSON.stringify({ path, content, expectedRevision })
  if (encoder.encode(content).length > 512 * 1024 || encoder.encode(body).length > 1024 * 1024) {
    fail('LIMIT_EXCEEDED', 'Archive document exceeds platform limits')
  }
  return { method: 'PUT', body }
}

const read = (client, path) => client.request('/assets/document?path=' + encodeURIComponent(path))

/** Returns a snapshot ordered by author confirmation, with no chapter bodies or private notes. */
export async function loadIndex(client) {
  let file
  try { file = await read(client, indexPath) }
  catch (error) {
    if (error.code === 'NOT_FOUND') return { revision: null, entries: [] }
    throw error
  }
  if (!nonempty(file.revision)) fail('ARCHIVE_CORRUPT', 'Missing archive revision')
  return { revision: file.revision, entries: parseIndex(file.content) }
}

// Offline imports must validate the same IDs and parent links before addressing any host document.
export function parseIndex(content) {
  const { entries } = parse(content)
  if (!validEntries(entries)) fail('ARCHIVE_CORRUPT', 'Invalid archive index')
  return entries
}

/** Supersession propagates along parent links within a branch. A fork pins its original main ancestor. */
export function staleIds({ entries }) {
  const latest = new Map()
  const key = entry => JSON.stringify([entry.branch, entry.chapter])
  for (const entry of entries) latest.set(key(entry), entry.id)
  const stale = new Set()
  const branches = new Map()
  for (const entry of entries) {
    const inherited = stale.has(entry.parentId) && branches.get(entry.parentId) === entry.branch
    if (latest.get(key(entry)) !== entry.id || inherited) stale.add(entry.id)
    branches.set(entry.id, entry.branch)
  }
  return stale
}

/** Verify the complete immutable record, including evidence and handoff, before using its text. */
export async function readEdition(client, entry) {
  if (!validMetadata(entry)) fail('ARCHIVE_CORRUPT', 'Invalid edition reference')
  const { content } = await read(client, editionPath(entry.id))
  return parseEdition(content, entry)
}

/** Decode only against an entry from the validated index. Keep the exact bytes used for its digest. */
export async function parseEdition(content, entry) {
  const { edition } = parse(content)
  const fields = ['id', 'chapter', 'title', 'branch', 'parentId', 'createdAt']
  if (!validEdition(edition) || fields.some(key => edition[key] !== entry[key]) ||
      await digest(content) !== entry.digest || await digest(edition.body) !== entry.sha256) {
    fail('ARCHIVE_CORRUPT', 'Edition does not match its archive entry')
  }
  return edition
}

function indexMutation(index, entries) {
  if (!validEntries(entries)) fail('INVALID_ARGUMENT', 'Invalid edition or parent')
  return mutation(indexPath, JSON.stringify({ format: 1, entries }), index.revision)
}

async function commit(client, update, entries, target) {
  try {
    const { revision } = await client.request('/assets/document', update)
    if (!nonempty(revision)) fail('ARCHIVE_CORRUPT', 'Missing saved revision')
    return { revision, entries }
  } catch (error) {
    if (error.code !== 'DOCUMENT_CONFLICT') throw error
    // A lost response may mean this exact operation already committed. Never rebase a different edit.
    const current = await loadIndex(client)
    const saved = current.entries.find(entry => entry.id === target.id)
    if (saved?.digest === target.digest && (!target.publishedAt || saved.publishedAt)) return current
    throw error
  }
}

/** Retries must reuse the same UUID, timestamp and approved content. Never update an edition in place. */
export async function saveEdition(client, index, edition) {
  if (!validEdition(edition)) fail('INVALID_ARGUMENT', 'Invalid chapter or evidence')
  const { id, chapter, title, branch, parentId, createdAt, body, note, facts } = edition
  const metadata = { id, chapter, title, branch, parentId, createdAt }
  const content = JSON.stringify({ format: 1, edition: { ...metadata, body, note, facts } })
  const path = editionPath(id)
  const create = mutation(path, content, null)
  const entry = { ...metadata, sha256: await digest(body), digest: await digest(content), publishedAt: null }
  const existing = index.entries.find(item => item.id === id)
  if (existing) {
    if (existing.digest !== entry.digest) fail('DOCUMENT_CONFLICT', 'Edition ID already used')
    await readEdition(client, existing)
    return index
  }
  const entries = [...index.entries, entry]
  // Check the index limit before creating an immutable document that cannot be indexed.
  const update = indexMutation(index, entries)
  if (staleIds({ entries }).has(id)) fail('INVALID_ARGUMENT', 'Stale parent')
  try { await client.request('/assets/document', create) }
  catch (error) {
    if (error.code !== 'DOCUMENT_CONFLICT' || (await read(client, path)).content !== content) throw error
  }
  return commit(client, update, entries, entry)
}

/** Mark the selected main edition for local reading, preserving prior publication timestamps. */
export async function publishEdition(client, index, id) {
  const entry = index.entries.find(item => item.id === id)
  if (!entry) fail('INVALID_ARGUMENT', 'Unknown edition')
  if (entry.branch !== 'main') fail('BRANCH_ONLY', 'Private branches cannot be published')
  if (staleIds(index).has(id)) fail('STALE_EDITION', 'Superseded or stale edition')
  await readEdition(client, entry)
  if (entry.publishedAt) return index
  const published = { ...entry, publishedAt: new Date().toISOString() }
  const entries = index.entries.map(item => item.id === id ? published : item)
  return commit(client, indexMutation(index, entries), entries, published)
}
