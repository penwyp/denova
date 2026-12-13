import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { loadIndex, publishEdition, readEdition, saveEdition } from '../src/archive.mjs'
import { captureStudio, checkStudio, restoreStudio, seedStudio } from '../src/snapshot.mjs'
import { privateDoc } from '../src/workspace.mjs'

const error = code => Object.assign(new Error(code), { code })
const digest = data => createHash('sha256').update(data).digest('hex')

function project() {
  const files = new Map()
  const writes = []
  return {
    files, writes,
    async request(path, options = {}) {
      const url = new URL(path, 'http://localhost')
      assert.equal(url.pathname, '/assets/document')
      if (!options.method || options.method === 'GET') {
        const name = url.searchParams.get('path')
        assert.match(name, /^(?:working|serial-index|author-plan|edition-[a-f0-9-]{36})\.json$/)
        const data = files.get(name)
        if (!data) throw error('NOT_FOUND')
        return { ...data }
      }
      assert.equal(options.method, 'PUT')
      const { path: name, expectedRevision, content } = JSON.parse(options.body)
      writes.push(name)
      if (expectedRevision !== (files.get(name)?.revision ?? null)) throw error('DOCUMENT_CONFLICT')
      const revision = digest(content)
      files.set(name, { content, revision })
      return { revision }
    },
  }
}

async function original() {
  const client = project()
  const base = {
    chapter: 'a', id: crypto.randomUUID(), title: '雾', createdAt: new Date().toISOString(),
    body: '她没听见钟响。', note: '复查停钟时间。', branch: 'main', parentId: null,
    facts: [{ kind: 'secret', text: '她并不知道钟停了。', quote: '没听见钟响', who: '作者' }],
  }
  const branch = { ...base, id: crypto.randomUUID(), parentId: base.id, branch: 'private' }
  let index = await saveEdition(client, await loadIndex(client), base)
  index = await publishEdition(client, index, base.id)
  await saveEdition(client, index, branch)
  const plan = privateDoc(client, 'author-plan')
  await plan.read()
  await plan.save({ text: '她该何时回家？' })
  const draft = privateDoc(client, 'working')
  await draft.read()
  await draft.save({
    chapterId: 'b',
    values: {
      title: '第二章', body: '月亮升起。', tail: '钟响。', goal: '', rules: '', stop: '',
      pov: '', words: '600', mode: 'continue', result: '桥上有人。',
    },
    manual: true, variants: [{ mode: 'continue', text: '她站在桥头。', stale: true }],
    candidate: { mode: 'continue', partial: false },
    link: { parentId: branch.id, branch: branch.branch, note: '', facts: [{ kind: 'fact', text: '', quote: '', who: '' }] },
  })
  return client
}

test('saved writing survives JSON round-trip, including private branches, incomplete draft evidence and publication', async () => {
  const source = await original()
  const snapshot = JSON.parse(JSON.stringify(await captureStudio(source)))
  const target = project()
  await checkStudio(target, snapshot)
  assert.equal(target.writes.length, 0)
  await restoreStudio(target, snapshot)
  assert.deepEqual(target.files, source.files)
  assert.deepEqual(await captureStudio(target), snapshot)
  const { entries } = await loadIndex(target)
  assert.ok(entries[0].publishedAt)
  assert.equal(entries[1].publishedAt, null)
  assert.equal((await readEdition(target, entries[1])).facts[0].kind, 'secret')
  const count = target.writes.length
  await restoreStudio(target, snapshot)
  assert.equal(target.writes.length, count)
})

test('an initial author plan fills a missing document without replacing other stored work', async () => {
  const target = await original()
  target.files.delete('author-plan.json')
  target.writes.length = 0
  await restoreStudio(target, await seedStudio('她不再回家。'))
  assert.deepEqual(target.writes, ['author-plan.json'])
  assert.deepEqual(await privateDoc(target, 'author-plan').read(), { text: '她不再回家。' })
  await restoreStudio(target, await captureStudio(project()))
  assert.deepEqual(target.writes, ['author-plan.json'])
})

test('a damaged edition, unsafe path or unrecognized working data never starts an import', async () => {
  const snapshot = await captureStudio(await original())
  const target = project()
  for (const mutate of [
    data => { data.editions[1] = data.editions[1].replace('作者', '读者') },
    data => { data.editions.pop() },
    data => { data.working += ' ' },
    data => { data.plan = '{}' },
    data => { data.index = data.index.replace(/"id":"[^"]+"/, '"id":"../x"') },
    data => { data['../working.json'] = data.working },
  ]) {
    const data = structuredClone(snapshot)
    mutate(data)
    await assert.rejects(restoreStudio(target, data), { code: 'ARCHIVE_CORRUPT' })
  }
  const broken = await original()
  broken.files.get('working.json').content = '{"version":1,"value":{}}'
  await assert.rejects(captureStudio(broken), { code: 'ARCHIVE_CORRUPT' })
  assert.equal(target.writes.length, 0)
})

test('a conflict with the last incoming document prevents earlier writes', async () => {
  const source = await original()
  const target = project()
  const snapshot = await captureStudio(source)
  const working = privateDoc(target, 'working')
  await working.read()
  await working.save({ untouched: true })
  await assert.rejects(checkStudio(target, snapshot), { code: 'DOCUMENT_CONFLICT' })
  await assert.rejects(restoreStudio(target, snapshot), { code: 'DOCUMENT_CONFLICT' })
  assert.deepEqual(target.writes, ['working.json'])
  assert.deepEqual(await working.read(), { untouched: true })
})

test('a failed index write is retriable and never publishes a partial edition list', async () => {
  const source = await original()
  const snapshot = await captureStudio(source)
  const target = project()
  const interrupted = {
    async request(path, options) {
      if (options?.method === 'PUT' && JSON.parse(options.body).path === 'serial-index.json') throw error('NETWORK')
      return target.request(path, options)
    },
  }
  await assert.rejects(restoreStudio(interrupted, snapshot), { code: 'NETWORK' })
  assert.deepEqual(await loadIndex(target), { revision: null, entries: [] })
  assert.equal(target.writes.filter(name => name.startsWith('edition-')).length, 2)
  await restoreStudio(target, snapshot)
  assert.deepEqual(target.files, source.files)
  assert.equal(target.writes.filter(name => name.startsWith('edition-')).length, 2)
})

test('a racing writer wins and capture fails if author documents changed during the read', async () => {
  const source = await original()
  const snapshot = await captureStudio(source)
  const target = project()
  const plan = await seedStudio('来自另一个窗口')
  const racing = {
    async request(path, options) {
      if (options?.method === 'PUT' && JSON.parse(options.body).path === 'author-plan.json') {
        await restoreStudio(target, plan)
      }
      return target.request(path, options)
    },
  }
  await assert.rejects(restoreStudio(racing, snapshot), { code: 'DOCUMENT_CONFLICT' })
  assert.deepEqual(await privateDoc(target, 'author-plan').read(), { text: '来自另一个窗口' })
  const changing = {
    async request(path, options) {
      if (path.includes('edition-')) source.files.delete('working.json')
      return source.request(path, options)
    },
  }
  await assert.rejects(captureStudio(changing), { code: 'DOCUMENT_CONFLICT' })
})
