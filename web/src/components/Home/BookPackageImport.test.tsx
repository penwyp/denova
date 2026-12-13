import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolNavigationProvider } from '@/components/Chat/tool-navigation'
import { BookCreationProvider } from '@/components/workbench/book-creation'
import { remoteAccessQuery } from '@/features/remote-access/api'
import { BookPackageImport } from './BookPackageImport'

vi.mock('@/features/platform/PluginWorkspace', () => ({
  usePluginAction: () => null,
  usePluginLauncher: () => null,
}))

const plan = {
  status: 'ready', planId: 'revision', title: '雨夜列车', action: 'create',
  counts: { volumes: 2, chapters: 25, characters: 30, settings: 17, cards: 42, resources: 5, add: 6, keep: 4, conflicts: 1 },
}
const saved = {
  ...plan, status: 'done', workspace: '/novel', projectId: 'project', description: '最后一班列车驶入雨中。',
  plugin: { action: 'upgrade', version: '2.0.0', installed: '1.0.0' },
  highlights: [{ kind: 'character', id: 'c1', name: '列车长', summary: '夜班乘务员' }],
  referencePath: 'references/00.md',
}

function mount({ flush = true, local = true, workspace = '', receipt = false } = {}) {
  const client = new QueryClient()
  client.setQueryData(remoteAccessQuery.queryKey, { local, authenticated: true })
  const beforeCreate = vi.fn(async () => flush)
  const onCreated = vi.fn()
  const open = vi.fn()
  const fetch = vi.fn<typeof globalThis.fetch>()
  if (receipt) fetch.mockResolvedValueOnce(Response.json({ receipt: saved }))
  vi.stubGlobal('fetch', fetch)
  render(
    <QueryClientProvider client={client}>
      <ToolNavigationProvider value={{ workspace, open }}>
        <BookCreationProvider value={{ beforeCreate, onCreated }}>
          <BookPackageImport workspace={workspace} activeProjectId={receipt ? saved.projectId : undefined} onOpenBookRoute={vi.fn()} />
        </BookCreationProvider>
      </ToolNavigationProvider>
    </QueryClientProvider>,
  )
  const file = new File(['test bytes'], 'example.zip', { type: 'application/zip' })
  function select() {
    fireEvent.change(screen.getByTestId('book-package-input'), { target: { files: [file] } })
  }
  return { file, select, fetch, beforeCreate, onCreated, open }
}

describe('BookPackageImport', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('imports from an empty bookshelf with one selection and opens a highlighted character directly', async () => {
    const { fetch, select, file, beforeCreate, onCreated, open } = mount()
    fetch.mockResolvedValueOnce(Response.json(plan)).mockResolvedValueOnce(Response.json(saved))
    expect(screen.getByRole('button', { name: '导入整书包' })).toBeVisible()
    select()
    await screen.findByText('整书导入完成')
    expect(beforeCreate).toHaveBeenCalledOnce()
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/books/import-package?action=plan',
      '/api/books/import-package?action=apply&plan=revision',
    ])
    for (const [, init] of fetch.mock.calls) {
      expect(init?.body).toBe(file)
      expect(init?.headers).toEqual({ 'Content-Type': 'application/zip' })
    }
    expect(onCreated).toHaveBeenCalledWith('/novel')
    expect(screen.getByText(saved.description)).toBeVisible()
    expect(screen.getByText('连载工坊已从 1.0.0 升级到 2.0.0')).toBeVisible()
    fireEvent.click(screen.getByText('列车长'))
    expect(open).toHaveBeenCalledWith({ kind: 'lore_item', id: 'c1', name: '列车长' })
  })

  it('waits for an explicit merge and selects the existing book before opening references', async () => {
    const { fetch, select, open } = mount({ workspace: '/previous' })
    fetch.mockResolvedValueOnce(Response.json({ ...plan, status: 'conflict', action: 'merge', conflicts: [{ name: '车票' }] }))
      .mockResolvedValueOnce(Response.json({ ...saved, action: 'merge' }))
      .mockResolvedValueOnce(Response.json({ workspace: '/novel' }))
    select()
    await screen.findByText('车票')
    expect(fetch).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByTestId('book-package-merge'))
    await screen.findByText('整书导入完成')
    expect(fetch.mock.calls[1][0]).toBe('/api/books/import-package?action=apply&plan=revision&policy=merge')
    expect(fetch.mock.calls[2][0]).toBe('/api/workspace/switch')
    expect(fetch.mock.calls[2][1]?.body).toBe(JSON.stringify({ path: '/novel' }))
    fireEvent.click(screen.getByText('打开项目资料'))
    expect(open).toHaveBeenCalledWith({ kind: 'workspace_file', path: saved.referencePath })
  })

  it('only creates a copy when the new title is free and uses that title for both requests', async () => {
    const { fetch, select } = mount()
    fetch.mockResolvedValueOnce(Response.json({ status: 'blocked', code: 'BOOK_MISMATCH' }))
      .mockResolvedValueOnce(Response.json({ ...plan, status: 'conflict', action: 'merge' }))
      .mockResolvedValueOnce(Response.json(plan)).mockResolvedValueOnce(Response.json(saved))
    select()
    for (const title of ['Existing', 'New Title']) {
      fireEvent.change(await screen.findByLabelText('副本书名'), { target: { value: title } })
      expect(screen.queryByTestId('book-package-merge')).toBeNull()
      fireEvent.click(screen.getByTestId('book-package-copy'))
    }
    await screen.findByText('整书导入完成')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/books/import-package?action=plan',
      '/api/books/import-package?action=plan&title=Existing',
      '/api/books/import-package?action=plan&title=New+Title',
      '/api/books/import-package?action=apply&title=New+Title&plan=revision',
    ])
  })

  it('never replays a stale or busy import without an explicit recheck', async () => {
    const { fetch, select, onCreated } = mount()
    fetch.mockResolvedValueOnce(Response.json(plan))
      .mockResolvedValueOnce(Response.json({ status: 'stale' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ status: 'busy' }))
    select()
    await screen.findByText(/本地内容或版本已变化/)
    expect(fetch).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByText('重新核对'))
    await screen.findByText(/正在使用中/)
    expect(fetch.mock.calls[2][0]).toBe('/api/books/import-package?action=plan')
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('refreshes partial imports without announcing success', async () => {
    const { fetch, select, onCreated } = mount()
    fetch.mockResolvedValueOnce(Response.json(plan))
      .mockResolvedValueOnce(Response.json({ status: 'partial' }, { status: 409 }))
    select()
    await screen.findByText(/还有内容未导入/)
    expect(onCreated).toHaveBeenCalledOnce()
    expect(screen.queryByText('整书导入完成')).toBeNull()
  })

  it('keeps unsaved drafts intact when the lifecycle refuses a workspace switch', async () => {
    const { select, fetch } = mount({ flush: false })
    select()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/请先保存/))
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reopens the active project overview after a reload without the original archive', async () => {
    const { fetch } = mount({ workspace: saved.workspace, receipt: true })
    fireEvent.click(await screen.findByTestId('book-package-overview'))
    expect(fetch.mock.calls[0][0]).toBe('/api/projects/project/book/import-receipt')
    expect(screen.getByText(saved.description)).toBeVisible()
    expect(screen.getByText('进入写作')).toBeVisible()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('explains the backup for eligible updates and refuses to merge a downgrade', async () => {
    const { fetch, select } = mount()
    fetch.mockResolvedValueOnce(Response.json({
      ...plan, status: 'conflict', counts: { ...plan.counts, update: 3 },
      resources: { version: '2.0', installed: '1.0', action: 'upgrade' },
      conflicts: [{ kind: 'referenceUpdate', name: 'summary.md' }],
    })).mockResolvedValueOnce(Response.json({
      ...plan, status: 'blocked', code: 'BOOK_MISMATCH',
      resources: { version: '2.0', installed: '3.0', action: 'older' },
    }))
    select()
    await screen.findByText(/先备份，再更新/)
    expect(screen.getByText(/将更新文档/)).toBeVisible()
    expect(screen.getByText(/本地版本 1.0/)).toBeVisible()
    fireEvent.click(screen.getByText('重新核对'))
    await screen.findByText(/本地资料版本更新/)
    expect(screen.queryByTestId('book-package-merge')).toBeNull()
    expect(screen.getByTestId('book-package-copy')).toBeDisabled()
  })

  it('only exposes the local management operation on the host', () => {
    mount({ local: false })
    expect(screen.queryByTestId('book-package-input')).toBeNull()
  })
})
