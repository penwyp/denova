import { digest } from './archive.mjs'
import { fail } from './workspace.mjs'

/** Bind portable decisions to the exact card edition, not just to the same book.
 * A feedback-only file omits the manuscript, draft and unreviewed material. */
export async function feedbackFor(data) {
  return {
    format:'serial-studio/reviews', version:1, sourceHash:data.sourceHash,
    catalogHash:await digest(JSON.stringify(data.cards)),
    entries:data.cards.filter(card => Object.hasOwn(data.reviews,card.id)).map(card =>
      ({id:card.id,title:card.title,kind:card.kind,refs:card.refs,review:data.reviews[card.id]})),
  }
}

/** Preserve all local decisions. Conflicting entries are counted and skipped. */
export async function combineReviews(data, packet) {
  if (!data || packet?.format !== 'serial-studio/reviews' || packet.version !== 1 ||
      !Array.isArray(packet.entries)) fail('INVALID_ARGUMENT')
  if (data.sourceHash !== packet.sourceHash ||
      await digest(JSON.stringify(data.cards)) !== packet.catalogHash) fail('feedbackMismatch')
  const accepted = new Set(data.cards.map(card => card.id))
  const reviews = {...data.reviews}
  let added = 0, conflicts = 0
  for (const entry of packet.entries) {
    const {id,review} = entry ?? {}
    if (!accepted.delete(id) || !['approved','rejected','pending'].includes(review?.state) ||
        typeof review.note !== 'string' ||
        (review.body !== undefined && (typeof review.body !== 'string' || !review.body.trim()))) fail('INVALID_ARGUMENT')
    const local = reviews[id]
    if (local) {
      if (['state','body','note'].some(key => local[key] !== review[key])) conflicts++
    } else {
      reviews[id] = {state:review.state,note:review.note}
      if (review.body !== undefined) reviews[id].body = review.body
      added++
    }
  }
  return {reviews,added,conflicts}
}
