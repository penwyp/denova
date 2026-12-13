import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { BookOpen, BookUp, CheckCircle2, FileText, LibraryBig, Loader2, NotebookPen } from 'lucide-react'
import { useToolNavigation } from '@/components/Chat/tool-navigation'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useBookCreation } from '@/components/workbench/book-creation'
import { notifyLoreUpdated } from '@/features/lore/events'
import { management, type ProjectPlugin } from '@/features/platform/api'
import { usePluginAction, usePluginLauncher } from '@/features/platform/PluginWorkspace'
import { useLocalAccess } from '@/features/remote-access/api'
import { getImportReceipt, requestBookPackage, type BookPackageResult } from '@/lib/api-client/book-package'
import { switchWorkspace } from '@/lib/api-client/workspace'
import { BookPackageSummary } from './BookPackageSummary'

const receiptKey = (projectId?: string) => ['book-import-receipt', projectId] as const
const studioID = 'penwyp.serial-studio'
const fileLimit = 64 * 1024 * 1024
const copyCodes = new Set(['BOOK_MISMATCH', 'STRUCTURE_MISMATCH', 'STUDIO_CONFLICT', 'INVALID_TITLE'])
type Phase = 'checking' | 'writing' | 'opening'
type Target = { file: File; title: string; createOnly?: boolean }

interface Props {
  workspace: string
  activeProjectId?: string
  onOpenBookRoute: (mode: 'ide' | 'lore') => void
}

/** Selecting the ZIP authorizes a safe import. Only a server-issued conflict
 * plan can be adopted via the explicit keep-local merge action. */
export function BookPackageImport({ workspace, activeProjectId, onOpenBookRoute }: Props) {
  const { t, i18n } = useTranslation()
  const local = useLocalAccess()
  const book = useBookCreation()
  const navigation = useToolNavigation()
  const openAction = usePluginAction()
  const launcher = usePluginLauncher()
  const client = useQueryClient()
  const input = useRef<HTMLInputElement>(null)
  const locked = useRef(false)
  const [target, setTarget] = useState<Target | null>(null)
  const [phase, setPhase] = useState<Phase | null>(null)
  const [result, setResult] = useState<BookPackageResult | null>(null)
  const [overview, setOverview] = useState(false)
  const { data: receipt } = useQuery({
    queryKey: receiptKey(activeProjectId),
    queryFn: ({ signal }) => getImportReceipt(activeProjectId!, signal),
    enabled: local && !!activeProjectId && !phase,
    retry: false,
    staleTime: 5000,
  })
  const [copyTitle, setCopyTitle] = useState('')
  const [error, setError] = useState('')
  if (!local) return null

  const close = () => {
    if (locked.current) return
    setResult(null)
    setTarget(null)
    setOverview(false)
    setError('')
    setCopyTitle('')
  }

  const refresh = async (data: BookPackageResult) => {
    if (data.status === 'done' && data.action !== 'create' && data.workspace && data.workspace !== workspace) {
      await switchWorkspace(data.workspace)
    }
    await book.onCreated(data.workspace || workspace)
    void client.invalidateQueries({ queryKey: ['platform'] })
    if (data.projectId) notifyLoreUpdated({ projectId: data.projectId })
  }

  async function run(next: Target, merge?: BookPackageResult) {
    if (locked.current) return
    locked.current = true
    setTarget(next)
    setError('')
    setResult(null)
    setPhase('checking')
    let applied = false
    try {
      if (next.file.size > fileLimit) {
        setError(t('home.package.limit'))
        return
      }
      if (!(await book.beforeCreate())) {
        setError(t('home.package.unsaved'))
        return
      }
      const plan = merge ?? await requestBookPackage(next.file, next.title, { action: 'plan' })
      // A renamed copy must create a new book, even when its title collides
      // with an otherwise compatible existing project.
      if (next.createOnly && (plan.status === 'ready' || plan.status === 'conflict') && plan.action !== 'create') {
        setResult({ ...plan, status: 'blocked', code: 'BOOK_MISMATCH' })
        return
      }

      if (plan.status !== (merge ? 'conflict' : 'ready')) {
        setResult(plan)
        console.info('[book-package] import needs attention', { status: plan.status, code: plan.code })
        return
      }
      if (!plan.planId) throw new Error('Missing book import plan ID')

      setPhase('writing')
      setResult(plan)
      const saved = await requestBookPackage(next.file, next.title, {
        action: 'apply', plan: plan.planId, merge: Boolean(merge),
      })
      applied = saved.status === 'done'
      setResult(saved)
      if (saved.status === 'done' || saved.status === 'partial') {
        if (saved.status === 'partial' && saved.projectId) setTarget({ ...next, createOnly: false })
        setPhase('opening')
        await refresh(saved)
      }
      if (applied) {
        if (saved.projectId) client.setQueryData(receiptKey(saved.projectId), saved)
        setTarget(null)
        setCopyTitle('')
        console.info('[book-package] import complete', { projectId: saved.projectId, action: saved.action })
      } else {
        console.warn('[book-package] import paused', { status: saved.status, code: saved.code })
      }
    } catch (cause) {
      console.error('[book-package] request failed', { applied, cause })
      setError(t(applied ? 'home.package.openFailed' : 'home.package.requestFailed'))
    } finally {
      locked.current = false
      setPhase(null)
    }
  }

  const openStudio = async () => {
    const projectId = result?.projectId
    if (!projectId || !openAction) return
    const projectName = result.title || projectId
    close()
    try {
      const locale = i18n.language.startsWith('zh') ? 'zh-CN' : 'en-US'
      const plugins = await management<ProjectPlugin[]>(`/projects/${encodeURIComponent(projectId)}/plugins?context=writing&locale=${locale}`)
      const plugin = plugins.find(entry => entry.id === studioID)
      const action = plugin?.actions.find(entry => entry.kind === 'panel' && entry.id === 'studio')
      if (plugin?.enabled && !plugin.problem && action) {
        await openAction({ projectId, projectName, context: 'writing', plugin, action })
        return
      }
    } catch (cause) {
      console.warn('[book-package] could not resolve studio panel', { projectId, cause })
    }
    launcher?.({ projectId, context: 'writing', pluginId: studioID })
  }

  const done = !phase && result?.status === 'done' && !error
  const allowMerge = result?.status === 'conflict' && !!result.planId
  const allowCopy = target && !phase && !error && (allowMerge ||
    (result?.status === 'blocked' && copyCodes.has(result.code || '')))
  const retry = target && !phase && !done && target.file.size <= fileLimit && result?.status !== 'invalid'
  const focusPath = result?.referencePath

  return <>
    {receipt && receipt.workspace === workspace && (
      <Button variant="ghost" size="xs" data-testid="book-package-overview" onClick={() => { setOverview(true); setResult(receipt) }}>{t('home.package.overview')}</Button>
    )}
    <input type="file" accept=".zip,application/zip" data-testid="book-package-input" hidden ref={input}
      onChange={event => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (file) void run({ file, title: '' })
      }} />
    <Button size="sm" type="button" disabled={!!phase} onClick={() => input.current?.click()}>
      <BookUp data-icon="inline-start" />{t('home.package.import')}
    </Button>
    <Dialog open={!!(phase || result || error)} onOpenChange={open => { if (!open) close() }}>
      <DialogContent className="flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-xl" showCloseButton={!phase} data-testid="book-package-result">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-6">
            {phase ? <Loader2 className="size-4 animate-spin" /> : done ? <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" /> : <BookUp className="size-4" />}
            <span role="status">{t(phase ? `home.package.${phase}` : overview ? 'home.package.overview' : done ? 'home.package.done' : 'home.package.import')}</span>
          </DialogTitle>
          <DialogDescription className="line-clamp-2 [overflow-wrap:anywhere]">
            {result?.title ? [result.title, result.author].filter(Boolean).join(' · ') : target?.file.name}
          </DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 auto-rows-max grid-cols-1 gap-4 overflow-y-auto">
          {result && <BookPackageSummary data={result} pending={!!phase} onSelect={done && navigation ? (id, name) => {
            close()
            navigation.open({ kind: 'lore_item', id, name })
          } : undefined} />}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {allowCopy && (
            <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
              event.preventDefault()
              if (copyTitle.trim()) void run({ file: target.file, title: copyTitle.trim(), createOnly: true })
            }}>
              <label className="flex min-w-36 flex-1 flex-col gap-1.5 text-xs font-medium">{t('home.package.newTitle')}
                <Input value={copyTitle} onChange={event => setCopyTitle(event.target.value)} />
              </label>
              <Button variant="outline" type="submit" data-testid="book-package-copy" disabled={!copyTitle.trim()}>{t('home.package.copy')}</Button>
            </form>
          )}
          {done && focusPath && navigation && (
            <Button variant="outline" size="sm" className="justify-start" onClick={() => {
              close()
              navigation.open({ kind: 'workspace_file', path: focusPath })
            }}><FileText />{t('home.package.openOverview')}</Button>
          )}
        </div>
        {!phase && <DialogFooter className="flex-wrap">
          {done ? <>
            {openAction && <Button variant="outline" onClick={() => void openStudio()}><NotebookPen />{t('home.package.openStudio')}</Button>}
            <Button variant="outline" onClick={() => { close(); onOpenBookRoute('lore') }}><LibraryBig />{t('home.package.openLore')}</Button>
            <Button onClick={() => { close(); onOpenBookRoute('ide') }}><BookOpen />{t('home.package.openWriting')}</Button>
          </> : <>
            <Button variant="ghost" onClick={close}>{t('common.close')}</Button>
            {retry && <Button variant="outline" onClick={() => void run(target)}>{t('home.package.retry')}</Button>}
            {target && allowMerge && !error && <Button data-testid="book-package-merge" onClick={() => void run(target, result)}>{t('home.package.merge')}</Button>}
          </>}
        </DialogFooter>}
      </DialogContent>
    </Dialog>
  </>
}
