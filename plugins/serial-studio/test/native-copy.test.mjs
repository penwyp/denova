import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digest } from '../src/archive.mjs'
import { captureNative, readNativeCopy } from '../src/native-copy.mjs'
import { retainReviews } from '../src/feedback.mjs'

const bundle = {sourceHash:'a'.repeat(64),title:'Journey'}
const item = {id:'hero-1',name:'Traveller',type:'character',enabled:false,tags:['route'],
  keywords:['Jo'],briefDescription:'On foot',content:'Walks home.'}
const file = {path:'chapters/v00001-East/ch00001-Fog.md',content:'An edit.\n'}
const categories = [{id:item.type}]

function host({changed = false,unstable = false} = {}) {
  let reads = 0
  return {async request(path) {
    if (path === '/project-content/manuscript') {
      return {structure:'volumes',paths:unstable && reads ? [] : [file.path]}
    }
    if (path === '/library/categories') return categories
    if (path.startsWith('/library/items?')) {
      reads++
      return {total:1,items:[{id:item.id,updatedAt:changed && reads > 1 ? '2' : '1'}]}
    }
    if (path.startsWith('/project-content/file?')) {
      assert.equal(new URL(path,'http://localhost').searchParams.get('path'),file.path)
      return {...file,revision:'1'}
    }
    assert.equal(path,'/library/items/' + item.id)
    return {...item,updatedAt:'1',image:{path:'private.png'},baseRevision:'private'}
  }}
}

async function seal(files = [file],items = [item]) {
  const {sourceHash} = bundle
  const layout = 'volumes'
  const sum = await digest(JSON.stringify([sourceHash,layout,files,items]))
  return {...bundle,nativeCopy:{version:1,layout,sourceHash,files,items,digest:sum}}
}

test('saved chapter text and native edits round-trip without image references or revisions',async () => {
  const progress = []
  const nativeCopy = await captureNative(host(),bundle,(n,total) => progress.push([n,total]))
  assert.deepEqual(progress,[[1,2],[2,2]])
  assert.deepEqual(nativeCopy.items,[item])
  assert.deepEqual(nativeCopy.files,[file])
  const replay = await readNativeCopy({...bundle,nativeCopy},categories,'volumes')
  assert.deepEqual(replay.writes[0].item,item)
  const snapshot = await seal([file],[{...item,baseRevision:'override',image:{path:'unsafe'},privateField:true}])
  const result = await readNativeCopy(snapshot,categories,'volumes')
  assert.deepEqual(result,{files:[file],writes:[{item,sourceName:bundle.title,sourceId:item.id,sourceHash:bundle.sourceHash}]})
})

test('a partial tree or a moving library cannot be exported',async () => {
  for (const options of [{changed:true},{unstable:true}]) {
    await assert.rejects(captureNative(host(options),bundle),{code:'DOCUMENT_CONFLICT'})
  }
})

test('invalid native snapshots fail before creating files or new records',async () => {
  const read = async (data,layout = 'volumes') => readNativeCopy(await data,categories,layout)
  const damaged = await seal([{...file}])
  damaged.nativeCopy.files[0].content += 'X'
  await assert.rejects(read(damaged),{code:'ARCHIVE_CORRUPT'})
  await assert.rejects(read({...await seal(),sourceHash:'b'.repeat(64)}),{code:'ARCHIVE_CORRUPT'})
  await assert.rejects(read(seal(),'chapters'),{code:'nativeTreeConflict'})
  for (const path of ['outside.md','chapters/../a.md','chapters/.hidden/Fog.md','chapters/dir/foreign.png']) {
    await assert.rejects(read(seal([{...file,path}])),{code:'CHAPTER_PATH'})
  }
  for (const path of ['chapters/flat.md',file.path.toLowerCase()]) {
    await assert.rejects(read(seal([file,{...file,path}])),{code:'INVALID_ARGUMENT'})
  }
  for (const override of [{name:'[[Jo]]'},{id:'../foo'},{enabled:0},{content:''},{tags:[{}]}]) {
    await assert.rejects(read(seal([],[{...item,...override}])),{code:'INVALID_ARGUMENT'})
  }
  await assert.rejects(read(seal([],[{...item,type:'custom'}])),{code:'nativeCategoryMissing'})
  await assert.rejects(read(seal([],[item,{...item,id:'other'}])),{code:'INVALID_ARGUMENT'})
})

test('full reimport keeps local reviews and detects a change in the reviewed card',() => {
  const active = {reviews:{a:{state:'approved',note:'Keep this'}},cards:[{id:'a',body:'Old'}]}
  const incoming = {cards:[...active.cards,{id:'b'}],reviews:{a:{state:'rejected'},b:{state:'pending'}}}
  assert.deepEqual(retainReviews(active,incoming),{...active.reviews,b:incoming.reviews.b})
  assert.deepEqual(retainReviews(null,incoming),incoming.reviews)
  for (const cards of [[],[{id:'a',body:'New'}]]) {
    assert.throws(() => retainReviews(active,{...incoming,cards}),{code:'feedbackMismatch'})
  }
})
