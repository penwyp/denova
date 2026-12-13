import assert from 'node:assert/strict'
import test from 'node:test'
import { extractPlan, outlineStats } from '../src/outline.mjs'
import { samplePlan } from '../src/sample.mjs'

const error = code => Object.assign(new Error(code), { code })
const rows = sources => sources.map(({ id }) => ({ id, outline: '她拿到收据。', excerpt: 1 }))

// Simulate immediate host completions and create-only project documents without network access.
function host(reply = sources => JSON.stringify(rows(sources))) {
  const files = new Map()
  const prompts = []
  return {
    context: { scope: { projectId: 'book' } }, files, prompts,
    async request(path, options = {}) {
      if (path === '/agents/sessions') return { ref: { sessionId: 'writer' } }
      if (path === '/agents/sessions/writer/runs') {
        const { input } = JSON.parse(options.body)
        prompts.push(input.text)
        const sources = JSON.parse(input.text.split('\n\n').at(-1))
        return { status: 'completed', run: { runId: 'run' }, text: reply(sources) }
      }
      if (path.startsWith('/assets/document?path=')) {
        const file = files.get(path.split('=')[1])
        if (!file) throw error('NOT_FOUND')
        return file
      }
      assert.equal(path, '/assets/document')
      assert.equal(options.method, 'PUT')
      const { path: name, expectedRevision, content } = JSON.parse(options.body)
      assert.equal(expectedRevision, null)
      assert.match(name, /^outline-[a-f0-9]{64}\.json$/)
      if (files.has(name)) throw error('DOCUMENT_CONFLICT')
      files.set(name, { content, revision: 'saved' })
      return { revision: 'saved' }
    },
  }
}

const book = [
  { title: '第一章', body: '她抬起手。', note: 'private' },
  { title: 'private', body: 'private' },
  { title: '第三章', body: '他关了门。', facts: [{ kind: 'secret', text: 'private' }] },
]
const plan = [{ index: 2 }, { index: 0, reasons: ['private'] }, { index: 2 }]

test('batch uses only chosen chapters once in source order and reorders fenced JSON replies', async () => {
  const client = host(sources => '\x60\x60\x60json\n' + JSON.stringify(rows(sources).reverse()) + '\n\x60\x60\x60')
  const progress = []
  const markdown = await extractPlan(client, book, plan, { onProgress: report => progress.push(report) })
  assert.deepEqual(outlineStats(book, plan), { batches: 1, characters: 10 })
  assert.equal(client.prompts.length, 1)
  assert.doesNotMatch(client.prompts[0] + markdown, /private/)
  assert.match(client.prompts[0], /language of its source/)
  assert.match(markdown, /^## 1 第一章[\s\S]*> 她抬起手。[\s\S]*## 3 第三章[\s\S]*> 他关了门。$/)
  assert.deepEqual(progress, [{ done: 1, total: 1, markdown }])
})

test('the chosen sentence comes from the book and retains the original pronoun on cache hits', async () => {
  const chapters = [{ title: '夜', body: '她抬起手。“他关了门！”\n\nDid he? Yes.' }]
  let sent
  const client = host(sources => {
    sent = sources[0]
    return JSON.stringify([{ id: sent.id, outline: '她关门。', excerpt: 2 }])
  })
  const text = await extractPlan(client, chapters, samplePlan(chapters))
  assert.deepEqual(sent.excerpts, [[1, '她抬起手。'], [2, '“他关了门！”\n\n'], [3, 'Did he? '], [4, 'Yes.']])
  assert.equal(sent.excerpts.map(([, s]) => s).join(''), chapters[0].body)
  assert.match(text, /> “他关了门！”$/)
  assert.equal(await extractPlan(client, chapters, samplePlan(chapters)), text)
  assert.equal(client.prompts.length, 1)
  assert.doesNotMatch([...client.files.values()][0].content, /他关了门/)
})

test('balanced chunks retain every code point and progress can resume after cancellation', async () => {
  const body = '𠮷'.repeat(16000) + '月' + '风'.repeat(16000)
  const chapters = [{ title: '第一章', body }]
  const selected = samplePlan(chapters)
  assert.deepEqual(outlineStats(chapters, selected), { batches: 3, characters: 32001 })
  const seen = []
  const client = host(sources => {
    seen.push(...sources)
    return JSON.stringify(rows(sources))
  })
  const controller = new AbortController()
  await assert.rejects(extractPlan(client, chapters, selected, {
    signal: controller.signal, onProgress: () => controller.abort(),
  }), { code: 'ABORTED' })
  assert.equal(client.files.size, 1)
  const progress = []
  const text = await extractPlan(client, chapters, selected, { onProgress: p => progress.push(p) })
  const slices = seen.flatMap(source => source.excerpts.map(([, text]) => text))
  assert.equal(slices.join(''), body)
  assert.ok(slices.every(text => text.isWellFormed() && [...text].length <= 120 && [...text].length >= 60))
  assert.ok(seen.every(s => s.excerpts.every(([n], i) => n === i + 1)))
  assert.ok(seen.every(s => [...s.excerpts.map(([, text]) => text).join('')].length <= 16000))
  assert.deepEqual(progress.map(p => [p.done, p.total]), [[1, 3], [2, 3], [3, 3]])
  assert.ok(progress.every(p => text.startsWith(p.markdown)))
  assert.equal(progress.at(-1).markdown, text)
  assert.equal(text.match(/^## /gm).length, 1)
  assert.match(text, /### 1\.3 \/ 3/)
  assert.equal(await extractPlan(client, chapters, selected), text)
  assert.equal(client.prompts.length, 3)
})

test('selected body, heading and position invalidate cache, unrelated text and reasons do not', async () => {
  const client = host()
  const copy = structuredClone(book)
  await extractPlan(client, copy, plan)
  copy[1].body = 'unselected change'
  await extractPlan(client, copy, [{ index: 0 }, { index: 2 }])
  assert.equal(client.prompts.length, 1)
  copy[0].body += '她打开门。'
  await extractPlan(client, copy, plan)
  copy[0].title += ' 夜访'
  await extractPlan(client, copy, plan)
  await extractPlan(client, [copy[0], copy[2]], [{ index: 0 }, { index: 1 }])
  assert.equal(client.prompts.length, 4)
  assert.equal(client.files.size, 4)
})

test('a damaged cache, permissions failure or aborted request never incurs a replacement run', async () => {
  const client = host()
  await extractPlan(client, book, plan)
  const file = [...client.files.values()][0]
  file.content = file.content.replace('她拿到收据。', '被修改的文字。')
  await assert.rejects(extractPlan(client, book, plan), { code: 'ARCHIVE_CORRUPT' })
  file.content = '{'
  await assert.rejects(extractPlan(client, book, plan), { code: 'ARCHIVE_CORRUPT' })
  client.request = () => { throw error('PERMISSION_DENIED') }
  await assert.rejects(extractPlan(client, book, plan), { code: 'PERMISSION_DENIED' })
  await assert.rejects(extractPlan(client, book, plan, { signal: AbortSignal.abort() }), { code: 'ABORTED' })
  assert.equal(client.prompts.length, 1)
})

test('a competing save keeps its original verified result when the later writer detects a conflict', async () => {
  const first = host()
  const original = await extractPlan(first, book, plan)
  const second = host(sources => JSON.stringify(rows(sources).map(r => ({ ...r, outline: '另一份提纲。' }))))
  const { request } = second
  second.request = (path, options) => {
    if (path === '/assets/document') {
      for (const [key, file] of first.files) second.files.set(key, file)
    }
    return request(path, options)
  }
  assert.equal(await extractPlan(second, book, plan), original)
  assert.deepEqual(second.files, first.files)
  assert.equal(second.prompts.length, 1)
})

test('missing, repeated or invented records fail without saving or retrying', async () => {
  for (const reply of [
    () => 'Malformed',
    s => JSON.stringify(rows(s).slice(0, 1)),
    s => JSON.stringify([rows(s)[0], rows(s)[0]]),
    ...[undefined, null, 0, -1, 2, 1.5, '1'].map(excerpt =>
      s => JSON.stringify(rows(s).map(row => ({ ...row, excerpt })))),
    s => JSON.stringify(rows(s).map(r => ({ ...r, quote: '不存在的证据' }))),
  ]) {
    const client = host(reply)
    await assert.rejects(extractPlan(client, book, plan), { code: 'INCOMPLETE' })
    assert.equal(client.files.size, 0)
    assert.equal(client.prompts.length, 1)
  }
})

test('headings and narrative stay inert in Markdown. Empty sections require no invented evidence', async () => {
  const chapters = [{ title: '序言', body: '' }, { title: 'Chapter\n# injected', body: '<img>' }]
  const client = host(s => JSON.stringify(rows(s).map(r => ({ ...r, outline: '![x](https://invalid)\n<script>' }))))
  const text = await extractPlan(client, chapters, samplePlan(chapters))
  assert.match(text, /^## 1 序言\n\n## 2 Chapter/)
  assert.doesNotMatch(text, /<img|<script|!\[x\]|^# injected|https:\/\//m)
  assert.doesNotMatch(client.prompts[0], /序言/)
  assert.equal(await extractPlan(client, chapters, []), '')
  assert.equal(await extractPlan(client, chapters, [{ index: 0 }]), '## 1 序言')
  await assert.rejects(extractPlan(client, chapters, [{ index: 2 }]), { code: 'INVALID_ARGUMENT' })
  assert.equal(client.prompts.length, 1)
})
