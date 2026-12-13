import assert from 'node:assert/strict'
import test from 'node:test'
import { generate } from '../src/agent.mjs'

const runs = '/agents/sessions/s1/runs'
const run = '/agents/runs/s1.r1'
const result = (status, text = '') => ({ run: { runId: 's1.r1' }, status, text })
const event = (kind, value) => `id: 1\nevent: ${kind}\ndata: ${JSON.stringify(value)}\n\n`

function host(handlers = {}) {
  const calls = []
  return {
    calls,
    context: { scope: { kind: 'project', projectId: 'project-7' } },
    async request(path, options = {}) {
      const body = options.body && JSON.parse(options.body)
      calls.push({ path, method: options.method ?? 'GET', body, options })
      if (handlers[path]) return handlers[path](options)
      if (path === '/agents/sessions') return { ref: { sessionId: 's1' } }
      if (path === runs) return result('accepted')
      if (path === run + '/cancel') return result('running')
      throw new Error('Unexpected request ' + path)
    },
  }
}

test('each candidate starts a fresh project-bound builtin session and command', async () => {
  const client = host({ [runs]: () => result('completed', '  Final.\n') })
  for (let i = 0; i < 2; i++) {
    assert.equal(await generate(client, 'Prompt'), '  Final.\n')
  }
  const [a, first, b, second] = client.calls
  assert.deepEqual(client.calls.map(c => [c.method, c.path]), [
    ['POST', '/agents/sessions'], ['POST', runs], ['POST', '/agents/sessions'], ['POST', runs],
  ])
  assert.ok(a.body.key && b.body.key && a.body.key !== b.body.key)
  assert.ok(first.body.commandId && second.body.commandId && first.body.commandId !== second.body.commandId)
  assert.deepEqual(a.body, { projectId: 'project-7', definition: 'builtin/assistant', key: a.body.key })
  assert.deepEqual(first.body, { commandId: first.body.commandId, input: { text: 'Prompt' } })
})

test('previews accumulate UTF-8 across SSE chunk boundaries, final receipt wins', async () => {
  const frames = event('snapshot', { snapshot: result('running', '风') }) +
    event('state', { status: 'running' }) + event('delta', { delta: '起' }) +
    event('delta', { delta: '🍂' }) + event('result', result('completed', '风停了。'))
  const bytes = new TextEncoder().encode(frames.replaceAll('\n', '\r\n'))
  const client = host({
    [run + '/events']: () => new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3))
        controller.close()
      },
    })),
  })
  const previews = []
  assert.equal(await generate(client, 'Prompt', { onDelta: text => previews.push(text) }), '风停了。')
  assert.deepEqual(previews, ['风', '风起', '风起🍂'])
  assert.equal(client.calls.at(-1).options.responseType, 'stream')
})

test('lost admission response is looked up by the original command ID without replay', async () => {
  let attempts = 0
  const handlers = {
    [runs]: () => {
      const id = client.calls.at(-1).body.commandId
      handlers[runs + '?commandId=' + id] = () => {
        if (++attempts === 1) throw Object.assign(new Error(), { code: 'NOT_FOUND' })
        return result('running')
      }
      throw new TypeError('Lost connection')
    },
    [run + '/events']: () => new Response(event('snapshot', { snapshot: result('completed', 'Ready') })),
  }
  const client = host(handlers)
  assert.equal(await generate(client, 'Prompt'), 'Ready')
  assert.equal(attempts, 2)
  assert.equal(client.calls.filter(c => c.path === runs).length, 1)
  assert.ok(client.calls.slice(2).every(c => c.method === 'GET'))
})

test('expired cursor, temporary offline state and missed terminal event preserve a single run', async () => {
  let reads = 0
  const client = host({
    [run + '/events']: () => new Response(event('snapshot', { snapshot: result('running', '雪') }) +
      event('error', { code: 'CURSOR_EXPIRED' })),
    [run]: () => {
      if (++reads === 1) throw new TypeError('Offline')
      if (reads === 2) return result('running', '雪停')
      return result('completed', '雪停了。')
    },
  })
  const previews = []
  assert.equal(await generate(client, 'Prompt', { onDelta: text => previews.push(text) }), '雪停了。')
  assert.deepEqual(previews, ['雪', '雪停'])
  assert.deepEqual(client.calls.slice(2).map(c => c.path), [run + '/events', run, run, run])
})

test('an unfinished stream never promotes the partial reply', async () => {
  const client = host({
    [run + '/events']: () => new Response(event('delta', { delta: 'Partial' })),
    [run]: () => result('incomplete', 'Partial'),
  })
  await assert.rejects(generate(client, 'Prompt'), { code: 'INCOMPLETE' })
})

test('failed recovery cancels only the known run and reports a network error', async () => {
  const offline = () => { throw new TypeError('Offline') }
  const client = host({ [run + '/events']: offline, [run]: offline })
  await assert.rejects(generate(client, 'Prompt'), { code: 'NETWORK' })
  assert.deepEqual(client.calls.filter(c => c.method === 'POST').map(c => c.path), [
    '/agents/sessions', runs, run + '/cancel',
  ])
})

test('a different run cannot inject a preview or a successful result', async () => {
  const foreign = { ...result('running', 'Unrelated'), run: { runId: 's2.r1' } }
  const client = host({
    [run + '/events']: () => new Response(event('snapshot', { snapshot: foreign }) +
      event('result', result('completed', 'Ready'))),
  })
  const previews = []
  await assert.rejects(generate(client, 'Prompt', { onDelta: text => previews.push(text) }), { code: 'INCOMPLETE' })
  assert.deepEqual(previews, [])
  assert.equal(client.calls.at(-1).path, run + '/cancel')
})

test('waiting at attachment or during streaming cancels that run without answering', async () => {
  for (const frame of [
    event('snapshot', { snapshot: result('waiting') }),
    event('interaction', { id: 'question' }),
    event('state', { status: 'waiting' }),
  ]) {
    const client = host({ [run + '/events']: () => new Response(frame) })
    await assert.rejects(generate(client, 'Prompt'), { code: 'WAITING' })
    assert.deepEqual(client.calls.slice(3).map(c => [c.method, c.path]), [['POST', run + '/cancel']])
  }
})

test('cancellation during admission or streaming uses the known run and a live signal', async () => {
  for (const duringPost of [true, false]) {
    const controller = new AbortController()
    const client = host({
      [runs]: () => {
        if (duringPost) controller.abort()
        return result('accepted')
      },
      [run + '/events']: () => new Response(event('delta', { delta: 'x' }) +
        event('result', result('completed', 'Too late'))),
    })
    await assert.rejects(generate(client, 'Prompt', {
      signal: controller.signal, onDelta: () => controller.abort(),
    }), { code: 'ABORTED' })
    const cancel = client.calls.at(-1)
    assert.equal(cancel.path, run + '/cancel')
    assert.equal(cancel.options.signal.aborted, false)
    assert.equal(client.calls.length, duringPost ? 3 : 4)
  }
})

test('cancellation while creating a session prevents model admission', async () => {
  const controller = new AbortController()
  const client = host({ '/agents/sessions': () => {
    controller.abort()
    return { ref: { sessionId: 's1' } }
  } })
  await assert.rejects(generate(client, 'Prompt', { signal: controller.signal }), { code: 'ABORTED' })
  assert.equal(client.calls.length, 1)
})

test('unsuccessful, empty, malformed and inconsistent replies never become candidates', async () => {
  for (const [reply, code] of [
    [result('failed', 'Partial'), 'FAILED'],
    [result('aborted', 'Partial'), 'ABORTED'],
    [result('incomplete', 'Partial'), 'INCOMPLETE'],
    [result('completed', '  '), 'INCOMPLETE'],
    [{ ...result('completed', 'Partial'), error: { code: 'FAIL' } }, 'INCOMPLETE'],
    [result('suspended', 'Partial'), 'INCOMPLETE'],
    [{}, 'INCOMPLETE'],
  ]) {
    const client = host({ [runs]: () => reply })
    await assert.rejects(generate(client, 'Prompt'), { code })
  }
})

test('host rejection is localized by code and does not expose diagnostics or retry', async () => {
  for (const code of ['NOT_CONFIGURED', 'PERMISSION_DENIED']) {
    const client = host({ [runs]: () => { throw Object.assign(new Error('private details'), { code }) } })
    await assert.rejects(generate(client, 'Prompt'), error =>
      error.code === code && !error.message.includes('private details'))
    assert.equal(client.calls.length, 2)
  }
})

test('invalid scope, oversized UTF-8, empty and pre-aborted inputs cost no requests', async () => {
  const client = host()
  await assert.rejects(generate(client, '月'.repeat(90_000)), { code: 'LIMIT_EXCEEDED' })
  await assert.rejects(generate(client, '\n'), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(generate(client, 'Prompt', { signal: AbortSignal.abort() }), { code: 'ABORTED' })
  delete client.context.scope.projectId
  await assert.rejects(generate(client, 'Prompt'), { code: 'NOT_CONFIGURED' })
  assert.equal(client.calls.length, 0)
})
