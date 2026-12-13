import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectChapters } from '../src/native-chapters.mjs'
import { validateBundle } from '../src/bundle.mjs'

function workspace(records, cards = []) {
  let start = 1
  const sections = records.map(([id, title, text, arc = '']) => {
    const section = { id, title, text, arc, start }
    start += text.split(/\r\n?|\n/).length - 1
    return section
  })
  return validateBundle({
    format: 'serial-studio/workspace', version: 1, author: '', title: 'Sample',
    sourceHash: '0'.repeat(64), sections, cards, plan: '', reviews: {},
  })
}

function contents(id, ...refs) {
  return {
    kind: 'contents', title: 'Editorial summary', body: 'Not manuscript text',
    tags: [], id, refs: refs.map(([s,l]) => ({s,l})),
  }
}

function parallel() {
  return workspace([
    ['S01', 'Announcement', 'Extra\n'],
    ['C01', 'Station', 'Station\r\n  Window  \r\n'],
    ['C02', 'Rain', 'A misplaced scene\n'],
    ['C03', 'Station', 'Reprint\n'],
    ['C04', 'Bridge', 'Bridge\nFootsteps\n'],
    ['F01', 'Notes', 'Intro\n'],
    ['V01', 'North', '1 Station\n\n2 Rain\n'],
    ['V02', 'South', '3 Bridge\n'],
    ['E02', '2 Rain', '2 Rain\nUmbrella\n'],
    ['E03', '3 Bridge', 'An alternate ending\n'],
  ], [
    contents('last', ['V02',12], ['C04',7], ['E03',15]),
    contents('second', ['E02',14], ['V01',11], ['C02',4]),
    contents('first', ['V01',9], ['C01',3]),
  ])
}

test('one chapter per directory line, in volume order, with edition repairs and no duplicate prose', () => {
  const data = parallel()
  const before = structuredClone(data)
  assert.deepEqual(projectChapters(data), [
    {volume:'North', title:'1 Station', body:'  Window  ', sourceId:'C01'},
    {volume:'North', title:'2 Rain', body:'Umbrella', sourceId:'E02'},
    {volume:'South', title:'3 Bridge', body:'Footsteps', sourceId:'C04'},
  ])
  assert.deepEqual(data, before)
})

test('a partial, ambiguous or duplicate mapping cannot silently omit or repeat a chapter', () => {
  for (const change of [
    cards => { cards.pop() },
    cards => { cards.push(contents('copy', ['V01',9], ['C03',5])) },
    cards => { cards.push(contents('blank', ['V01',10], ['C03',5])) },
    cards => { cards[2] = contents('first', ['V01',9], ['C04',7]) },
    cards => { cards[2] = contents('first', ['V01',9], ['S01',1]) },
    cards => { cards[2] = contents('first', ['V01',9], ['C01',3], ['V01',10]) },
  ]) {
    const data = parallel()
    change(data.cards)
    assert.throws(() => projectChapters(validateBundle(data)), {code:'INVALID_ARGUMENT'})
  }
})

test('plain manuscripts use arc and source order, preserving indentation and arbitrary chapter IDs', () => {
  const data = workspace([
    ['F01', 'Intro', 'Front matter\n'],
    ['custom', 'Opening', '\uFEFF# Opening\r\n　One\r\nTwo\r\n\r\n', 'Blue'],
    ['C01', 'Heading', 'A full first sentence.\n', 'Red'],
    ['S01', 'Notice', 'No publication this week\n'],
    ['E01', 'Comparison', 'Alternate ending\n'],
    ['C02', '', 'Untitled'],
  ])
  assert.deepEqual(projectChapters(data), [
    {volume:'Blue', title:'Opening', body:'　One\nTwo', sourceId:'custom'},
    {volume:'Red', title:'Heading', body:'A full first sentence.', sourceId:'C01'},
    {volume:'', title:'C02', body:'Untitled', sourceId:'C02'},
  ])
})
