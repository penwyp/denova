const publicCodes = new Set([
  'ABORTED', 'WAITING', 'INCOMPLETE', 'FAILED', 'NETWORK', 'LIMIT_EXCEEDED',
  'NOT_CONFIGURED', 'PERMISSION_DENIED', 'INVALID_ARGUMENT',
])

function failure(code) {
  return Object.assign(new Error(`Agent generation failed (${code})`), { code })
}

function checkAbort(signal) {
  if (signal?.aborted) throw failure('ABORTED')
}

function inProgress(result) {
  return result?.status === 'accepted' || result?.status === 'running'
}

async function readReceipt(client, path, signal) {
  for (let attempt = 1; ; attempt++) {
    checkAbort(signal)
    const timeout = AbortSignal.timeout(5_000)
    try {
      return await client.request(path, {
        cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
    } catch (error) {
      if (typeof error?.code === 'string' && error.code !== 'NOT_FOUND') throw error
      if (attempt === 3) throw failure('NETWORK')
      await new Promise(resolve => setTimeout(resolve, 250 * attempt))
    }
  }
}

// The POST only admits a run. Keep its receipt available if cancellation races
// admission, so the owning consumer can still stop the exact run it started.
async function submit(client, sessionId, text) {
  const path = `/agents/sessions/${encodeURIComponent(sessionId)}/runs`
  const commandId = crypto.randomUUID()
  try {
    return await client.request(path, {
      method: 'POST', body: JSON.stringify({ commandId, input: { text } }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (typeof error?.code === 'string') throw error
    // An interrupted response does not tell us if the model started. Only
    // recover the original receipt. Never post a replacement command.
    return readReceipt(client, `${path}?commandId=${commandId}`)
  }
}

// Denova sends one JSON data line per SSE event. A chunk can end in the
// middle of either a UTF-8 character or a frame delimiter.
async function* events(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let tail = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      const frames = (tail + value).split(/\r?\n\r?\n/)
      tail = frames.pop()
      for (const frame of frames) {
        const kind = /^event: *(.*)$/m.exec(frame)?.[1]
        const data = /^data: *(.*)$/m.exec(frame)?.[1]
        if (kind && data) yield { kind, data: JSON.parse(data) }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function* observe(client, path, signal) {
  let text = ''
  try {
    const response = await client.request(`${path}/events`, { responseType: 'stream', signal })
    for await (const { kind, data } of events(response)) {
      switch (kind) {
        case 'snapshot':
          text = data.snapshot.text
          yield data.snapshot
          break
        case 'delta':
          text += data.delta
          yield { status: 'running', text }
          break
        case 'interaction':
          yield { status: 'waiting' }
          break
        case 'state':
        case 'result':
          yield data
          break
        case 'error':
          throw failure('NETWORK')
      }
    }
  } catch (error) {
    if (error?.code === 'PERMISSION_DENIED') throw error
  }

  // Stream EOF, cursor expiry or a dropped connection can all hide the final
  // event. Poll the same run's cumulative text until a terminal state.
  while (true) {
    yield await readReceipt(client, path, signal)
    await new Promise(resolve => setTimeout(resolve, 350))
  }
}

/** Run one independent candidate. Only a completed host result is adoptable.
 * onDelta receives replacement preview text, never a string to append. */
export async function generate(client, text, { signal, onDelta } = {}) {
  checkAbort(signal)
  const projectId = client.context?.scope?.projectId
  if (!projectId) throw failure('NOT_CONFIGURED')
  if (typeof text !== 'string' || !text.trim()) throw failure('INVALID_ARGUMENT')
  if (new TextEncoder().encode(text).length > 256 * 1024) throw failure('LIMIT_EXCEEDED')

  let active
  try {
    const session = await client.request('/agents/sessions', {
      method: 'POST', signal,
      body: JSON.stringify({ projectId, definition: 'builtin/assistant', key: crypto.randomUUID() }),
    })
    checkAbort(signal)
    if (!session?.ref?.sessionId) throw failure('INCOMPLETE')
    let result = await submit(client, session.ref.sessionId, text)
    const runId = result?.run?.runId
    if (!runId) throw failure('INCOMPLETE')
    active = `/agents/runs/${encodeURIComponent(runId)}`
    checkAbort(signal)
    if (inProgress(result)) {
      let preview = ''
      for await (const update of observe(client, active, signal)) {
        checkAbort(signal)
        if (update?.run && update.run.runId !== runId) throw failure('INCOMPLETE')
        if (!inProgress(update)) {
          result = update
          break
        }
        if (update.text && update.text !== preview) {
          preview = update.text
          onDelta?.(preview)
          checkAbort(signal)
        }
      }
    }
    checkAbort(signal)
    if (result?.status === 'waiting') throw failure('WAITING')
    if (result?.run?.runId !== runId) throw failure('INCOMPLETE')
    active = undefined
    switch (result.status) {
      case 'completed':
        if (result.error || typeof result.text !== 'string' || !result.text.trim()) throw failure('INCOMPLETE')
        return result.text
      case 'failed':
        throw failure('FAILED')
      case 'aborted':
        throw failure('ABORTED')
      default:
        throw failure('INCOMPLETE')
    }
  } catch (error) {
    if (active) {
      // The original signal can already be aborted.
      try {
        await client.request(`${active}/cancel`, { method: 'POST', signal: AbortSignal.timeout(5_000) })
      } catch {
        console.warn('Could not confirm Agent cancellation')
      }
    }
    checkAbort(signal)
    if (publicCodes.has(error?.code)) throw failure(error.code)
    throw failure(typeof error?.code === 'string' ? 'FAILED' : 'NETWORK')
  }
}
