import assert from 'node:assert/strict'
import { test } from 'node:test'
import { additionFor, mergeCandidate, parseStarts, privateDoc } from '../src/workspace.mjs'
import { planSections } from '../src/sample.mjs'

test('continuations preserve the seam and rewrites require the literal ending', () => {
  assert.equal(mergeCandidate('她打开', '打开', '了窗。', 'continue'), '她打开了窗。')
  assert.equal(mergeCandidate('她打开了窗。\n', '', '下雨了。', 'continue'), '她打开了窗。\n\n下雨了。')
  assert.equal(mergeCandidate('她打开了窗。', '窗。', '门。', 'rewrite'), '她打开了门。')
  for (const tail of ['', '打开']) {
    assert.throws(() => mergeCandidate('她打开了窗。', tail, '门。', 'rewrite'), { code:'REWRITE_END' })
  }
  assert.throws(() => mergeCandidate('旧句', '', '旧句', 'continue'), {code:'DUPLICATE'})
  assert.throws(() => mergeCandidate('旧句', '', '审稿', 'review'), {code:'REVIEW_ONLY'})
  assert.throws(() => additionFor('旧稿', '改稿'), {code:'appendOnly'})
})

test('exclude notices before centering and preserve file positions', () => {
  const chapters = Array.from({length:104},(_,i) => ({title:'Chapter ' + (i + 1)}))
  const starts = parseStarts('1，26、 77, 95')
  const skip = parseStarts('1, 26, 103, 104')
  const plan = planSections(chapters,starts,skip)
  const positions = key => plan.filter(row => row.reasons.includes(key)).map(row => row.index+1)
  assert.deepEqual(positions('open'),[2,27,77,95])
  assert.deepEqual(positions('close'),[25,76,94,102])
  assert.deepEqual(positions('middle'),Array.from({length:20},(_,i) => 43 + i))
  assert.equal(positions('last').length,10)
  assert.equal(positions('first').length,10)
  assert.equal(plan.length,44)
  assert.throws(() => planSections(chapters,starts,[104]),{code:'VOLUME_RANGE'})
  assert.throws(() => planSections([{}],[],[0]),{code:'VOLUME_RANGE'})
  assert.throws(() => parseStarts('1, 0'),{code:'VOLUME_RANGE'})
})

test('private documents require a read, create exclusively and never force a conflicting write', async () => {
  let stored
  const client = { async request(path, options) {
    if (options?.method !== 'PUT') {
      if (!stored) throw Object.assign(new Error(), {code:'NOT_FOUND'})
      return stored
    }
    const {expectedRevision, content} = JSON.parse(options.body)
    if (expectedRevision !== (stored?.revision ?? null)) throw Object.assign(new Error(),{code:'DOCUMENT_CONFLICT'})
    stored = { revision:crypto.randomUUID(), content }
    return stored
  }}
  const initial = privateDoc(client,'chapter')
  const other = privateDoc(client,'chapter')
  await assert.rejects(initial.save({}),{code:'DOCUMENT_CONFLICT'})
  assert.equal(await initial.read(),null)
  await other.read()
  await initial.save({text:'first'})
  await assert.rejects(other.save({text:'second'}),{code:'DOCUMENT_CONFLICT'})
  assert.deepEqual(await other.read(),{text:'first'})
  await initial.save({text:'revision'})
  await assert.rejects(other.save({text:'second'}),{code:'DOCUMENT_CONFLICT'})
  await assert.rejects(initial.save({text:'大'.repeat(180000)}),{code:'LIMIT_EXCEEDED'})
  assert.deepEqual(await other.read(),{text:'revision'})
})
