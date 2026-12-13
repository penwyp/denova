import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpenText, ChevronDown, FileText, LoaderCircle, RefreshCw, Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { LORE_UPDATED_EVENT, type LoreUpdatedDetail } from '@/features/lore/events'
import { useLocalAccess } from '@/features/remote-access/api'
import { requestContinuation } from '@/lib/api-client/continuation'
import { toast } from '@/lib/toast'
import { useToolNavigation } from './tool-navigation'

interface Props {
  projectId: string
  compact: boolean
  disabled: boolean
  contextPending: boolean
  external: boolean
  onFlush: () => Promise<boolean>
  onChanged?: (paths: string[]) => void | Promise<void>
  onGenerate: (prompt: string, revision: string) => Promise<boolean>
}

const documentLabels = new Map([
  ['setting/continuation-decisions.md', 'chat.continuation.rulings'],
  ['references/continuation.md', 'chat.continuation.sources'],
  ['setting/outline.md', 'chat.continuation.outline'],
  ['setting/progress.md', 'chat.continuation.progress'],
  ['setting/character-states.md', 'chat.continuation.characters'],
])

/** Only the visible local writing dock owns this panel. Session changes retire the pending submission. */
export function ContinuationPanel({ projectId, compact, disabled, contextPending, external, onFlush, onChanged, onGenerate }: Props) {
  const { t } = useTranslation()
  const local = useLocalAccess()
  const client = useQueryClient()
  const navigation = useToolNavigation()
  const [expanded, setExpanded] = useState(false)
  const [working, setWorking] = useState(false)
  const operation = useRef<AbortController | null>(null)
  const queryKey = ['book-continuation', projectId]
  const { data, refetch } = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestContinuation(projectId, false, signal),
    enabled: local && !working && !disabled,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
  useEffect(() => {
    if (!local || working || disabled) return
    const updated = (event: Event) => {
      if ((event as CustomEvent<LoreUpdatedDetail>).detail?.projectId === projectId) void refetch()
    }
    window.addEventListener(LORE_UPDATED_EVENT, updated)
    return () => window.removeEventListener(LORE_UPDATED_EVENT, updated)
  }, [local, working, disabled, projectId, refetch])
  // Never send a finished preparation to a newly active session or combine it with
  // user feedback added while the server was reading the book.
  useLayoutEffect(() => () => operation.current?.abort(), [projectId, local, disabled, contextPending, external])
  if (!local || !data) return null
  const blocked = external ? t('chat.continuation.external') : contextPending ? t('chat.continuation.pending') : ''
  const empty = data.status === 'empty'

  async function prepare(generate: boolean) {
    if (operation.current || disabled || (generate && (empty || blocked))) return
    const controller = new AbortController()
    const { signal } = controller
    operation.current = controller
    setWorking(true)
    let submitting = false
    try {
      if (!(await onFlush())) {
        if (!signal.aborted) toast.error(t('home.package.unsaved'))
        return
      }
      if (signal.aborted) return
      const result = await requestContinuation(projectId, true, signal)
      if (signal.aborted) return
      if (!result) {
        toast.warning(t('chat.continuation.changed'))
        return
      }
      console.info('[continuation] prepared project sources', { projectId, status: result.status, generate })
      // A revision belongs to this click only. Never obtain one from a query cache.
      client.setQueryData(queryKey, { ...result, prompt: undefined, revision: undefined })
      await onChanged?.(result.documents || [])
      if (signal.aborted) return
      if (result.status !== 'ready' || (generate && (!result.prompt?.trim() || !result.revision?.trim()))) {
        toast.warning(t(result.status === 'empty' ? 'chat.continuation.empty' : 'chat.continuation.changed'))
        return
      }
      if (!generate) {
        toast.success(t('chat.continuation.synced'))
        return
      }
      submitting = true
      if (!await onGenerate(result.prompt!, result.revision!) && !signal.aborted) toast.error(t('chat.continuation.submitFailed'))
    } catch (error) {
      if (!signal.aborted) {
        console.warn('[continuation] handoff failed', { projectId, submitting, error })
        toast.error(t(submitting ? 'chat.continuation.submitFailed' : 'chat.continuation.failed'))
      }
    } finally {
      operation.current = null
      setWorking(false)
    }
  }

  return (
    <section aria-label={t('chat.continuation.heading')} aria-busy={working}
      className="min-w-0 border-b px-3 py-2 text-xs">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        className="flex min-h-6 w-full min-w-0 items-center gap-1.5 text-left text-muted-foreground hover:text-foreground">
        <BookOpenText className="size-3.5 shrink-0" aria-hidden />
        <span className="shrink-0 font-medium text-foreground">{t('chat.continuation.heading')}</span>
        <span className="min-w-0 flex-1 truncate text-right">
          {compact && !expanded && data.chapter ? data.chapter : t('chat.continuation.' + data.status)}
        </span>
        <ChevronDown className={expanded ? 'size-3.5 shrink-0 rotate-180' : 'size-3.5 shrink-0'} aria-hidden />
      </button>
      {(expanded || !compact) && <>
        {!empty && <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <button type="button" className="min-w-0 flex-1 truncate text-left font-medium hover:underline"
            title={data.chapter} disabled={!navigation || !data.path}
            onClick={() => navigation?.open({ kind: 'workspace_file', path: data.path })}>{data.chapter}</button>
          {data.next > 0 && <span className="text-muted-foreground">{t('chat.continuation.next', { number: data.next })}</span>}
        </div>}
        <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-muted-foreground">
          <span>{t('chat.continuation.lore', { enabled: data.enabled, stored: data.stored })}</span>
          {data.cards > 0 && <span>{t('chat.continuation.evidence', { count: data.cards })}</span>}
          {data.decisions > 0 && <span className="text-[var(--nova-warning)]">{t('chat.continuation.decisions', { count: data.decisions })}</span>}
          {data.proposals > 0 && <span>{t('chat.continuation.proposals', { count: data.proposals })}</span>}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Button type="button" size="sm" data-testid="continuation-generate" className="flex-1 text-xs"
            disabled={disabled || empty || working || !!blocked} onClick={() => void prepare(true)}>
            <Sparkles data-icon="inline-start" />{t('chat.continuation.generate')}
          </Button>
          <Button type="button" size="sm" variant="outline" className="flex-1 text-xs" disabled={disabled || working}
            onClick={() => void prepare(false)}>
            {working ? <LoaderCircle className="animate-spin" data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}
            {t(working ? 'chat.continuation.syncing' : 'chat.continuation.sync')}
          </Button>
        </div>
        {blocked && <p className="mt-1.5 text-muted-foreground">{blocked}</p>}
        {expanded && <div className="mt-1.5 grid grid-cols-1 gap-0.5">
          {data.documents?.map((path) => (
            <button key={path} type="button" title={path} disabled={!navigation}
              onClick={() => navigation?.open({ kind: 'workspace_file', path })}
              className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left hover:bg-muted">
              <FileText className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{documentLabels.has(path) ? t(documentLabels.get(path)!) : path}</span>
              {data.preserved?.includes(path) && <span className="text-muted-foreground">{t('chat.continuation.preserved')}</span>}
            </button>
          ))}
        </div>}
      </>}
    </section>
  )
}
