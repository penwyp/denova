import { useTranslation } from 'react-i18next'
import { ChevronRight } from 'lucide-react'
import { formatLocaleNumber } from '@/i18n'
import type { BookPackageResult } from '@/lib/api-client/book-package'

const metricKeys = ['volumes', 'chapters', 'characters', 'settings', 'cards', 'resources'] as const
const blocked = {
  BOOK_MISMATCH: 'home.package.bookMismatch',
  STRUCTURE_MISMATCH: 'home.package.structureMismatch',
  STUDIO_CONFLICT: 'home.package.studioConflict',
  PLUGIN_CONFLICT: 'home.package.pluginConflict',
  INVALID_TITLE: 'home.package.invalidTitle',
} as const

export function BookPackageSummary({ data, pending, onSelect }: {
  data: BookPackageResult
  pending: boolean
  onSelect?: (id: string, name: string) => void
}) {
  const { t } = useTranslation()
  const { counts, plugin, resources, code, status } = data
  const highlights = data.highlights || []
  const conflictList = data.conflicts || []
  const message = resources?.action === 'older' && status === 'blocked'
    ? 'home.package.older'
    : status === 'blocked' && code && Object.hasOwn(blocked, code)
      ? blocked[code as keyof typeof blocked]
      : `home.package.${status}`
  return <>
    {!pending && status !== 'done' && status !== 'ready' && (
      <div className="space-y-2 rounded-lg border p-3 text-sm">
        <p role="alert" className="font-medium">{t(message, { defaultValue: t('home.package.invalid') })}</p>
        {counts && status === 'conflict' && <p className="text-muted-foreground">{t('home.package.mergeHint', counts)}</p>}
        {!!counts?.update && status === 'conflict' && <p>{t('home.package.updateHint', { count: counts.update })}</p>}
        {conflictList.length > 0 && <ul className="max-h-28 list-disc overflow-y-auto pl-5 text-xs leading-5 text-muted-foreground">
          {conflictList.map((entry, i) => <li key={i} className="[overflow-wrap:anywhere]">
            {entry.kind === 'referenceUpdate' ? t('home.package.referenceUpdate', { name: entry.name }) :
              entry.kind === 'resourceVersion' ? t('home.package.resourceVersion') : entry.name}
          </li>)}
          {!!data.moreConflicts && <li>{t('home.package.more', { count: data.moreConflicts })}</li>}
        </ul>}
      </div>
    )}
    {data.description && (
      <p className="max-h-32 overflow-y-auto text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{data.description}</p>
    )}
    {counts && data.title && status !== 'invalid' && <dl className="grid grid-cols-3 gap-3 rounded-lg border bg-muted/25 p-3 sm:grid-cols-6">
      {metricKeys.map(key => <div key={key} className="flex min-w-0 flex-col-reverse gap-0.5 text-center">
        <dt className="text-xs text-muted-foreground">{t(`home.package.${key}`)}</dt>
        <dd className="text-base font-semibold tabular-nums">{formatLocaleNumber(counts[key] ?? 0)}</dd>
      </div>)}
    </dl>}
    {resources?.version && (
      <div className="space-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        <p>{t('home.package.dataVersion', { version: resources.version })}
          {resources.installed && resources.version !== resources.installed &&
            t(status === 'done' ? 'home.package.previousVersion' : 'home.package.localVersion', { version: resources.installed })}</p>
        {status === 'done' && !!counts?.update && <p>{t('home.package.updated', { count: counts.update })}</p>}
      </div>
    )}
    {status === 'done' && highlights.length > 0 && (
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {(['characters', 'settings'] as const).map(kind => {
          const entries = highlights.filter(item => (item.kind === 'character') === (kind === 'characters')).slice(0, 3)
          if (!entries.length) return null
          return <section key={kind} className="min-w-0">
            <h3 className="mb-1 text-xs font-medium text-muted-foreground">{t(`home.package.${kind}`)}</h3>
            <div className="divide-y">
              {entries.map(item => (
                <button key={item.id} type="button" disabled={!onSelect} onClick={() => onSelect?.(item.id, item.name)}
                  className="flex w-full items-center gap-1 rounded-sm py-2 text-left enabled:cursor-pointer enabled:hover:bg-muted focus-visible:ring-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{item.name}</span>
                    <span className="line-clamp-2 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{item.summary}</span>
                  </span>
                  {onSelect && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
                </button>
              ))}
            </div>
          </section>
        })}
      </div>
    )}
    {status === 'done' && <div className="space-y-1 text-xs text-muted-foreground">
      {plugin?.action && <p>{t(`home.package.plugin.${plugin.action}`, { version: plugin.version, installed: plugin.installed })}</p>}
      {counts && (counts.keep > 0 || counts.conflicts > 0) && <p>{t('home.package.totals', counts)}</p>}
    </div>}
  </>
}
