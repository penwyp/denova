import { jsonHeaders, requestJSON } from './client'
import { projectAPIPath } from './project-scope'

export interface Continuation {
  chapter: string
  path: string
  next: number
  volumes: number
  chapters: number
  enabled: number
  stored: number
  cards: number
  decisions: number
  proposals: number
  documents: string[]
  preserved: string[]
  status: 'ready' | 'stale' | 'missing' | 'empty'
  prompt?: string
  revision?: string
}

// GET never prepares documents. Only a deliberate POST may provide a one-turn revision.
export async function requestContinuation(projectId: string, prepare: boolean, signal: AbortSignal): Promise<Continuation | null> {
  const { continuation } = await requestJSON<{ continuation: Continuation | null }>(
    projectAPIPath(projectId, 'book/continuation'),
    { signal, cache: 'no-store', ...(prepare ? { method: 'POST', headers: jsonHeaders, body: '{}' } : {}) },
  )
  return continuation
}
