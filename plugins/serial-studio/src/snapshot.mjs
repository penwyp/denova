import { digest, parseEdition, parseIndex } from './archive.mjs'
import { fail } from './workspace.mjs'

// Paths are derived only from this allowlist or from IDs validated by parseIndex.
// The snapshot never enumerates the asset directory, model caches or host configuration.
const anchors = ['working.json', 'author-plan.json', 'serial-index.json']
const format = 'serial-studio/author'
const keys = ['format', 'version', 'working', 'plan', 'index', 'editions', 'digest']
const modes = ['continue', 'rewrite', 'beats', 'review']
const encoder = new TextEncoder()
const string = value => typeof value === 'string'
const editionName = entry => 'edition-' + entry.id + '.json'

function requireValid(valid) {
  if (!valid) fail('ARCHIVE_CORRUPT')
}

function privateValue(content) {
  let document
  try { document = JSON.parse(content) } catch { fail('ARCHIVE_CORRUPT') }
  requireValid(document?.version === 1 && document.value)
  return document.value
}

// Draft evidence may be incomplete. The full quote checks apply only to confirmed editions.
function validateDraft(draft, entries) {
  const { chapterId, values, manual, candidate, variants, link } = draft
  const fields = ['title', 'body', 'tail', 'goal', 'rules', 'stop', 'pov', 'words', 'result']
  const validCandidate = item => modes.includes(item?.mode) &&
    ['partial', 'stale'].every(key => item[key] === undefined || typeof item[key] === 'boolean')
  requireValid(string(chapterId) && chapterId.trim() && typeof manual === 'boolean')
  requireValid(modes.includes(values?.mode) && fields.every(key => string(values[key])))
  requireValid(candidate === null || validCandidate(candidate))
  requireValid(Array.isArray(variants) && variants.length <= 5 &&
    variants.every(item => validCandidate(item) && string(item.text)))
  requireValid(string(link?.note) && string(link.branch) && Array.isArray(link.facts))
  requireValid(link.parentId === null || entries.some(entry => entry.id === link.parentId))
  requireValid(link.facts.every(fact => ['fact', 'claim', 'promise', 'secret'].includes(fact?.kind) &&
    string(fact.text) && string(fact.quote) && string(fact.who)))
}

async function read(client, path) {
  try {
    const file = await client.request('/assets/document?path=' + encodeURIComponent(path), { cache: 'no-store' })
    requireValid(string(file?.content) && string(file.revision) && file.revision.trim())
    return file.content
  } catch (error) {
    if (error.code === 'NOT_FOUND') return null
    throw error
  }
}

async function batches(items, process) {
  const results = []
  for (let i = 0; i < items.length; i += 6) {
    results.push(...await Promise.all(items.slice(i, i + 6).map(process)))
  }
  return results
}

function document(path, content) {
  requireValid(string(content))
  const body = JSON.stringify({ path, content, expectedRevision: null })
  if (encoder.encode(content).length > 512 * 1024 || encoder.encode(body).length > 1024 * 1024) {
    fail('LIMIT_EXCEEDED')
  }
  return { path, content, body }
}

async function verify(data) {
  requireValid(data?.format === format && data.version === 1 && Array.isArray(data.editions) &&
    Object.keys(data).every(key => keys.includes(key)))
  const { working, plan, index, digest: checksum } = data
  const docs = []
  for (const [pos, content] of [working, plan, index].entries()) {
    if (content !== null) docs.push(document(anchors[pos], content))
  }
  const entries = index === null ? [] : parseIndex(index)
  requireValid(entries.length === data.editions.length)
  if (working !== null) validateDraft(privateValue(working), entries)
  if (plan !== null) requireValid(string(privateValue(plan).text))
  const editions = entries.map((entry, i) => document(editionName(entry), data.editions[i]))
  // The index contains the SHA-256 of every immutable edition, including notes and evidence.
  requireValid(await digest(JSON.stringify([working, plan, index])) === checksum)
  for (const [i, entry] of entries.entries()) {
    await parseEdition(editions[i].content, entry)
  }
  // Write the index after every immutable record and before any draft that may reference it.
  return [...editions, ...docs.reverse()]
}

async function snapshot(working, plan, index, editions) {
  const checksum = await digest(JSON.stringify([working, plan, index]))
  const data = { format, version: 1, working, plan, index, editions, digest: checksum }
  await verify(data)
  return data
}

/** Build an initial plan using the existing private document contract. */
export function seedStudio(text) {
  return snapshot(null, JSON.stringify({ version: 1, value: { text } }), null, [])
}

/** Export only saved work. Abort a torn read if any mutable document changed mid-capture. */
export async function captureStudio(client) {
  const before = await batches(anchors, path => read(client, path))
  const [working, plan, index] = before
  const entries = index === null ? [] : parseIndex(index)
  const editions = await batches(entries, entry => read(client, editionName(entry)))
  const after = await batches(anchors, path => read(client, path))
  if (before.some((content, i) => content !== after[i])) fail('DOCUMENT_CONFLICT')
  return snapshot(working, plan, index, editions)
}

async function missingDocuments(client, data) {
  const docs = await verify(data)
  const existing = await batches(docs, doc => read(client, doc.path))
  if (docs.some((doc, i) => existing[i] !== null && existing[i] !== doc.content)) fail('DOCUMENT_CONFLICT')
  return docs.filter((_, i) => existing[i] === null)
}

/** Preflight every incoming document without writing. Repeat after confirmation to catch new edits. */
export async function checkStudio(client, data) {
  await missingDocuments(client, data)
}

/** Only create missing, validated records. Identical partial imports are safe to retry. */
export async function restoreStudio(client, data) {
  const missing = await missingDocuments(client, data)
  for (const { path, content, body } of missing) {
    try {
      const result = await client.request('/assets/document', { method: 'PUT', body })
      if (!string(result?.revision) || !result.revision.trim()) fail('DOCUMENT_CONFLICT')
    } catch (error) {
      if (error.code !== 'DOCUMENT_CONFLICT' || await read(client, path) !== content) throw error
    }
  }
}
