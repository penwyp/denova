import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { loadIndex, publishEdition, readEdition, saveEdition, staleIds } from '../src/archive.mjs'

const sha256 = text => createHash('sha256').update(text).digest('hex')
const error = code => Object.assign(new Error(code), { code })

// Model the host's string content, create-only null revision and atomic compare-and-swap.
function clientForProject() {
  const files = new Map()
  return {
    files,
    async request(path, options = {}) {
      const url = new URL(path, 'http://localhost')
      assert.equal(url.pathname, '/assets/document')
      if (!options.method || options.method === 'GET') {
        const file = files.get(url.searchParams.get('path'))
        if (!file) throw error('NOT_FOUND')
        return { ...file }
      }
      assert.equal(options.method, 'PUT')
      const { path: name, content, expectedRevision } = JSON.parse(options.body)
      assert.match(name, /^[a-z0-9-]+\.json$/)
      assert.ok(Buffer.byteLength(content) <= 512 * 1024)
      assert.ok(Buffer.byteLength(options.body) <= 1024 * 1024)
      JSON.parse(content)
      if (expectedRevision !== (files.get(name)?.revision ?? null)) throw error('DOCUMENT_CONFLICT')
      const revision = 'sha256:' + sha256(content)
      files.set(name, { content, revision })
      return { revision }
    },
  }
}

function chapter(name, parentId = null, overrides = {}) {
  return {
    id: crypto.randomUUID(), chapter: name, title: name, branch: 'main', parentId,
    createdAt: new Date().toISOString(), body: '她收起那封信。\n', note: '手里有信。',
    facts: [{ text: '收信', quote: '那封信', kind: 'fact', who: '她' }], ...overrides,
  }
}

test('confirm and reopen exact text and evidence without leaking them into the index or another project', async () => {
  const client = clientForProject()
  const empty = await loadIndex(client)
  assert.deepEqual(empty, { entries: [], revision: null })
  const first = chapter('First')
  const saved = await saveEdition(client, empty, first)
  assert.deepEqual(empty.entries, [])
  assert.deepEqual(await loadIndex(client), saved)
  assert.deepEqual(await loadIndex(clientForProject()), empty)
  const [entry] = saved.entries
  assert.equal(entry.sha256, sha256(first.body))
  assert.equal(entry.publishedAt, null)
  for (const field of ['body', 'facts', 'note']) assert.ok(!(field in entry))
  assert.deepEqual(await readEdition(client, entry), first)
  assert.deepEqual(await saveEdition(client, saved, first), saved)
  await assert.rejects(saveEdition(client, saved, { ...first, note: '' }), { code: 'DOCUMENT_CONFLICT' })
  assert.equal(client.files.size, 2)
})

test('failed index update is invisible, and retry can reuse only the exact staged edition', async () => {
  const client = clientForProject()
  const empty = await loadIndex(client)
  const first = chapter('First')
  const interrupted = {
    request: (path, options) => {
      if (options?.method === 'PUT' && client.files.size === 1) throw error('OFFLINE')
      return client.request(path, options)
    },
  }
  await assert.rejects(saveEdition(interrupted, empty, first), { code: 'OFFLINE' })
  assert.deepEqual(await loadIndex(client), empty)
  assert.equal(client.files.size, 1)
  await assert.rejects(saveEdition(client, empty, { ...first, title: 'Changed' }), { code: 'DOCUMENT_CONFLICT' })
  const saved = await saveEdition(client, empty, first)
  assert.deepEqual(await readEdition(client, saved.entries[0]), first)
})

test('lost response retries preserve newer work and duplicate publication returns the original timestamp', async () => {
  const client = clientForProject()
  const empty = await loadIndex(client)
  const first = chapter('First')
  const saved = await saveEdition(client, empty, first)
  const published = await publishEdition(client, saved, first.id)
  const next = await saveEdition(client, published, chapter('Second', first.id))
  assert.deepEqual(await saveEdition(client, empty, first), next)
  assert.deepEqual(await publishEdition(client, saved, first.id), next)
  assert.deepEqual(await publishEdition(client, next, first.id), next)
  assert.equal(saved.entries[0].publishedAt, null)
  assert.ok(Number.isFinite(Date.parse(published.entries[0].publishedAt)))
  assert.deepEqual(await loadIndex(client), next)
})

test('two concurrent unseen confirmations cannot overwrite each other', async () => {
  const client = clientForProject()
  const empty = await loadIndex(client)
  const results = await Promise.allSettled(['First', 'Second'].map(name => saveEdition(client, empty, chapter(name))))
  const winner = results.find(item => item.status === 'fulfilled')
  const loser = results.find(item => item.status === 'rejected')
  assert.equal(loser.reason.code, 'DOCUMENT_CONFLICT')
  assert.deepEqual(await loadIndex(client), winner.value)
})

test('revision propagates to descendants, keeps published history and leaves a fork pinned to its ancestor', async () => {
  const client = clientForProject()
  const first = chapter('First')
  const second = chapter('Second', first.id)
  const third = chapter('Third', second.id)
  const fork = chapter('Second', first.id, { branch: 'private' })
  const revised = chapter('First', null, { body: '她打开那封信。', facts: [] })
  let index = await saveEdition(client, await loadIndex(client), first)
  index = await publishEdition(client, index, first.id)
  const original = index.entries[0]
  for (const item of [second, third, fork]) index = await saveEdition(client, index, item)
  assert.deepEqual(staleIds(index), new Set())
  const old = index
  index = await saveEdition(client, index, revised)
  assert.deepEqual(staleIds(index), new Set([first.id, second.id, third.id]))
  await assert.rejects(publishEdition(client, old, second.id), { code: 'DOCUMENT_CONFLICT' })
  for (const id of [first.id, second.id, third.id]) {
    await assert.rejects(publishEdition(client, index, id), { code: 'STALE_EDITION' })
  }
  await assert.rejects(publishEdition(client, index, fork.id), { code: 'BRANCH_ONLY' })
  await assert.rejects(saveEdition(client, index, chapter('Fourth', third.id)), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(saveEdition(client, index, chapter('Fourth', fork.id)), { code: 'INVALID_ARGUMENT' })
  index = await publishEdition(client, index, revised.id)
  const repaired = chapter('Second', revised.id)
  index = await saveEdition(client, index, repaired)
  assert.equal(staleIds(index).has(repaired.id), false)
  assert.deepEqual(index.entries[0], original)
  assert.deepEqual(await readEdition(client, original), first)
  assert.deepEqual(await loadIndex(client), index)
})

test('bad source, ambiguous evidence, oversized UTF-8 and invalid IDs fail before writing', async () => {
  const client = clientForProject()
  const empty = await loadIndex(client)
  for (const invalid of [{ id: '../x' }, { createdAt: '1' }, { parentId: crypto.randomUUID() }, { body: ' ' },
    { body: '信' }, { body: '那封信，那封信。' }, { facts: [null] }]) {
    await assert.rejects(saveEdition(client, empty, chapter('First', null, invalid)), { code: 'INVALID_ARGUMENT' })
  }
  const tooLarge = chapter('First', null, { note: '信'.repeat(175000) })
  await assert.rejects(saveEdition(client, empty, tooLarge), { code: 'LIMIT_EXCEEDED' })
  assert.equal(client.files.size, 0)
})

test('a full index does not leave a new unindexed edition behind', async () => {
  const client = clientForProject()
  const title = '信'.repeat(90000)
  const first = chapter('First', null, { title })
  const index = await saveEdition(client, await loadIndex(client), first)
  await assert.rejects(saveEdition(client, index, chapter('Second', first.id, { title })), { code: 'LIMIT_EXCEEDED' })
  assert.equal(client.files.size, 2)
  assert.deepEqual(await loadIndex(client), index)
})

test('invalid hashes, tampered evidence and damaged indexes are never treated as usable data', async () => {
  const client = clientForProject()
  const first = chapter('First')
  const index = await saveEdition(client, await loadIndex(client), first)
  const [entry] = index.entries
  for (const changed of [{ sha256: '0'.repeat(64) }, { digest: '0'.repeat(64) }, { title: 'Other' }]) {
    await assert.rejects(readEdition(client, { ...entry, ...changed }), { code: 'ARCHIVE_CORRUPT' })
  }
  const [file, manifest] = client.files.values()
  file.content = file.content.replace('收信', '未收信')
  await assert.rejects(readEdition(client, entry), { code: 'ARCHIVE_CORRUPT' })
  await assert.rejects(publishEdition(client, index, first.id), { code: 'ARCHIVE_CORRUPT' })
  for (const content of ['{', '{"format":2,"entries":[]}', JSON.stringify({ format: 1, entries: [entry, entry] })]) {
    manifest.content = content
    await assert.rejects(loadIndex(client), { code: 'ARCHIVE_CORRUPT' })
  }
  await assert.rejects(loadIndex({ request: async () => { throw error('PERMISSION_DENIED') } }),
    { code: 'PERMISSION_DENIED' })
})
