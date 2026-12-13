import assert from 'node:assert/strict'
import { test } from 'node:test'
import { feedbackFor, combineReviews } from '../src/feedback.mjs'
import { searchCatalog } from '../src/catalog.mjs'

const cards = ['a','b'].map(id => ({id,title:id,kind:'role',body:'Private prose ' + id,refs:[]}))
const data = {sourceHash:'1'.repeat(64), cards, reviews:{
  a:{state:'approved',note:'Checked',body:'Edited note'},
  b:{state:'pending',note:'Needs work'},
}}
test('feedback excludes source prose and merges only into records without decisions',async () => {
  const feedback = await feedbackFor(data)
  assert.ok(!JSON.stringify(feedback).includes('Private prose'))
  const current = {a:{state:'rejected',note:'Local'}}
  const merged = await combineReviews({...data,reviews:current},feedback)
  assert.deepEqual(merged,{reviews:{...current,b:data.reviews.b},added:1,conflicts:1})
  const reimport = await combineReviews(data,feedback)
  assert.equal(reimport.added + reimport.conflicts,0)
})

test('mismatched workspaces, tampered IDs, duplicate IDs and invalid decisions fail closed',async () => {
  const feedback = await feedbackFor(data)
  await assert.rejects(combineReviews({...data,cards:cards.slice(1)},feedback),{code:'feedbackMismatch'})
  await assert.rejects(combineReviews({...data,sourceHash:'0'.repeat(64)},feedback),{code:'feedbackMismatch'})
  for (const entry of [{id:'__proto__'}, {id:'a'}, {id:'b',review:{state:'new',note:''}}]) {
    const entries = [feedback.entries[0],{...feedback.entries[1],...entry}]
    await assert.rejects(combineReviews(data,{...feedback,entries}),{code:'INVALID_ARGUMENT'})
  }
})

test('the catalog searches review notes and requires every query term and filter to match', () => {
  const rows = cards.map(card => ({card,arcs:new Set(['A']),index:'c0001 ' + card.id}))
  const select = filter => searchCatalog(rows,filter,data.reviews).map(row => row.card.id)
  assert.deepEqual(select({query:'Ｃ０００１ edited'}),['a'])
  assert.deepEqual(select({state:'pending',kind:'role',arc:'A',query:'needs'}),['b'])
  assert.deepEqual(select({state:'pending',query:'Checked'}),[])
  assert.deepEqual(select({arc:'B'}),[])
})
