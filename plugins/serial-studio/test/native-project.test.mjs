import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  chapterFiles, discoverNative, installNative, listLore, manuscript, nativePlan, prepareNative,
} from '../src/native-project.mjs'
import { checkPath } from '../src/manuscript.mjs'

const t = key => ({defaultVolume:'First volume',defaultSection:'Section one'})[key] ?? key
const error = code => Object.assign(new Error(code), {code})
const limit = 1024 * 1024
const treeRoute = '/project-content/manuscript'
const fileRoute = '/project-content/file'
const loreRoute = '/library/items'
const batchRoute = loreRoute + '/batch'
const stock = {[fileRoute]: {put:{}, get:{}}, [loreRoute]: {get:{}, post:{}}}
const fork = {...stock, [treeRoute]:{get:{}}, [batchRoute]:{post:{}}}

function sample() {
  return {
    title:'Journey', sourceHash:'b'.repeat(64), reviews:{},
    sections:[
      {id:'C1',arc:'North',title:'Arrival',text:'Arrival\nA train arrived.'},
      {id:'C2',arc:'North',title:'Return',text:'Return\nA train left.'},
    ],
    cards:[
      {id:'one',kind:'character',title:'Jo',body:'Travels alone.',tags:[],refs:[]},
      {id:'two',kind:'setting',title:'Station',body:'Closed.',tags:[],refs:[]},
    ],
  }
}

// Expose only the routes in the host's discovery response. Emulate create-only
// behavior to catch accidental updates even if a read/write race occurs.
function host(paths) {
  const files = new Map(), items = new Map(), writes = [], reads = []
  return {
    files, items, writes, reads,
    async request(path, options = {}) {
      const {pathname,searchParams} = new URL(path,'http://localhost')
      if (pathname === '/openapi.json') return {paths}
      if (pathname === '/library/categories') return [{id:'character'},{id:'world'}]
      assert.ok(paths[pathname]?.[(options.method ?? 'GET').toLowerCase()],pathname)
      if (!options.method) {
        assert.equal(options.cache,'no-store')
        reads.push(pathname)
        if (pathname === treeRoute) return {structure:'volumes',paths:[...files.keys()]}
        if (pathname === loreRoute) {
          const offset = Number(searchParams.get('offset'))
          assert.equal(searchParams.get('limit'),'100')
          return {total:items.size,items:[...items.values()].slice(offset,offset+100),nextOffset:offset+100}
        }
        const name = searchParams.get('path')
        if (!files.has(name)) throw error('NOT_FOUND')
        return {content:files.get(name),revision:'rev'}
      }
      assert.ok(Buffer.byteLength(options.body) <= limit)
      const data = JSON.parse(options.body)
      writes.push(pathname)
      if (pathname === fileRoute) {
        assert.equal(data.expectedRevision,null)
        if (files.has(data.path)) throw error('DOCUMENT_CONFLICT')
        files.set(data.path,data.content)
        return {revision:'rev'}
      }
      const created = [], existing = []
      for (const write of data.items ?? [data]) {
        assert.ok(!('baseRevision' in write))
        const {item} = write
        if (items.has(item.id)) existing.push(item.id)
        else {
          created.push(item.id)
          items.set(item.id,item)
        }
      }
      return data.items ? {created,existing} : data.item
    },
  }
}

async function prepare(client) {
  return prepareNative(client,sample(),await discoverNative(client),'volumes',t)
}

test('all three native layouts keep order and prose while neutralizing path and Markdown syntax', () => {
  const data = sample()
  const title = '../Cafe\u0301:*?"<>|\\'
  const prose = ['# Intro','  > quote','- item','+ other','***','~~~','```','1. first','2) next','1.5','　Prose']
  data.sections[0] = {id:'C1',arc:'../CON',title,text:prose.join('\r\n')}
  data.sections[1].arc = '../CON'
  data.sections.push({id:'C3',arc:'',title:'.'.repeat(12),text:'End.'})
  const content = [title,'\\# Intro','\\> quote','\\- item','\\+ other','\\***','\\~~~','\\```','1\\. first',
    '2\\) next','1.5','　Prose'].join('\n\n') + '\n'
  for (const layout of ['chapters','volumes','sections']) {
    const files = chapterFiles(data,layout,t)
    const first = layout === 'chapters' ? 'chapters/' : 'chapters/v00001-CON/'
    const next = layout === 'chapters' ? first : 'chapters/v00002-First-volume/'
    const suffix = layout === 'sections' ? '/s00001-Section-one.md' : '.md'
    assert.deepEqual(files.map(f => f.path), [
      first + 'ch00001-Café' + suffix,first + 'ch00002-Return' + suffix,next + 'ch00003-chapter' + suffix,
    ])
    assert.equal(files[0].content,content)
    assert.equal(files[1].content,'Return\n\nA train left.\n')
    files.forEach(file => checkPath(file.path))
  }
  data.sections.forEach(s => { s.title = s.arc = '🌍'.repeat(130) })
  const long = chapterFiles(data,'sections',t)
  long.forEach(file => checkPath(file.path))
  assert.notEqual(long[0].path,long[1].path)
  assert.throws(() => chapterFiles(data,'invalid',t),{code:'INVALID_ARGUMENT'})
})

test('SDK discovery checks methods and treats tree and batch support separately', async () => {
  assert.deepEqual(await discoverNative(host(stock)),{tree:false,batch:false})
  assert.deepEqual(await discoverNative(host(fork)),{tree:true,batch:true})
  assert.deepEqual(await discoverNative(host({...fork,[batchRoute]:{get:{}}})),{tree:true,batch:false})
  for (const paths of [{}, {...stock,[fileRoute]:{get:{}}}, {...stock,[loreRoute]:{get:{}}}]) {
    await assert.rejects(discoverNative(host(paths)),{code:'nativeUnavailable'})
  }
  await assert.rejects(manuscript({request:async () => ({structure:'other',paths:[]})}),{code:'nativeUnavailable'})
  await assert.rejects(manuscript({request:async () => ({structure:'chapters',paths:['chapters/../plan.md']})}),
    {code:'CHAPTER_PATH'})
})

test('released host preserves local prose, scopes existence reads and issues individual Lore creates', async () => {
  const client = host(stock)
  const path = chapterFiles(sample(),'volumes',t)[0].path
  client.files.set(path,'Edited locally.')
  const plan = await prepare(client)
  assert.deepEqual(client.writes,[])
  assert.equal(plan.characters,1)
  assert.equal(plan.settings,1)
  assert.deepEqual(await installNative(client,plan),{created:1,added:2,keptFiles:1,keptItems:0})
  assert.deepEqual(client.writes,[fileRoute,loreRoute,loreRoute])
  assert.equal(client.reads.filter(p => p === fileRoute).length,2)
  assert.equal(client.files.get(path),'Edited locally.')
  assert.deepEqual(await installNative(client,await prepare(client)),{created:0,added:0,keptFiles:2,keptItems:2})
  assert.equal(client.writes.length,3)
})

test('a denied stock read or a competing writer never permits an unconditional chapter write', async () => {
  const path = 'chapters/first.md'
  const plan = nativePlan({files:[{path,content:'Incoming'}],layout:'chapters',writes:[],catalog:[]})
  for (const code of ['DENIED','NOT_FOUND']) {
    const client = host(stock)
    const request = client.request
    client.request = (url,options) => {
      if (url.startsWith(fileRoute + '?')) {
        client.files.set(path,'Author edit')
        throw error(code)
      }
      return request(url,options)
    }
    await assert.rejects(installNative(client,plan),{code:code === 'DENIED' ? code : 'DOCUMENT_CONFLICT'})
    assert.equal(client.files.get(path),'Author edit')
    if (code === 'DENIED') assert.deepEqual(client.writes,[])
  }
})

test('preflight catches name collisions on both hosts and unexpected chapters or structure on the fork', async () => {
  for (const paths of [stock,fork]) {
    const client = host(paths)
    client.items.set('other',{id:'other',name:'  JO  '})
    await assert.rejects(prepare(client),{code:'nativeNameConflict'})
    assert.deepEqual(client.writes,[])
  }
  const client = host(fork)
  const features = await discoverNative(client)
  await assert.rejects(prepareNative(client,sample(),features,'chapters',t),{code:'nativeTreeConflict'})
  client.files.set('chapters/local.md','Author prose')
  await assert.rejects(prepare(client),{code:'nativeTreeConflict'})
  assert.deepEqual(client.writes,[])
})

test('the fork rechecks paths after confirmation, including a rename with unchanged file count', async () => {
  const client = host(fork)
  const path = chapterFiles(sample(),'volumes',t)[0].path
  client.files.set(path,'Prose')
  const plan = await prepare(client)
  assert.deepEqual(plan.chapters.map(c => c.path),[chapterFiles(sample(),'volumes',t)[1].path])
  client.files.delete(path)
  client.files.set('chapters/renamed.md','Prose')
  await assert.rejects(installNative(client,plan),{code:'nativeTreeConflict'})
  assert.deepEqual(client.writes,[])
})

test('retry after a lost batch response reuses restored files and Lore without replacing intervening edits', async () => {
  const client = host(fork)
  const request = client.request
  client.request = async (url,options) => {
    const reply = await request(url,options)
    if (url === batchRoute) throw error('OFFLINE')
    return reply
  }
  await assert.rejects(installNative(client,await prepare(client)),{code:'OFFLINE'})
  assert.deepEqual(client.writes,[fileRoute,fileRoute,batchRoute])
  const [first,second] = [...client.files.keys()]
  const [person,other] = [...client.items.keys()]
  client.files.set(first,'Revision')
  client.items.get(person).content = 'Revised locally'
  client.files.delete(second)
  client.items.delete(other)
  client.request = request
  const progress = []
  const plan = await prepare(client)
  assert.deepEqual(await installNative(client,plan,(done,total) => progress.push([done,total])),
    {created:1,added:1,keptFiles:1,keptItems:1})
  assert.deepEqual(progress.at(-1),[2,2])
  assert.deepEqual(client.writes.slice(3),[fileRoute,batchRoute])
  assert.equal(client.files.get(first),'Revision')
  assert.equal(client.items.get(person).content,'Revised locally')
  assert.equal(client.files.size,2)
  assert.equal(client.items.size,2)
})

const write = (id,content = 'Text') => ({item:{id,name:id,type:'world',content}})
const planFor = (writes,files = []) => nativePlan({files,writes,layout:'chapters',catalog:[],batch:true})

test('batch creation respects 100 rows and UTF-8 JSON size, with single-create fallback near the limit', async () => {
  const many = Array.from({length:201},(_,i) => write('item'+i))
  const plan = planFor(many)
  assert.deepEqual(plan.requests.map(r => r.count),[100,100,1])
  const client = host(fork)
  client.items.set('item0',many[0].item)
  assert.deepEqual(await installNative(client,plan),{created:0,added:200,keptFiles:0,keptItems:1})
  assert.deepEqual(await listLore(client),many.map(w => w.item))
  assert.equal(client.reads.filter(p => p === loreRoute).length,3)

  const edge = write('edge')
  edge.item.content = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(write('edge',''))))
  const writes = [write('a','猫'.repeat(190000)),write('b','"'.repeat(260000)),edge,write('c')]
  const requests = planFor(writes).requests
  assert.deepEqual(requests.map(r => r.batch),[true,true,false,true])
  assert.ok(requests.every(r => Buffer.byteLength(r.body) <= limit))
  assert.deepEqual(requests.flatMap(r => r.batch ? JSON.parse(r.body).items : [JSON.parse(r.body)]),writes)
  edge.item.content += 'x'
  assert.throws(() => planFor([edge]),{code:'LIMIT_EXCEEDED'})
})

test('a failed file create settles concurrent writes, skips Lore and leaves a retryable gap', async () => {
  const client = host(fork)
  const request = client.request
  const [one,two] = chapterFiles(sample(),'volumes',t)
  client.request = async (url,options) => {
    if (url === fileRoute && JSON.parse(options.body).path === one.path) throw error('OFFLINE')
    return request(url,options)
  }
  await assert.rejects(installNative(client,await prepare(client)),{code:'OFFLINE'})
  assert.deepEqual([...client.files.keys()],[two.path])
  assert.equal(client.items.size,0)
  client.request = request
  client.files.set(two.path,'A local edit')
  assert.deepEqual(await installNative(client,await prepare(client)),{created:1,added:2,keptFiles:1,keptItems:0})
  assert.equal(client.files.get(two.path),'A local edit')
  assert.equal(client.files.get(one.path),one.content)
})

test('a partial batch receipt does not count as a successful import', async () => {
  const plan = planFor([write('one'),write('two')])
  const client = {request: async () => ({created:['one'],existing:[]})}
  await assert.rejects(installNative(client,plan),{code:'DOCUMENT_CONFLICT'})
})

test('file preflight rejects duplicate and unsafe paths, oversized prose and oversized JSON envelopes', () => {
  const file = {path:'chapters/one.md',content:'Text'}
  assert.throws(() => planFor([],[file,file]),{code:'INVALID_ARGUMENT'})
  assert.throws(() => planFor([],[{...file,path:'chapters/CON.md'}]),{code:'CHAPTER_PATH'})
  for (const content of ['猫'.repeat(180000),'"'.repeat(limit/2)]) {
    assert.throws(() => planFor([],[{...file,content}]),{code:'LIMIT_EXCEEDED'})
  }
})

test('pagination aborts on a changed total, stalled or skipped pages, and duplicate IDs', async () => {
  for (const next of [
    {items:[],total:3,nextOffset:1},
    {items:[{id:'a'}],total:2},
    {items:[{id:'b'}],total:3,nextOffset:3},
    {items:[{id:'b'}],total:1},
  ]) {
    const pages = [{items:[{id:'a'}],total:next.total === 3 ? 3 : 2,nextOffset:1},next]
    await assert.rejects(listLore({request:async () => pages.shift()}),{code:'DOCUMENT_CONFLICT'})
  }
})
