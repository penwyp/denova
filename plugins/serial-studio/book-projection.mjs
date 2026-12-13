// The book packager and the plugin must agree on order, IDs and review policy.
// Only data produced by this process goes into the archive. The host owns code.
import { readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateBundle } from './src/bundle.mjs'
import { digest } from './src/archive.mjs'
import { chapterFiles } from './src/native-project.mjs'
import { projectChapters } from './src/native-chapters.mjs'
import { projectLore } from './src/native-lore.mjs'
import { readNativeCopy } from './src/native-copy.mjs'
import { splitBook } from './src/manuscript.mjs'
import { seedStudio } from './src/snapshot.mjs'

const [source,dest] = process.argv.slice(2)
const utf8 = new TextDecoder('utf-8',{fatal:true})
const read = path => utf8.decode(readFileSync(path))
const opts = JSON.parse(read(join(dest,'options.json')))
const labels = JSON.parse(read(new URL('./locales/'+opts.locale+'.json',import.meta.url)))
const t = name => labels[name] || name
const categories = ['character','world','faction','location','item'].map(id=>({id}))

// splitBook attaches a standalone label to its first chapter with " · ".
// An inline heading or a volume preface still carries its own boundary.
const ordinal = '[0-9０-９零〇一二三四五六七八九十百千万萬亿億两兩壹贰叁肆伍陆柒捌玖拾佰仟]+'
const volume = new RegExp(`^(?:第\\s*${ordinal}\\s*[卷部]|卷\\s*${ordinal}|${ordinal}\\s*卷|[上中下前后後终終][卷部])`)
const chapter = new RegExp(`第\\s*${ordinal}\\s*[章回节節集]`)

function volumeTitle(title) {
  if (!volume.test(title)) return ''
  const index = title.search(chapter)
  if (index >= 0) return title.slice(0,index).replace(/[\s·:：|｜—-]+$/u,'')
  return title.split(' · ')[0].trim()
}

async function manuscript() {
  if (/\.json$/i.test(source)) return JSON.parse(read(source))
  const raw = read(source)
  let start = 1, arc = ''
  const sections = splitBook(raw).map(({title,body},index) => {
    const text = (title ? title+'\n' : '') + body + '\n'
    const label = title || opts.title
    arc = volumeTitle(title) || arc
    const section = {id:'C'+String(index+1).padStart(4,'0'),title:label,start,arc,text}
    start += text.split('\n').length-1
    return section
  })
  return {
    format:'serial-studio/workspace',version:1,title:opts.title,author:opts.author,
    sourceHash:await digest(sections.map(s=>s.text).join('')),plan:opts.plan,sections,
    cards:opts.cards,reviews:{},studio:await seedStudio(opts.plan),
  }
}

const bundle = validateBundle(await manuscript())
if (bundle.sourceHash !== await digest(bundle.sections.map(s=>s.text).join(''))) throw Error('Source digest mismatch')
const structure = bundle.nativeCopy?.layout || opts.structure
let chapters,items
if (bundle.nativeCopy) {
  const copy = await readNativeCopy(bundle,categories,structure)
  chapters = copy.files.map(({path})=>({path,title:'',sourceId:''}))
  items = copy.writes
} else {
  const order = projectChapters(bundle)
  chapters = chapterFiles(bundle,structure,t).map(({path},i)=>({
    path,sourceId:order[i].sourceId,title:order[i].title,
  }))
  items = await projectLore(bundle,categories,t)
}
if (!chapters.length) throw Error('Empty manuscript')
const byName = new Map(items.map(({item})=>[item.name,item]))
const featured = opts.highlight.map(name=>{
  if (!byName.has(name)) throw Error('Unknown highlight name')
  return byName.get(name)
})
if (!featured.length) {
  for (const characters of [true,false]) {
    featured.push(...[...byName.values()].filter(i => (i.type === 'character') === characters)
      .sort((a,b)=>b.content.length-a.content.length).slice(0,3))
  }
}
const highlights = featured.map(({id,name,type,briefDescription,content})=>({
  id,name,kind:type,summary:Array.from((briefDescription || content).replace(/\s+/gu,' ')).slice(0,160).join(''),
}))
writeFileSync(join(dest,'workspace.json'),JSON.stringify(bundle))
writeFileSync(join(dest,'projection.json'),JSON.stringify({chapters,items,highlights}))
writeFileSync(join(dest,'structure'),structure)
