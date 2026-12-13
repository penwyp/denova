import { fetchAPI, requestJSON, responseAPIError } from './client'
import { assertProjectScope, projectAPIPath } from './project-scope'

const statuses = ['ready', 'conflict', 'busy', 'blocked', 'done', 'partial', 'invalid', 'stale'] as const
export type BookPackageStatus = typeof statuses[number]

export interface BookPackageResult {
  status: BookPackageStatus
  code?: string
  planId?: string
  title?: string
  author?: string
  description?: string
  action?: 'create' | 'merge' | 'reuse'
  projectId?: string
  workspace?: string
  referencePath?: string
  plugin?: {
    action: 'install' | 'upgrade' | 'reuse' | 'conflict' | 'busy'
    version: string
    installed?: string
  }
  resources?: {
    action: 'install' | 'reuse' | 'upgrade' | 'merge' | 'older'
    version: string
    installed?: string
  }
  counts?: {
    volumes: number
    chapters: number
    characters: number
    settings: number
    cards: number
    resources: number
    add: number
    update?: number
    keep: number
    conflicts: number
  }
  highlights?: { id: string; name: string; kind: string; summary: string }[]
  conflicts?: { kind: string; name: string }[]
  moreConflicts?: number
}

type PackageRequest = { action: 'plan' } | { action: 'apply'; plan: string; merge: boolean }

// Keep the exact selected bytes and target for both requests. A 409 contains
// actionable conflicts and must never cause a transparent replay.
export async function requestBookPackage(file: File, title: string, request: PackageRequest): Promise<BookPackageResult> {
  const query = new URLSearchParams({ action: request.action })
  if (title) query.set('title', title)
  if (request.action === 'apply') {
    query.set('plan', request.plan)
    if (request.merge) query.set('policy', 'merge')
  }
  const response = await fetchAPI(`/api/books/import-package?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
  })
  if (!response.ok && response.status !== 409 && response.status !== 400) throw await responseAPIError(response)
  const result = await response.json() as BookPackageResult
  if (!statuses.includes(result?.status) || (result.status === 'done' && (!response.ok || request.action !== 'apply')) ||
    (result.status === 'ready' && (!response.ok || request.action !== 'plan'))) {
    throw new Error('Invalid book package response')
  }
  return result
}

export async function getImportReceipt(projectId: string, signal: AbortSignal): Promise<BookPackageResult | null> {
  const { receipt } = await requestJSON<{ receipt: BookPackageResult | null }>(
    projectAPIPath(projectId, 'book/import-receipt'), { signal, cache: 'no-store' },
  )
  if (!receipt || receipt.status !== 'done') return null
  assertProjectScope(projectId, receipt.projectId, 'Book import receipt')
  return receipt
}
