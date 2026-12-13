import { fail } from './workspace.mjs'

// Host documents must be valid JSON <= 512 KiB, with a <= 1 MiB PUT envelope.
// A 360 KiB compressed block is 480 KiB after Base64 encoding.
const blockSize = 360 * 1024
const maxBytes = 64 * 1024 * 1024
const headPath = 'workspace-head.json'
const blockPath = hash => 'workspace-block-' + hash + '.json'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const string = value => typeof value === 'string'
const present = value => string(value) && !!value.trim()
const hash = value => string(value) && /^[0-9a-f]{64}$/.test(value)
const identifier = value => string(value) && /^[A-Za-z0-9_-]+$/.test(value) && !Object.hasOwn(Object.prototype, value)

function checkReviews(reviews, ids) {
  if (!object(reviews)) fail('INVALID_ARGUMENT')
  for (const [id, value] of Object.entries(reviews)) {
    if (!ids.has(id) || !object(value) || !['approved', 'rejected', 'pending'].includes(value.state) ||
        !string(value.note) || ('body' in value && !string(value.body))) fail('INVALID_ARGUMENT')
  }
}

/** Validate the interchange schema, including physical 1-based source line references.
 * The async storage boundary additionally verifies the concatenated source digest.
 * Extra fields such as a studio snapshot are preserved for their own validators. */
export function validateBundle(data) {
  if (!object(data) || data.format !== 'serial-studio/workspace' || data.version !== 1 ||
      !present(data.title) || !string(data.author) || !hash(data.sourceHash) || !string(data.plan) ||
      !Array.isArray(data.sections) || !data.sections.length || !Array.isArray(data.cards)) fail('INVALID_ARGUMENT')

  const spans = new Map()
  let next = 1
  for (const section of data.sections) {
    if (!object(section) || !identifier(section.id) || spans.has(section.id) ||
        !string(section.title) || !string(section.arc) || !string(section.text) || !section.text ||
        section.start !== next) fail('INVALID_ARGUMENT')
    const breaks = section.text.match(/\r\n?|\n/g)?.length ?? 0
    const endsLine = /[\r\n]$/.test(section.text)
    if (!endsLine && section !== data.sections.at(-1)) fail('INVALID_ARGUMENT')
    next += breaks + Number(!endsLine)
    spans.set(section.id, { start: section.start, end: next })
  }

  const ids = new Set()
  for (const card of data.cards) {
    if (!object(card) || !identifier(card.id) || ids.has(card.id) ||
        !present(card.kind) || !present(card.title) || !string(card.body) ||
        !Array.isArray(card.tags) || !card.tags.every(string) || !Array.isArray(card.refs)) fail('INVALID_ARGUMENT')
    ids.add(card.id)
    for (const ref of card.refs) {
      const span = spans.get(ref?.s)
      if (!span || !Number.isInteger(ref.l) || ref.l < span.start || ref.l >= span.end) fail('INVALID_ARGUMENT')
    }
  }
  checkReviews(data.reviews, ids)
  return data
}

async function digest(bytes) {
  const sum = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(sum), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function verifySource(data) {
  const text = data.sections.map(section => section.text).join('')
  if (await digest(encoder.encode(text)) !== data.sourceHash) fail('ARCHIVE_CORRUPT')
}

function encode(bytes) {
  let raw = ''
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(raw)
}

function decode(text) {
  try {
    const raw = atob(text)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    return bytes
  } catch { fail('ARCHIVE_CORRUPT') }
}

function parse(content) {
  try { return JSON.parse(content) } catch { fail('ARCHIVE_CORRUPT') }
}

function serialize(value) {
  const bytes = encoder.encode(JSON.stringify(value))
  if (bytes.length > maxBytes) fail('LIMIT_EXCEEDED')
  return bytes
}

// The book and the review overlay are independent. Typical review edits fit in
// the head itself, so a click needs a single CAS and no new block documents.
async function pack(bytes, inline = false) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))
  const packed = new Uint8Array(await new Response(stream).arrayBuffer())
  const ref = { size: bytes.length, digest: await digest(bytes) }
  const blocks = []
  if (inline && packed.length <= 96 * 1024) {
    ref.inline = encode(packed)
  } else {
    ref.blocks = []
    for (let start = 0; start < packed.length; start += blockSize) {
      const content = JSON.stringify(encode(packed.subarray(start, start + blockSize)))
      const id = await digest(encoder.encode(content))
      blocks.push({ path: blockPath(id), content })
      ref.blocks.push(id)
    }
  }
  return { ref, blocks }
}

// Bound decompression by the recorded original size, even on corrupt local data.
async function unpack(chunks, ref) {
  const stream = new Blob(chunks).stream().pipeThrough(new DecompressionStream('gzip'))
  const reader = stream.getReader()
  const bytes = new Uint8Array(ref.size)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes.set(value, offset)
      offset += value.length
    }
    if (offset !== bytes.length || await digest(bytes) !== ref.digest) fail('ARCHIVE_CORRUPT')
    return parse(decoder.decode(bytes))
  } catch {
    await reader.cancel().catch(() => {})
    fail('ARCHIVE_CORRUPT')
  }
}

function checkRef(ref) {
  if (!object(ref) || !hash(ref.digest) || !Number.isInteger(ref.size) || ref.size < 1 ||
      ref.size > maxBytes) fail('ARCHIVE_CORRUPT')
  if ('inline' in ref) {
    if (!present(ref.inline) || 'blocks' in ref) fail('ARCHIVE_CORRUPT')
  } else if (!Array.isArray(ref.blocks) || !ref.blocks.length ||
      ref.blocks.length > Math.ceil(ref.size / blockSize) + 1 || !ref.blocks.every(hash)) fail('ARCHIVE_CORRUPT')
}

function checkSnapshot(snapshot) {
  checkRef(snapshot?.book)
  checkRef(snapshot.reviews)
  if (snapshot.book.size + snapshot.reviews.size > maxBytes) fail('ARCHIVE_CORRUPT')
}

async function read(client, path) {
  let file
  try { file = await client.request('/assets/document?path=' + path, { cache: 'no-store' }) }
  catch (error) {
    if (error.code === 'NOT_FOUND') return null
    throw error
  }
  if (!present(file?.revision) || !string(file.content)) fail('ARCHIVE_CORRUPT')
  return file
}

async function write(client, path, content, expectedRevision) {
  const body = JSON.stringify({ path, content, expectedRevision })
  if (encoder.encode(content).length > 512 * 1024 || encoder.encode(body).length > 1024 * 1024) fail('LIMIT_EXCEEDED')
  const result = await client.request('/assets/document', { method: 'PUT', body })
  if (!present(result?.revision)) fail('DOCUMENT_CONFLICT')
  return result.revision
}

async function stage(client, block) {
  const { path, content } = block
  const existing = await read(client, path)
  if (existing) {
    if (existing.content !== content) fail('ARCHIVE_CORRUPT')
    return
  }
  try { await write(client, path, content, null) }
  catch (error) {
    // A second panel may have staged this exact block after our read.
    if (error.code !== 'DOCUMENT_CONFLICT') throw error
    if ((await read(client, path))?.content !== content) throw error
  }
}

async function restore(client, ref) {
  const parts = []
  if ('inline' in ref) parts.push(decode(ref.inline))
  else {
    for (const id of ref.blocks) {
      const file = await read(client, blockPath(id))
      if (!file || await digest(encoder.encode(file.content)) !== id) fail('ARCHIVE_CORRUPT')
      const text = parse(file.content)
      if (!present(text)) fail('ARCHIVE_CORRUPT')
      parts.push(decode(text))
    }
  }
  return unpack(parts, ref)
}

async function materialize(client, snapshot) {
  const data = await restore(client, snapshot.book)
  if (!object(data)) fail('ARCHIVE_CORRUPT')
  data.reviews = await restore(client, snapshot.reviews)
  try { validateBundle(data) } catch { fail('ARCHIVE_CORRUPT') }
  await verifySource(data)
  return data
}

/** One store per panel. Call load() before editing. Blocks are immutable and
 * reusable across interrupted attempts. Only a revision-checked head write
 * changes the active data. Rollback affects the bundle, not live author drafts. */
export function bundleStore(client) {
  let head, revision, ids
  let busy = false
  async function exclusive(fn) {
    if (busy) fail('DOCUMENT_CONFLICT')
    busy = true
    try { return await fn() } finally { busy = false }
  }

  async function commit(current, previous) {
    const next = { version: 1, current, previous }
    const content = JSON.stringify(next)
    try { revision = await write(client, headPath, content, revision) }
    catch (error) {
      // A retry after a lost response can succeed only if its entire intended
      // result, including the rollback point, is already the current document.
      if (error.code !== 'DOCUMENT_CONFLICT') throw error
      const actual = await read(client, headPath)
      if (actual?.content !== content) throw error
      revision = actual.revision
    }
    head = next
  }

  return {
    get canRollback() { return !!head?.previous },

    async load() {
      return exclusive(async () => {
        head = revision = ids = undefined
        const file = await read(client, headPath)
        if (!file) {
          revision = null
          return null
        }
        const next = parse(file.content)
        if (next?.version !== 1) fail('ARCHIVE_CORRUPT')
        checkSnapshot(next.current)
        if (next.previous !== null) checkSnapshot(next.previous)
        const data = await materialize(client, next.current)
        revision = file.revision
        head = next
        ids = new Set(data.cards.map(card => card.id))
        return data
      })
    },

    async install(data, onProgress = () => {}) {
      return exclusive(async () => {
        if (revision === undefined) fail('DOCUMENT_CONFLICT')
        validateBundle(data)
        const { reviews, ...book } = data
        const rawBook = serialize(book)
        const rawReviews = serialize(reviews)
        if (rawBook.length + rawReviews.length > maxBytes) fail('LIMIT_EXCEEDED')
        const cardIds = new Set(book.cards.map(card => card.id))
        await verifySource(book)
        const main = await pack(rawBook)
        const overlay = await pack(rawReviews, true)
        const blocks = [...main.blocks, ...overlay.blocks]
        let done = 0
        for (const block of blocks) {
          await stage(client, block)
          await onProgress(++done, blocks.length)
        }
        const current = { book: main.ref, reviews: overlay.ref }
        const unchanged = current.book.digest === head?.current.book.digest &&
          current.reviews.digest === head.current.reviews.digest
        await commit(current, unchanged ? head.previous : head?.current ?? null)
        ids = cardIds
        return data
      })
    },

    async saveReviews(reviews) {
      return exclusive(async () => {
        if (!head) fail('NOT_FOUND')
        checkReviews(reviews, ids)
        const bytes = serialize(reviews)
        if (head.current.book.size + bytes.length > maxBytes) fail('LIMIT_EXCEEDED')
        const overlay = await pack(bytes, true)
        for (const block of overlay.blocks) await stage(client, block)
        await commit({ book: head.current.book, reviews: overlay.ref }, head.previous)
      })
    },

    async rollback() {
      return exclusive(async () => {
        if (!head?.previous) fail('NOT_FOUND')
        const data = await materialize(client, head.previous)
        await commit(head.previous, null)
        ids = new Set(data.cards.map(card => card.id))
        return data
      })
    },
  }
}
