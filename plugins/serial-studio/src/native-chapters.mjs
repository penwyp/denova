import { fail } from './workspace.mjs'

const isVolume = id => /^V\d+$/.test(id)
const isPrimary = id => /^C\d+$/.test(id)
const isEdition = id => /^E\d+$/.test(id)

function chapter(section, volume, title) {
  const lines = section.text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)
  // A separate title may be a different edition's spelling. Only strip the
  // heading if it matches the source's own title, never an arbitrary first line.
  const heading = lines[0].trim()
  const original = section.title.trim()
  if (original && (heading === original || heading.replace(/^#{1,6}\s+/, '') === original)) lines.shift()
  while (lines.length && !lines.at(-1).trim()) lines.pop()
  return {
    volume: volume.trim(), title: title.trim() || section.id,
    body: lines.join('\n'), sourceId: section.id,
  }
}

/**
 * Project a validated workspace onto a single native reading order. In a
 * multi-edition bundle the V section lines define the table of contents.
 * Each contents card binds one such line to its first manuscript reference.
 * Later references are comparisons, never additional chapters. The private
 * library retains every variant and all non-narrative material.
 */
export function projectChapters({ sections, cards }) {
  const volumes = sections.filter(section => isVolume(section.id))
  if (!volumes.length) {
    // For plain workspaces keep section order. Prefer the primary manuscript
    // when a second edition contains only excerpts, and skip reserved extras.
    const primary = sections.some(section => isPrimary(section.id))
    return sections.filter(({ id }) => !/^[FS]\d+$/.test(id) && !(primary && isEdition(id)))
      .map(section => chapter(section, section.arc, section.title))
  }

  const sources = new Map(sections.map(section => [section.id, section]))
  const links = new Map()
  const used = new Set()
  for (const card of cards) {
    if (card.kind !== 'contents') continue
    const anchors = card.refs.filter(ref => isVolume(ref.s))
    const ref = card.refs.find(ref => isPrimary(ref.s) || isEdition(ref.s))
    if (anchors.length !== 1 || !ref || !sources.has(ref.s) ||
        links.has(anchors[0].l) || used.has(ref.s)) fail('INVALID_ARGUMENT')
    links.set(anchors[0].l, sources.get(ref.s))
    used.add(ref.s)
  }

  const result = []
  for (const volume of volumes) {
    for (const [i, title] of volume.text.split(/\r\n?|\n/).entries()) {
      if (!title.trim()) continue
      const source = links.get(volume.start + i)
      if (!source) fail('INVALID_ARGUMENT')
      result.push(chapter(source, volume.title, title))
    }
  }
  if (!result.length || result.length !== links.size) fail('INVALID_ARGUMENT')
  return result
}
