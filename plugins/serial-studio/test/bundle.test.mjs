import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { bundleStore, validateBundle } from '../src/bundle.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const error = code => Object.assign(new Error(code), { code })
const approved = { card_1: { state: 'approved', note: '对过原文。', body: '修订内容。' } }

function sample(title = '雨季', tail = '风开始吹。') {
  const sections = [
    {id:'S001',title:'卷首',start:1,arc:'',text:'卷首\r\n\r\n'},
    {id:'C0001',title:'车站',start:3,arc:'小镇',text:'车站\r\n窗里有光。\r\n' + tail},
  ]
  return {
    format:'serial-studio/workspace', version:1, title, author:'', plan:'一个未定结尾。',
    sourceHash:hash(sections.map(item => item.text).join('')), sections,
    cards:[{id:'card_1',kind:'event',title:'窗',body:'有一扇窗。',tags:['窗'],refs:[{s:'C0001',l:4}]}],
    reviews:{}, studio:{ empty: true }, extra:{ untouched:[7] },
  }
}

// Match the host's compare-and-swap contract and enforce both byte ceilings.
function project() {
  const files = new Map()
  const writes = []
  return {
    files, writes,
    async request(path, options = {}) {
      const url = new URL(path, 'http://localhost')
      assert.equal(url.pathname, '/assets/document')
      if (options.method !== 'PUT') {
        const row = files.get(url.searchParams.get('path'))
        if (!row) throw error('NOT_FOUND')
        return { ...row }
      }
      const { path:name, content, expectedRevision } = JSON.parse(options.body)
      assert.match(name, /^[a-z0-9-]+\.json$/)
      assert.ok(Buffer.byteLength(content) <= 512 * 1024)
      assert.ok(Buffer.byteLength(options.body) <= 1024 * 1024)
      JSON.parse(content)
      if (expectedRevision !== (files.get(name)?.revision ?? null)) throw error('DOCUMENT_CONFLICT')
      const revision = 'sha256:' + hash(content)
      writes.push(name)
      files.set(name, { content, revision })
      return { revision }
    },
  }
}

test('validate physical lines, unique IDs, reference ownership and review data before writing', async () => {
  const original = sample()
  assert.strictEqual(validateBundle(original), original)
  for (const change of [
    data => { data.version = 9 },
    data => { data.cards.push(data.cards[0]) },
    data => { data.sections[1].start = 4 },
    data => { data.sections[1].id = 'S001' },
    data => { data.cards[0].refs[0].s = 'S001' },
    data => { data.cards[0].refs[0].l = 6 },
    data => { data.cards[0].tags.push(null) },
    data => { data.cards[0].id = '__proto__' },
    data => { data.reviews = { other:{state:'pending',note:''} } },
    data => { data.reviews = { card_1:{state:'unexpected',note:''} } },
  ]) {
    const data = sample()
    change(data)
    assert.throws(() => validateBundle(data), {code:'INVALID_ARGUMENT'})
  }
  const host = project()
  const store = bundleStore(host)
  await assert.rejects(store.install(original), {code:'DOCUMENT_CONFLICT'})
  assert.equal(await store.load(), null)
  original.sections[1].text += '另一个版本。'
  await assert.rejects(store.install(original), {code:'ARCHIVE_CORRUPT'})
  assert.equal(host.writes.length,0)
})

test('interrupted staged blocks are invisible and reused on retry with exact UTF-8 and CRLF round-trip', async () => {
  const host = project()
  const store = bundleStore(host)
  await store.load()
  const original = sample()
  await store.install(original)
  const large = sample('春天', '🌈\r\n' + randomBytes(850000).toString('base64'))
  let total
  await assert.rejects(store.install(large, (done, count) => {
    total = count
    if (done === 2) throw error('OFFLINE')
  }), {code:'OFFLINE'})
  assert.ok(total >= 3)
  assert.deepEqual(await bundleStore(host).load(), original)
  const before = host.writes.length
  const progress = []
  await store.install(large, done => progress.push(done))
  assert.deepEqual(progress, Array.from({length:total}, (_, i) => i + 1))
  assert.equal(host.writes.length - before, total - 2 + 1)
  assert.deepEqual(await bundleStore(host).load(), large)
  assert.equal(await bundleStore(project()).load(), null)
})

test('a normal review edit writes only the head, and a larger overlay can spill into blocks', async () => {
  const host = project()
  const store = bundleStore(host)
  await store.load()
  const data = sample()
  await store.install(data)
  const count = host.writes.length
  await store.saveReviews(approved)
  assert.equal(host.writes.length, count + 1)
  assert.deepEqual(await bundleStore(host).load(), { ...data, reviews: approved })
  await assert.rejects(store.saveReviews({other:{state:'pending',note:''}}), {code:'INVALID_ARGUMENT'})
  const reviews = {card_1:{state:'rejected',note:randomBytes(160000).toString('base64')}}
  await store.saveReviews(reviews)
  assert.deepEqual(await bundleStore(host).load(), { ...data, reviews })
})

test('rollback retains old reviews, including after a repeated install and a new review', async () => {
  const host = project()
  const store = bundleStore(host)
  await store.load()
  const old = sample()
  await store.install(old)
  await store.saveReviews(approved)
  assert.equal(store.canRollback,false)
  const fresh = sample('秋天')
  await store.install(fresh)
  await store.install(fresh)
  await store.saveReviews({card_1:{state:'pending',note:'review'}})
  const reopened = bundleStore(host)
  await reopened.load()
  assert.equal(reopened.canRollback,true)
  assert.deepEqual(await reopened.rollback(), { ...old, reviews:approved })
  assert.equal(reopened.canRollback,false)
  await assert.rejects(reopened.rollback(),{code:'NOT_FOUND'})
  assert.deepEqual(await bundleStore(host).load(), { ...old, reviews:approved })
})

test('a slower installation cannot overwrite a concurrent review or roll back across a conflict', async () => {
  const host = project()
  const a = bundleStore(host)
  const b = bundleStore(host)
  await a.load()
  await a.install(sample('旧版'))
  await a.install(sample())
  await b.load()
  await assert.rejects(b.install(sample('另一本书'), () => a.saveReviews(approved)), {code:'DOCUMENT_CONFLICT'})
  await assert.rejects(b.saveReviews({}), {code:'DOCUMENT_CONFLICT'})
  await assert.rejects(b.rollback(), {code:'DOCUMENT_CONFLICT'})
  assert.deepEqual(await bundleStore(host).load(), { ...sample(), reviews:approved })
})

test('an interrupted final response can be retried without replacing a newer head', async () => {
  const host = project()
  const store = bundleStore(host)
  await store.load()
  await store.install(sample())
  const request = host.request
  let dropped = false
  host.request = async (path, options) => {
    const result = await request(path, options)
    if (!dropped && options.method === 'PUT' && JSON.parse(options.body).expectedRevision) {
      dropped = true
      throw error('OFFLINE')
    }
    return result
  }
  await assert.rejects(store.install(sample('夏天')), {code:'OFFLINE'})
  await store.install(sample('夏天'))
  assert.deepEqual(await store.rollback(), sample())
})

test('missing or damaged immutable blocks never produce a partial active workspace', async () => {
  const host = project()
  const store = bundleStore(host)
  await store.load()
  await store.install(sample())
  const path = host.writes[0]
  host.files.get(path).content = '"corrupt"'
  await assert.rejects(store.load(), {code:'ARCHIVE_CORRUPT'})
  await assert.rejects(store.install(sample('other')), {code:'DOCUMENT_CONFLICT'})
  host.files.delete(path)
  await assert.rejects(bundleStore(host).load(), {code:'ARCHIVE_CORRUPT'})
})
