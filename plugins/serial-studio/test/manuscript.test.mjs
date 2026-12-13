import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendChapter, assertFresh, readBook, readChapter, splitBook } from '../src/manuscript.mjs'
import { additionFor, mergeCandidate } from '../src/workspace.mjs'

test('preserves the preface, indentation, punctuation, repeated titles and the unfinished last chapter', () => {
  const text = [
    '\uFEFF《潮汐》', '　　献给你。', '',
    '## 序章　海雾', '“走吗？”她说。  ', '　　没有回答。',
    '第〇一章：你听见了吗？', '第三回，她终于推开了门。', '他翻到了第十二章。',
    '　第十二回　春来', '又是一年。', '第十二回　春来', '次年。',
    '第 １２ 节—回信', '“信呢？”', '番外（二）· 来客', '访客已至。', '第十三章',
  ].join('\r\n')
  assert.deepEqual(splitBook(text), [
    { title: '', body: '《潮汐》\n　　献给你。' },
    { title: '序章　海雾', body: '“走吗？”她说。  \n　　没有回答。' },
    { title: '第〇一章：你听见了吗？', body: '第三回，她终于推开了门。\n他翻到了第十二章。' },
    { title: '第十二回　春来', body: '又是一年。' },
    { title: '第十二回　春来', body: '次年。' },
    { title: '第 １２ 节—回信', body: '“信呢？”' },
    { title: '番外（二）· 来客', body: '访客已至。' },
    { title: '第十三章', body: '' },
  ])
})

test('preserves standalone, inline and introductory volume titles when numbers restart', () => {
  assert.deepEqual(splitBook('第一卷 风起\n\n第一章 夜\n甲\n## 卷二：雨\n### 第一章 夜\n乙\n第三卷第一章\n丙\n下卷\n卷首引言。\n第一章 夜\n丁'), [
    { title: '第一卷 风起 · 第一章 夜', body: '甲' },
    { title: '卷二：雨 · 第一章 夜', body: '乙' },
    { title: '第三卷第一章', body: '丙' },
    { title: '下卷', body: '卷首引言。' },
    { title: '第一章 夜', body: '丁' },
  ])
})

test('supports Markdown and English headings, ignoring title examples inside a fence', () => {
  const sample = '~~~md\n# 第二章\nChapter 5\n~~~'
  assert.deepEqual(splitBook(`# Intro ###\n${sample}\nCHAPTER IV — Ice\rA.\rChapter 23: Fire\rB.`), [
    { title: 'Intro', body: sample },
    { title: 'CHAPTER IV — Ice', body: 'A.' },
    { title: 'Chapter 23: Fire', body: 'B.' },
  ])
  assert.deepEqual(splitBook('　　无标题。\n\n末行'), [{ title: '', body: '　　无标题。\n\n末行' }])
})

test('retains the complete body of every chapter of a thousand-chapter local book', async () => {
  const chapters = Array.from({ length: 1000 }, (_, i) => ({
    title: `第${i + 1}章　渡口`,
    body: `“${i + 1}。”\n` + '　　故事还在继续……'.repeat(100),
  }))
  const book = new File([chapters.map(c => c.title + '\n' + c.body).join('\n\n')], '旧书.TXT')
  assert.deepEqual(await readBook(book), { chapters, encoding: 'utf-8' })
})

test('decodes GB18030 four-byte characters, UTF-8 BOM and both UTF-16 byte orders', async () => {
  const text = '第一章　风起\n“中文……”𠀀。'
  const chapters = [{ title: '第一章　风起', body: '“中文……”𠀀。' }]
  const gb = Buffer.from('b5dad2bbd5c2a1a1b7e7c6f00aa1b0d6d0cec4a1ada1ada1b195328236a1a3', 'hex')
  assert.deepEqual(await readBook(new File([gb], '书.txt')), { chapters, encoding: 'gb18030' })
  assert.deepEqual(await readBook(new File(['\uFEFF', text], '书.MD')), { chapters, encoding: 'utf-8' })
  for (const bom of ['', '\uFEFF']) {
    const bytes = Buffer.from(bom + text, 'utf16le')
    assert.deepEqual(await readBook(new File([bytes], '书.md')), { chapters, encoding: 'utf-16le' })
    assert.deepEqual(await readBook(new File([bytes.swap16()], '书.md')), { chapters, encoding: 'utf-16be' })
  }
})

test('rejects unsupported, empty, malformed and oversized books before parsing', async () => {
  await assert.rejects(readBook(new File(['book'], 'book.docx')), { code: 'BOOK_TYPE' })
  await assert.rejects(readBook(new File([' \t\n　'], 'empty.md')), { code: 'BOOK_EMPTY' })
  const large = { name: 'large.txt', size: 32 * 1024 * 1024 + 1, arrayBuffer: () => assert.fail('read') }
  await assert.rejects(readBook(large), { code: 'BOOK_LIMIT' })
  for (const hex of ['ff', '00000000', 'efbbbfb5da', 'fffe01', 'feffd800', '03040506']) {
    await assert.rejects(readBook(new File([Buffer.from(hex, 'hex')], 'bad.txt')), { code: 'BOOK_ENCODING' })
  }
})

const path = 'chapters/v00001-风起/第一章 #1 & 2.md'
const snapshot = { content: '# 第一章\r\n\r\n　　旧稿。  \r\n', revision: 'r1' }

test('refreshes the exact nested project path and appends without rewriting original bytes', async () => {
  const calls = []
  const client = {
    async request(url, options = {}) {
      calls.push([url, options.method || 'GET'])
      if (!options.method) return snapshot
      assert.deepEqual(JSON.parse(options.body), { path, content: expected, expectedRevision: 'r1' })
      return { revision: 'r2' }
    },
  }
  const expected = snapshot.content + '\r\n　　新稿。\r\n第二行。'
  assert.deepEqual(await readChapter(client, path), snapshot)
  assert.deepEqual(await appendChapter(client, path, 'r1', '\n　　新稿。\n第二行。'), { content: expected, revision: 'r2' })
  const get = ['/project-content/file?path=' + encodeURIComponent(path), 'GET']
  assert.deepEqual(calls, [get, get, ['/project-content/file', 'PUT']])
})

test('writes exactly the approved continuation, preserving partial sentences and blank lines', async () => {
  const original = '他推开'
  const continued = mergeCandidate(original, original, '了门。', 'continue')
  assert.equal(continued, '他推开了门。')
  for (const current of [continued, original + ' 一步。 ', original + '\n一行。', original + '\n\n　　两行。', original + '\n\n\n三行。\n']) {
    const added = additionFor(original, current)
    assert.equal(added, current.slice(original.length))
    const client = { request(_, options) {
      if (options.method !== 'PUT') return { content: '# 第一章\r\n' + original, revision: 'r1' }
      assert.equal(JSON.parse(options.body).content, '# 第一章\r\n' + current.replaceAll('\n', '\r\n'))
      return { revision: 'r2' }
    } }
    const saved = await appendChapter(client, path, 'r1', added)
    assert.equal(saved.content.replaceAll('\r\n', '\n'), '# 第一章\n' + current)
  }
  assert.throws(() => additionFor(original, '改过的前文。'), { code: 'appendOnly' })
  assert.throws(() => additionFor(original, original + '\n　'), { code: 'EMPTY' })
})

test('blocks invalid chapter paths before issuing any request', async () => {
  for (const value of [
    null, '', 'book.md', 'chapters/.txt', '/chapters/a.md', 'chapters/../other/book.md',
    'chapters/./a.txt', 'chapters//book.md', 'chapters/a\\b.md', 'chapters/c:\\book.md',
    'chapters/file.json', 'chapters/a.md?path=b.md', 'chapters/CON.txt', 'chapters/e\u0301.txt',
    'chapters/\x00.txt', 'chapters/' + '长'.repeat(80) + '.md',
  ]) {
    await assert.rejects(readChapter({ request: () => assert.fail('request') }, value), { code: 'CHAPTER_PATH' })
  }
})

test('never writes over missing, changed or unversioned files or appends duplicate or empty drafts', async () => {
  const client = { request: (_, options) => {
    assert.notEqual(options?.method, 'PUT')
    return snapshot
  } }
  await assert.rejects(assertFresh(client, path, 'prior'), { code: 'STALE' })
  for (const revision of ['prior', '', 'missing', null]) {
    await assert.rejects(appendChapter(client, path, revision, '新稿。'), { code: 'STALE' })
  }
  await assert.rejects(appendChapter(client, path, 'r1', '　\n'), { code: 'EMPTY' })
  await assert.rejects(appendChapter(client, path, 'r1', '　旧稿。\n'), { code: 'DUPLICATE' })
  const missing = { request() { throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' }) } }
  await assert.rejects(appendChapter(missing, path, 'r1', '新稿。'), { code: 'NOT_FOUND' })
  for (const revision of ['missing', undefined]) {
    const broken = { request: () => ({ content: '', revision }) }
    await assert.rejects(appendChapter(broken, path, 'r1', '新稿。'), { code: 'STALE' })
  }
})

test('uses UTF-8 byte limits for the whole chapter, including approved newlines', async () => {
  let puts = 0
  const client = { request(_, options) {
    if (options?.method === 'PUT') {
      puts++
      return { revision: 'r2' }
    }
    return { content: 'a'.repeat(512 * 1024 - 5), revision: 'r1' }
  } }
  const exact = await appendChapter(client, 'chapters/a.txt', 'r1', '\n\n界')
  assert.equal(Buffer.byteLength(exact.content), 512 * 1024)
  await assert.rejects(appendChapter(client, path, 'r1', '\n\n\n界'), { code: 'LIMIT_EXCEEDED' })
  assert.equal(puts, 1)
})

test('reports a host-side revision race as stale without retrying', async () => {
  let puts = 0
  const client = { request(_, options) {
    if (options?.method !== 'PUT') return snapshot
    puts++
    throw Object.assign(new Error('race'), { code: 'DOCUMENT_CONFLICT' })
  } }
  await assert.rejects(appendChapter(client, path, 'r1', '新稿。'), { code: 'STALE' })
  assert.equal(puts, 1)
})
