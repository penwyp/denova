const number = '[0-9零〇一二三四五六七八九十百千万萬亿億两兩壹贰貳叁參肆伍陆陸柒捌玖拾佰仟]+'
const volume = new RegExp(`^(?:第\\s*(${number})\\s*([卷部])|卷\\s*(${number})|(${number})\\s*卷|([上中下前后後终終])([卷部]))`)
const chapter = new RegExp(`第\\s*(${number})\\s*([章回节節集])`)
const englishChapter = /^chapter\s+([0-9]+|[ivxlcdm]+)\b/i

// A reset to chapter zero or one can mark a volume even if its label was
// omitted. Lower numbers alone are not sufficient evidence of a reset.
function position(ordinal) {
  if (/^[0零〇]+$/.test(ordinal)) return 0
  if (/^[0零〇]*[1一壹i]$/i.test(ordinal)) return 1
  return 2
}

/** Suggest zero-based boundaries from titles only. Never inspect prose for markers. */
export function detectStarts(chapters) {
  const starts = []
  let previousVolume
  let previousChapter
  for (let index = 0; index < chapters.length; index++) {
    const title = (chapters[index]?.title || '').normalize('NFKC').trim()
    const header = volume.exec(title)
    let start = index === 0
    if (header) {
      // Some exports repeat the same volume prefix on every chapter.
      const key = (header[1] || header[3] || header[4] || header[5]) + (header[2] || header[6] || '卷')
      if (key !== previousVolume) start = true
      previousVolume = key
    }
    if (start) previousChapter = undefined

    const match = chapter.exec(title) || englishChapter.exec(title)
    if (match && (match.index === 0 || header)) {
      const unit = match[2] || 'chapter'
      const order = position(match[1])
      if (!header && previousChapter?.unit === unit && order < previousChapter.order) start = true
      previousChapter = { unit, order }
    }
    if (start) starts.push(index)
  }
  return starts
}

/** A nonempty list replaces inferred boundaries. The first item always starts a volume. */
export function samplePlan(chapters, starts = []) {
  const size = chapters.length
  if (!Array.isArray(starts) || starts.some(i => !Number.isInteger(i) || i < 0 || i >= size)) {
    throw Object.assign(new RangeError('Volume start is outside the book'), { code: 'VOLUME_RANGE' })
  }
  const boundaries = new Set(starts.length ? starts : detectStarts(chapters))
  boundaries.add(0)
  const middle = Math.max(0, Math.floor((size - 20) / 2))
  const plan = []
  for (let index = 0; index < size; index++) {
    const reasons = []
    if (index < 10) reasons.push('first')
    if (index >= middle && index < middle + 20) reasons.push('middle')
    if (index >= size - 10) reasons.push('last')
    if (boundaries.has(index)) reasons.push('open')
    if (index === size - 1 || boundaries.has(index + 1)) reasons.push('close')
    if (reasons.length) plan.push({ index, reasons })
  }
  return plan
}

// Exclude author notes or front matter before centering the sample. Preserve
// the original section numbers in both the planner and the evidence output.
export function planSections(chapters, starts, omit) {
  const skip = new Set(omit)
  if ([...starts, ...skip].some(i => !Number.isInteger(i) || i < 0 || i >= chapters.length)
    || skip.size === chapters.length) {
    throw Object.assign(new RangeError('Invalid selection'), { code: 'VOLUME_RANGE' })
  }
  const indices = []
  const active = []
  const boundaries = new Set(starts.length ? starts : detectStarts(chapters))
  let opening = false
  chapters.forEach((_, i) => {
    if (boundaries.has(i)) opening = true
    if (skip.has(i)) return
    if (opening) active.push(indices.length)
    opening = false
    indices.push(i)
  })
  return samplePlan(indices.map(i => chapters[i]), active).map(({index, reasons}) =>
    ({ index:indices[index], reasons }))
}
