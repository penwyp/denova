import assert from 'node:assert/strict'
import { test } from 'node:test'
import { splitBook } from '../src/manuscript.mjs'
import { detectStarts, samplePlan } from '../src/sample.mjs'

const sequence = (start, length) => Array.from({ length }, (_, i) => start + i)
const titled = titles => titles.map(title => ({ title, body: '' }))

test('takes exactly ten, twenty and ten in order with floor rounding for odd lengths', () => {
  for (const size of [1000, 1001]) {
    const chapters = titled(sequence(1, size).map(i => `第${i}章`))
    const plan = samplePlan(chapters)
    assert.deepEqual(plan.map(item => item.index), [
      ...sequence(0, 10), ...sequence(490, 20), ...sequence(size - 10, 10),
    ])
    assert.deepEqual(plan[0].reasons, ['first', 'open'])
    assert.deepEqual(plan[9].reasons, ['first'])
    assert.deepEqual(plan[10].reasons, ['middle'])
    assert.deepEqual(plan[29].reasons, ['middle'])
    assert.deepEqual(plan[30].reasons, ['last'])
    assert.deepEqual(plan.at(-1).reasons, ['last', 'close'])
  }
})

test('deduplicates overlapping selections and retains all reasons for short books', () => {
  assert.deepEqual(detectStarts([]), [])
  assert.deepEqual(samplePlan([]), [])
  assert.deepEqual(samplePlan(titled([''])), [
    { index: 0, reasons: ['first', 'middle', 'last', 'open', 'close'] },
  ])
  const plan = samplePlan(titled(Array(23).fill('')))
  assert.deepEqual(plan.map(item => item.index), sequence(0, 23))
  assert.deepEqual(plan[0].reasons, ['first', 'open'])
  assert.deepEqual(plan[1].reasons, ['first', 'middle'])
  assert.deepEqual(plan[20].reasons, ['middle', 'last'])
  assert.deepEqual(plan[21].reasons, ['last'])
})

test('finds folded and standalone volume headings without double-counting the first chapter', () => {
  const chapters = splitBook([
    '## 第一卷', '第一章', '第二章', '第２卷', '甲', '第一章', '第二章',
    '卷三', '第一章', '第二章', '第 肆 部 第1章', '第肆部 第2章', '第五部 第01章',
  ].join('\n'))
  assert.deepEqual(detectStarts(chapters), [0, 2, 5, 7, 9])
  const plan = samplePlan(chapters)
  assert.deepEqual(plan.filter(item => item.reasons.includes('close')).map(item => item.index), [1, 4, 6, 8, 9])
  assert.deepEqual(plan.at(-1).reasons, ['first', 'middle', 'last', 'open', 'close'])
})

test('recognizes localized volume labels and credible numbering resets', () => {
  assert.deepEqual(detectStarts(titled(['上卷', '第一章', '下卷', '第一章'])), [0, 2])
  assert.deepEqual(detectStarts(titled(['卷一 第一回', '卷一 第二回', '卷二 第三回'])), [0, 2])
  assert.deepEqual(detectStarts(titled(['第九章', '第八章', '第〇一章', '第一章', '第２章', '第零章', '第壹章'])), [0, 2, 5])
  assert.deepEqual(detectStarts(titled(['第十二回', '第一回', 'Chapter IV', 'Chapter I'])), [0, 1, 3])
})

test('does not invent boundaries from body references, titles mentioning a chapter, or changed units', () => {
  const chapters = titled(['', '第十章', '关于第一章', '第一节', '第二节', '第一回', '番外', ''])
  for (const chapter of chapters) chapter.body = '第二卷\n第一章'
  assert.deepEqual(detectStarts(chapters), [0])
  assert.deepEqual(detectStarts(titled(['', '', ''])), [0])
})

test('explicit starts override inference, sort and deduplicate, including one-chapter volumes', () => {
  const chapters = titled(Array(100).fill(''))
  chapters[25].title = '第二卷'
  const automatic = samplePlan(chapters)
  assert.deepEqual(automatic.filter(item => [24, 25].includes(item.index)), [
    { index: 24, reasons: ['close'] }, { index: 25, reasons: ['open'] },
  ])
  const starts = [75, 21, 20, 21]
  const plan = samplePlan(chapters, starts)
  assert.deepEqual(plan.filter(item => item.index >= 10 && item.index < 40), [
    { index: 19, reasons: ['close'] }, { index: 20, reasons: ['open', 'close'] }, { index: 21, reasons: ['open'] },
  ])
  assert.deepEqual(plan.filter(item => item.reasons.includes('open')).map(item => item.index), [0, 20, 21, 75])
  assert.deepEqual(plan.filter(item => item.reasons.includes('close')).map(item => item.index), [19, 20, 74, 99])
  assert.deepEqual(starts, [75, 21, 20, 21])
})

test('rejects invalid boundaries instead of silently falling back to inference', () => {
  for (const value of [null, '1', [NaN], [Infinity], [0.5], ['0'], [-1], [0, 2]]) {
    assert.throws(() => samplePlan(titled(['', '']), value), { code: 'VOLUME_RANGE' })
  }
  assert.throws(() => samplePlan([], [0]), { code: 'VOLUME_RANGE' })
})
