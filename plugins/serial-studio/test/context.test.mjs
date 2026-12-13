import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildPrompt, rankFacts, reviewDraft } from '../src/context.mjs'

const tail = '地上落着一张票。\n小满转身，看见玻璃上写着“打开柜子”。'
const claim = { kind: 'claim', who: '小满', text: '她说票是假的', quote: '“这是张假票。”' }
const promise = { kind: 'promise', who: '乔声', text: '要归还旧票', quote: '“明天还你。”' }
const secret = { kind: 'secret', text: 'hidden', who: 'hidden', title: 'hidden', quote: 'hidden' }

test('the prompt uses verbatim selected evidence and leaves commands inside the story data', () => {
  const brief = { rules: '不揭底', pov: '乔声限知', goal: '核对票号', stop: '撕开封条', tail }
  const facts = [
    { ...secret, selected: true },
    { ...claim, title: 'hidden', sourceId: 'hidden', aliases: ['hidden'], note: 'hidden' },
    { kind: 'fact', selected: false, text: 'hidden' },
    promise,
  ]
  const prompt = buildPrompt({ ...brief, facts })
  assert.equal(prompt, buildPrompt({ ...brief, facts: [claim, promise] }))
  assert.doesNotMatch(prompt, /hidden/)
  assert.deepEqual(JSON.parse(prompt.slice(prompt.indexOf('{'))), { ...brief, cards: [claim, promise] })
  assert.match(prompt, /claim.*unverified/)
  assert.match(prompt, /promise.*open/)
})

test('each mode keeps the writing language, direct output and tool restriction', () => {
  for (const [mode, task] of Object.entries({
    continue: /only new fiction/, rewrite: /replacement fiction/, beats: /three mutually exclusive/, review: /cite the exact phrase/,
  })) {
    const prompt = buildPrompt({ tail, mode, words: '725' })
    assert.match(prompt, task)
    assert.match(prompt, /same language as the tail/)
    assert.match(prompt, /no preamble.*Do not ask.*call tools/)
    assert.equal(prompt.includes('725'), ['continue', 'rewrite'].includes(mode))
  }
})

test('bounds count Unicode code points and report which input failed without clipping', () => {
  const exact = '𠮷'.repeat(4000)
  assert.ok(buildPrompt({ tail: exact, words: 100 }).includes(exact))
  assert.ok(buildPrompt({ tail, words: 2000, rules: '文'.repeat(16000) }).includes('2000'))
  for (const [input, code] of [
    [{ tail: '   ' }, 'tailRequired'],
    [{ tail: exact + '。' }, 'tailTooLong'],
    [{ mode: 'toString' }, 'modeInvalid'],
    [{ words: 99 }, 'wordsInvalid'],
    [{ words: 2001 }, 'wordsInvalid'],
    [{ words: 125.5 }, 'wordsInvalid'],
    [{ words: 'abc' }, 'wordsInvalid'],
    [{ rules: '文'.repeat(15999), facts: [claim] }, 'contextTooLong'],
    [{ facts: [{ ...claim, kind: 'private' }] }, 'factInvalid'],
    [{ facts: [{ ...claim, who: { note: 'hidden' } }] }, 'factInvalid'],
  ]) assert.throws(() => buildPrompt({ tail, ...input }), { code })
})

test('search preserves ambiguous aliases and returns only original visible records', () => {
  const shen = { kind: 'fact', who: '沈禾', aliases: ['阿禾'], text: '回声票被藏起。' }
  const lu = { kind: 'fact', who: '陆禾', aliases: '阿禾', text: '回声很响。' }
  const records = Object.freeze([secret, lu, shen, claim])
  assert.deepEqual(rankFacts(records, '  '), [lu, shen, claim])
  assert.deepEqual(rankFacts(records, 'hidden'), [])
  assert.deepEqual(rankFacts(records, '阿禾'), [lu, shen])
  assert.deepEqual(rankFacts(records, '回声票'), [shen, lu])
  assert.equal(rankFacts(records, '沈禾推开了车门')[0], shen)
  assert.deepEqual(rankFacts(records, '这是张假票'), [claim])
  assert.deepEqual(rankFacts(records, '她的决定'), [])
})

test('search handles English word boundaries, literal symbols and mixed scripts', () => {
  const ann = { kind: 'fact', title: 'The Ferry', text: 'A%_B', aliases: ['Ann'] }
  const jo = { kind: 'claim', text: 'Joanne, AxyB' }
  const records = [jo, ann]
  for (const query of ['ANN', 'Ａｎｎ', 'A%_B', 'the ferry', 'Ann下车了']) {
    assert.deepEqual(rankFacts(records, query), [ann])
  }
})

test('local checks catch an echoed start or last action and incomplete generation', () => {
  assert.deepEqual(reviewDraft({ tail, candidate: tail + '门开了。' }), ['repeat'])
  assert.deepEqual(reviewDraft({ tail, candidate: tail.slice(-15) + '门开了。' }), ['repeat'])
  assert.deepEqual(reviewDraft({ tail, candidate: '以下是续写的正文：\n她说，“' }), ['truncated', 'meta'])
  assert.deepEqual(reviewDraft({ candidate: 'Here is your continuation.\nThe door opened.' }), ['meta'])
  assert.deepEqual(reviewDraft({ candidate: 'The door swung open and he saw' }), ['truncated'])
  assert.deepEqual(reviewDraft({ tail, candidate: '“打开柜子？”她摇头，“不……”' }), [])
  assert.deepEqual(reviewDraft({ tail, candidate: '' }), [])
})

test('numbers compare equivalent units and stay quiet for unrelated or ambiguous changes', () => {
  const rules = '落款五月初三，票价两文。'
  assert.deepEqual(reviewDraft({ rules, candidate: '纸上写着五月初四，票价三文。' }), ['number'])
  assert.deepEqual(reviewDraft({ rules, candidate: '票价是２文，她却拿出三枚铜钱。' }), [])
  assert.deepEqual(reviewDraft({ rules, stop: '抬到四文', candidate: '四文成交。' }), [])
  assert.deepEqual(reviewDraft({ tail: 'Paid 5 coins.', candidate: 'The receipt said 7 coins.' }), ['number'])
  assert.deepEqual(reviewDraft({ tail: '小满十二岁。', candidate: '纸上写着12岁。' }), [])
})
