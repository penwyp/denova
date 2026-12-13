import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectLore } from '../src/native-lore.mjs'

const categories = ['character','world','item','faction','location'].map(id => ({id,name:id}))
const t = key => key
const card = (id, kind, title, body = id, tags = [], l = 3) =>
  ({id,kind,title,body,tags,refs:[{s:'C1',l}]})
const bundle = (cards, reviews = {}) => ({
  title:'Station', sourceHash:'c'.repeat(64), cards, reviews,
  sections:[{id:'C1',title:'Arrival',arc:'Winter'},{id:'V1',title:'First volume',arc:'Contents'}],
})

test('character observations stay with their profile, preserve references and obey reviews',async () => {
  const cards = [
    card('a','people','Ada','Arrived',[],6),
    card('b','dossier','Ada','Uncorrected', ['Pilot',' Pilot ','']),
    card('c','people','Ada','Left',[],9),
    card('d','relation','Ada and Jo','Colleagues',['Ada','Jo']),
    card('e','identity','The Pilot','An alias',['Ada','Pilot']),
    card('f','advance','Ada 1 / 2','Stale timeline with Left',['Ada']),
  ]
  const reviews = {b:{state:'approved',note:'Private note',body:'Corrected'},c:{state:'rejected',note:''}}
  const data = bundle(cards,reviews)
  const snapshot = structuredClone(data)
  const writes = await projectLore(data,categories,t)
  assert.deepEqual(data,snapshot)
  assert.equal(writes.length,1)
  const {item,sourceId,sourceName,sourceHash} = writes[0]
  assert.deepEqual([sourceId,sourceName,sourceHash],['b','Station',data.sourceHash])
  assert.equal(item.type,'character')
  assert.equal(item.name,'Ada')
  assert.match(item.id,/^[a-z0-9_-]+$/)
  assert.equal(item.enabled,false)
  assert.match(item.content,/Corrected[\s\S]*Colleagues[\s\S]*An alias[\s\S]*Arrived/)
  assert.match(item.content,/a · C1 L6/)
  assert.ok(item.keywords.includes('Pilot'))
  assert.ok(item.keywords.includes('Jo'))
  assert.deepEqual(item.keywords,[...new Set(item.keywords.map(value => value.trim()).filter(Boolean))])
  assert.doesNotMatch(JSON.stringify(writes),/Uncorrected|Left|Stale|Private/)
})

test('published project Lore uses the full catalog and retains distinct namespaces for homonyms',async () => {
  const cards = [
    card('n','character','Ark'),
    card('m','location','ark'),
    card('o','item','[[Ark]]'),
    card('q','faction','Pilot Guild'),
    card('r','worldbook','Membership rules'),
    card('p','powers','Speed'),
  ]
  const data = bundle(cards,Object.fromEntries(cards.map(c => [c.id,{state:'approved',note:''}])))
  const writes = await projectLore(data,categories,t)
  assert.equal(writes.length,cards.length)
  assert.deepEqual(new Set(writes.map(w => w.item.type)),new Set(categories.map(c => c.id)))
  assert.equal(new Set(writes.map(w => w.item.id)).size,cards.length)
  assert.equal(new Set(writes.map(w => w.item.name.toLowerCase())).size,cards.length)
  assert.ok(writes.every(w => w.item.enabled && !w.item.name.match(/\[\[|\]\]/) && !('baseRevision' in w)))
  assert.equal(writes.find(w => w.item.type === 'character').item.name,'Ark')
  const changed = bundle(cards.toReversed().map(c => ({...c,body:'new'})))
  const ids = list => Object.fromEntries(list.map(({item,sourceId}) => [sourceId,item.id]))
  assert.deepEqual(ids(writes),ids(await projectLore(changed,categories,k => 'localized-'+k)))
  const other = await projectLore({...data,sourceHash:'d'.repeat(64)},categories,t)
  assert.ok(other.every(w => !writes.some(original => original.item.id === w.item.id)))
})

test('unsupported categories fall back only to an ordinary category and unavailable roles fail closed',async () => {
  const custom = [{id:'agent',name:'Character'},{id:'character',name:'Person'}]
  const input = bundle([card('a','item','Briefcase'),card('b','dossier','Jo')])
  const writes = await projectLore(input,custom,t)
  assert.deepEqual(Object.fromEntries(writes.map(w => [w.item.name,w.item.type])),{Briefcase:'agent',Jo:'character'})
  for (const partial of [[custom[0]],[custom[1]],[]]) {
    await assert.rejects(projectLore(input,partial,t),{code:'INVALID_ARGUMENT'})
  }
})

test('volume groups retain rare keywords, recurrent subjects and an explicit revision of a track',async () => {
  const rows = Array.from({length:120},(_,i) => card('n'+i,'people','Person '+i,'Visited '+i,['First volume']))
  rows.push(...Array.from({length:16},(_,i) => card('r'+i,'people','Passenger','Day '+i)))
  rows.push(card('f','advance','Passenger','Original timeline',['Passenger']))
  const writes = await projectLore(bundle(rows,{f:{state:'pending',body:'Reviewed timeline',note:''}}),categories,t)
  assert.equal(writes.length,2)
  const group = writes.find(w => w.item.name.includes('First volume')).item
  assert.equal(group.keywords.length,120)
  assert.ok(group.keywords.includes('Person 107'))
  assert.match(group.content,/Visited 107/)
  const person = writes.find(w => w.item.name === 'Passenger').item
  assert.match(person.content,/Reviewed timeline/)
  assert.doesNotMatch(person.content,/Original timeline/)
  assert.match(person.content,/Day 15/)
})

test('private plans, unrecognized records and rejected material stay outside the library',async () => {
  const rows = ['plan','task','editorial','thread','handoff','draft','chapter','other'].map(k => card(k,k,k))
  rows.push(card('omit','dossier','Omit'))
  assert.deepEqual(await projectLore(bundle(rows,{omit:{state:'rejected',note:''}}),categories,t),[])
})

test('a native request is measured after JSON escaping',async () => {
  const rows = [card('a','character','Tester','"'.repeat(600000))]
  await assert.rejects(projectLore(bundle(rows),categories,t),{code:'LIMIT_EXCEEDED'})
})

test('similarly named profile sections preserve separate evidence without inventing aliases',async () => {
  const cards = [
    card('c1','dossier','Lia','At the station'),
    card('c2','dossier','Lia（C0044 notes）','At the bridge'),
    card('c3','character','Liana','At the pier'),
    card('c4','preface','Lia｜Background','Before the trip'),
    card('c5','character','lia','A different witness'),
  ]
  const writes = await projectLore(bundle(cards),categories,t)
  assert.equal(writes.length,2)
  const lia = writes.find(w => w.item.name.toLowerCase() === 'lia')
  for (const id of ['c1','c2','c4','c5']) assert.ok(lia.item.content.includes(id + ' · C1'))
  assert.doesNotMatch(lia.item.content,/At the pier/)
})

test('chapter records bring explicit locations and organizations into the native catalog',async () => {
  const data = bundle([
    card('a','world','South Gate City'),
    card('b','worldbook','Amber Guild'),
    card('c','system','Suspended clock'),
    card('d','progression','Trainee'),
    card('e','appendix','Customs'),
  ])
  const writes = await projectLore(data,categories,t)
  assert.deepEqual(Object.fromEntries(writes.map(w => [w.sourceId,w.item.type])),
    {a:'location',b:'faction',c:'world',d:'world',e:'world'})
})
