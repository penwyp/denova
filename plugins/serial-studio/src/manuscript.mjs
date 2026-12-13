const bookLimit = 32 * 1024 * 1024
const chapterLimit = 512 * 1024
const encoder = new TextEncoder()
const chapterEndpoint = '/project-content/file'

function failure(code, cause) {
  return Object.assign(new Error(code, { cause }), { code })
}

// A BOM is authoritative. Without one, only infer UTF-16 from aligned
// text bytes. Arbitrary corrupt byte pairs often decode as valid UTF-16.
function encodings(bytes) {
  const [a, b, c] = bytes
  if (a === 0xef && b === 0xbb && c === 0xbf) return ['utf-8']
  if (a === 0xff && b === 0xfe) return ['utf-16le']
  if (a === 0xfe && b === 0xff) return ['utf-16be']
  if (!bytes.includes(0)) return ['utf-8', 'gb18030']
  // Prefer line endings to ASCII statistics. A common Han character such
  // as U+4E00 also has a zero byte and can skew the count the wrong way.
  let balance = 0
  for (let i = 0; i < bytes.length - 1; i += 2) {
    const first = bytes[i]
    const second = bytes[i + 1]
    if (first === 0 && (second === 10 || second === 13)) return ['utf-16be']
    if (second === 0 && (first === 10 || first === 13)) return ['utf-16le']
    if (first === 0 && second >= 32 && second < 127) balance++
    if (second === 0 && first >= 32 && first < 127) balance--
  }
  if (Math.abs(balance) < 2) return []
  return [balance > 0 ? 'utf-16be' : 'utf-16le']
}

// Reading a local book never writes to the project or contacts the model.
export async function readBook(file) {
  if (!/\.(?:txt|md)$/i.test(file?.name) || typeof file?.arrayBuffer !== 'function') {
    throw failure('BOOK_TYPE')
  }
  if (file.size > bookLimit) throw failure('BOOK_LIMIT')
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.byteLength > bookLimit) throw failure('BOOK_LIMIT')
  for (const encoding of encodings(bytes)) {
    let text
    try {
      text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
    } catch {
      continue
    }
    return { chapters: splitBook(text), encoding }
  }
  throw failure('BOOK_ENCODING')
}

const number = '[0-9０-９零〇一二三四五六七八九十百千万萬亿億两兩壹贰叁肆伍陆柒捌玖拾佰仟]+'
const chapter = new RegExp(`第\\s*${number}\\s*[章回节節集]`)
const volume = new RegExp(`^(?:第\\s*${number}\\s*[卷部]|卷\\s*${number}|${number}\\s*卷|[上中下前后後终終][卷部])`)
const interlude = /^(?:序章|序幕|序言|前言|引子|楔子|番外|尾声|尾聲|后记|後記|序(?=$|[\s:：]))/
const english = /^chapter\s+(?:[0-9]+|[ivxlcdm]+)\b/i

function heading(line) {
  if (!line || line.length > 128) return
  const markdown = /^#{1,6}\s+/.test(line)
  const title = markdown ? line.replace(/^#{1,6}\s+/, '').replace(/\s+#+$/, '') : line
  const part = volume.test(title)
  if (!markdown) {
    if (!part && title.search(chapter) !== 0 && !interlude.test(title) && !english.test(title)) return
    // Keep prose such as "第三回，她终于推开了门。" in its paragraph.
    if (/[。；;]/.test(title) || /[章回节節集][，,]/.test(title)) return
  }
  return { title, volume: part && !chapter.test(title) }
}

// Preserve paragraph indentation and Markdown hard breaks. A blank title lets
// the caller localize unlabelled front matter or a single unheaded text.
export function splitBook(text) {
  if (typeof text !== 'string' || !text.trim()) throw failure('BOOK_EMPTY')
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text)) throw failure('BOOK_ENCODING')
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const chapters = []
  let current = { title: '', volume: false }
  let start = 0
  let fence = ''

  function emit(end) {
    while (start < end && source[start] === '\n') start++
    while (start < end && source[end - 1] === '\n') end--
    const body = source.slice(start, end)
    if (current.title || body.trim()) chapters.push({ title: current.title, body })
  }

  for (const match of source.matchAll(/[^\n]+/g)) {
    const line = match[0].trim()
    if (fence) {
      if (line.startsWith(fence) && !line.slice(fence.length).replaceAll(fence[0], '')) fence = ''
      continue
    }
    fence = /^(?:`{3,}|~{3,})/.exec(line)?.[0] || ''
    if (fence) continue
    const next = heading(line)
    if (!next) continue
    // Attach a standalone volume label to its first chapter. A volume with
    // introductory prose remains a separate section, in source order.
    if (current.volume && !next.volume && !source.slice(start, match.index).trim()) {
      next.title = current.title + ' · ' + next.title
    } else {
      emit(match.index)
    }
    current = next
    start = match.index + match[0].length
  }
  emit(source.length)
  return chapters
}

// Project chapters may be nested in volume and section directories. Validate
// the portable path as supplied, without rewriting which file it addresses.
export function checkPath(path) {
  if (typeof path !== 'string' || !path.startsWith('chapters/') || !/\.(?:md|txt)$/i.test(path)
      || path !== path.normalize('NFC') || encoder.encode(path).length > 2048) {
    throw failure('CHAPTER_PATH')
  }
  for (const name of path.split('/')) {
    if (!name || name.startsWith('.') || /[. ]$/.test(name) || /[<>:"\\|?*\p{Cc}\p{Cs}]/u.test(name)
        || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(name)
        || encoder.encode(name).length > 240) throw failure('CHAPTER_PATH')
  }
}

function checkRevision(revision) {
  if (typeof revision !== 'string' || !revision.trim() || revision.trim() === 'missing') throw failure('STALE')
}

export async function readChapter(client, path) {
  checkPath(path)
  const url = `${chapterEndpoint}?path=${encodeURIComponent(path)}`
  const { content, revision } = await client.request(url, { cache: 'no-store' })
  checkRevision(revision)
  if (typeof content !== 'string') throw failure('STALE')
  if (encoder.encode(content).length > chapterLimit) throw failure('LIMIT_EXCEEDED')
  return { content, revision }
}

export async function assertFresh(client, path, revision) {
  checkRevision(revision)
  const current = await readChapter(client, path)
  if (current.revision !== revision) throw failure('STALE')
  return current
}

// Call only after author confirmation. A race after the second read must fail
// at the host's compare-and-swap boundary. Never retry a write automatically.
export async function appendChapter(client, path, revision, addition) {
  if (typeof addition !== 'string' || !addition.trim()) throw failure('EMPTY')
  if (encoder.encode(addition).length > chapterLimit) throw failure('LIMIT_EXCEEDED')
  const current = await assertFresh(client, path, revision)
  const previous = current.content.replace(/\r\n?/g, '\n')
  const draft = addition.replace(/\r\n?/g, '\n')
  if (previous.includes(draft.trim())) throw failure('DUPLICATE')
  // The approved suffix already includes any paragraph breaks chosen in the editor.
  const eol = current.content.match(/\r\n?|\n/)?.[0] || '\n'
  const content = current.content + draft.replaceAll('\n', eol)
  const body = JSON.stringify({ path, content, expectedRevision: revision })
  if (encoder.encode(content).length > chapterLimit || encoder.encode(body).length > 1024 * 1024) {
    throw failure('LIMIT_EXCEEDED')
  }
  try {
    const result = await client.request(chapterEndpoint, { method: 'PUT', body })
    checkRevision(result.revision)
    return { content, revision: result.revision }
  } catch (error) {
    if (error.code === 'DOCUMENT_CONFLICT') throw failure('STALE', error)
    throw error
  }
}
