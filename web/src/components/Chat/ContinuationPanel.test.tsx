import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { remoteAccessQuery } from '@/features/remote-access/api'
import { normalizeIDEContext } from '@/hooks/agent-chat-state'
import { ToolNavigationProvider } from './tool-navigation'
import { ContinuationPanel } from './ContinuationPanel'

const summary = {
  chapter: '第六章 回程', path: 'chapters/ch00006-回程.md', next: 7, volumes: 1, chapters: 6,
  stored: 35, enabled: 0, cards: 95, decisions: 3, proposals: 4, status: 'missing',
  documents: ['setting/continuation-decisions.md', 'setting/outline.md'], preserved: ['setting/outline.md'],
}
const prepared = { ...summary, status: 'ready', prompt: '请提出下一章的写作方案。', revision: 'revision-1' }
const generate = () => screen.getByRole('button', { name: '生成续写方案' })

function setup({ local = true, compact = false, flush = true, external = false, disabled = false, contextPending = false } = {}) {
  const client = new QueryClient()
  client.setQueryData(remoteAccessQuery.queryKey, { local, authenticated: true })
  const post = vi.fn(async () => Response.json({ continuation: prepared }))
  const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) =>
    init?.method === 'POST' ? post() : Response.json({ continuation: summary }))
  vi.stubGlobal('fetch', fetch)
  const onChanged = vi.fn()
  const onFlush = vi.fn(async () => flush)
  const onGenerate = vi.fn(async () => true)
  const open = vi.fn()
  const panel = (projectId: string) => (
    <QueryClientProvider client={client}>
      <ToolNavigationProvider value={{ workspace: '/books', open }}>
        <ContinuationPanel {...{ projectId, compact, external, disabled, contextPending, onChanged, onFlush, onGenerate }} />
      </ToolNavigationProvider>
    </QueryClientProvider>
  )
  const view = render(panel('first'))
  return { open, onChanged, onFlush, onGenerate, post, fetch, switchBook: () => view.rerender(panel('second')) }
}

describe('writing handoff', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('shows stored and enabled counts separately and sends only a freshly prepared prompt and revision', async () => {
    const { onGenerate, post, fetch, onChanged, onFlush } = setup()
    expect(await screen.findByText('资料库 35 条，已启用 0 条')).toBeVisible()
    expect(screen.getByText('下一章 · 第 7 章')).toBeVisible()
    expect(screen.getByText('3 项待裁定')).toBeVisible()
    expect(post).not.toHaveBeenCalled()
    fireEvent.click(generate())
    await waitFor(() => expect(onGenerate).toHaveBeenCalledWith(prepared.prompt, prepared.revision))
    expect(onGenerate).toHaveBeenCalledOnce()
    expect(post).toHaveBeenCalledOnce()
    expect(onFlush.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0])
    expect(onChanged).toHaveBeenCalledWith(summary.documents)
    expect(fetch.mock.calls[1][0]).toEqual('/api/projects/first/book/continuation')
  })

  it('expands an existing conversation, opens decisions and syncs without a model', async () => {
    const { onGenerate, open, onChanged } = setup({ compact: true })
    const heading = await screen.findByRole('button', { name: /续写交接/ })
    expect(screen.queryByText('生成续写方案')).toBeNull()
    fireEvent.click(heading)
    fireEvent.click(screen.getByText('记录裁定'))
    expect(open).toHaveBeenCalledWith({ kind: 'workspace_file', path: summary.documents[0] })
    expect(screen.getByText('保留本地修改')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '同步交接资料' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
    expect(onGenerate).not.toHaveBeenCalled()
  })

  it('does not read book data via a remote session', () => {
    const { fetch } = setup({ local: false })
    expect(fetch).not.toHaveBeenCalled()
    expect(screen.queryByText('续写交接')).toBeNull()
  })

  it('never syncs or submits while the editor cannot save', async () => {
    const { post, onGenerate, onFlush } = setup({ flush: false })
    fireEvent.click(await screen.findByText('生成续写方案'))
    await waitFor(() => expect(onFlush).toHaveBeenCalledOnce())
    expect(post).not.toHaveBeenCalled()
    expect(onGenerate).not.toHaveBeenCalled()
  })

  it.each([{ contextPending: true }, { external: true }])('blocks unsupported generation %j', async (options) => {
    setup(options)
    expect(await screen.findByText('生成续写方案')).toBeDisabled()
  })

  it.each([{ status: 'empty' }, { status: 'stale' }, { revision: '' }, { prompt: '' }])(
    'does not send an incomplete preparation %j', async (partial) => {
      const { post, onGenerate, onChanged } = setup()
      post.mockResolvedValueOnce(Response.json({ continuation: { ...prepared, ...partial } }))
      fireEvent.click(await screen.findByText('生成续写方案'))
      await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
      expect(onGenerate).not.toHaveBeenCalled()
    },
  )

  it('retires the operation if the author has changed the project before preparation finishes', async () => {
    const { post, onGenerate, onChanged, switchBook } = setup()
    let finish!: (response: Response) => void
    post.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    fireEvent.click(await screen.findByText('生成续写方案'))
    await waitFor(() => expect(post).toHaveBeenCalledOnce())
    switchBook()
    await act(async () => finish(Response.json({ continuation: prepared })))
    expect(onChanged).not.toHaveBeenCalled()
    expect(onGenerate).not.toHaveBeenCalled()
  })

  it('sends the revision even without an editor, leaving the following unrelated input unchanged', () => {
    expect(normalizeIDEContext({ continuationRevision: 'revision-2' })).toEqual({ continuation_revision: 'revision-2' })
    expect(normalizeIDEContext({ currentFile: 'test.md' })).not.toHaveProperty('continuation_revision')
    expect(normalizeIDEContext({})).toBeUndefined()
  })
})
