// Project-specific, revision-guarded working documents. A draft is never an edition.
export function privateDoc(client, name) {
  const path = name + '.json'
  let revision
  return {
    async read() {
      let response
      try { response = await client.request('/assets/document?path=' + path) }
      catch (err) {
        if (err.code !== 'NOT_FOUND') throw err
        revision = null
        return null
      }
      const data = JSON.parse(response.content)
      if (!response.revision || data?.version !== 1 || !data.value) fail('ARCHIVE_CORRUPT')
      revision = response.revision
      return data.value
    },
    async save(value) {
      if (revision === undefined) fail('DOCUMENT_CONFLICT')
      const content = JSON.stringify({ version: 1, value })
      if (new TextEncoder().encode(content).length > 512 * 1024) fail('LIMIT_EXCEEDED')
      const body = JSON.stringify({ path, content, expectedRevision: revision })
      const result = await client.request('/assets/document', { method: 'PUT', body })
      if (!result.revision) fail('DOCUMENT_CONFLICT')
      revision = result.revision
    },
    get exists() { return Boolean(revision) },
  }
}

export function fail(code) {
  throw Object.assign(new Error(code), { code })
}

export function mergeCandidate(body, tail, value, mode) {
  if (!value.trim()) fail('EMPTY')
  if (mode === 'rewrite') {
    if (!tail || !body.endsWith(tail)) fail('REWRITE_END')
    return body.slice(0, -tail.length) + value.trim()
  }
  if (mode !== 'continue') fail('REVIEW_ONLY')
  if (body.trimEnd().endsWith(value.trim())) fail('DUPLICATE')
  if (!body.trim()) return value.trim()
  const join = /[。！？…!?.”’」』：:]\s*$/u.test(body) ? '\n\n' : ''
  return body + (body.endsWith('\n\n') ? '' : body.endsWith('\n') && join ? '\n' : join) + value.trim()
}

export function parseStarts(value) {
  const fields = value.trim().split(/[，、,\s]+/u).filter(Boolean)
  if (fields.some(item => !/^[1-9]\d*$/u.test(item))) fail('VOLUME_RANGE')
  return fields.map(item => Number(item) - 1)
}

// Comparing the exact previous contents prevents replacing concurrent edits.
// A changed prefix is never sent to the append-only project API.
export function additionFor(original, current) {
  if (!current.startsWith(original)) fail('appendOnly')
  const added = current.slice(original.length)
  if (!added.trim()) fail('EMPTY')
  return added
}
