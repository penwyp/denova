import { bundleStore, validateBundle } from './bundle.mjs'
import { captureStudio, checkStudio, restoreStudio, seedStudio } from './snapshot.mjs'
import { captureNative } from './native-copy.mjs'
import { feedbackFor, combineReviews, retainReviews } from './feedback.mjs'
import { catalog } from './catalog.mjs'
import { nativeView } from './native-view.mjs'
import { fail } from './workspace.mjs'

// Only explicit imports and exports cross the file boundary. A project keeps
// one active reference library, separate from the host's chapter files.
export function library(api, {pending, refresh, write}) {
  const {client, $, on, t, notify, confirm, download} = api
  const store = bundleStore(client)
  const native = nativeView(api,requireSaved)
  const view = catalog({...api, write, save: reviews => store.saveReviews(reviews)})
  let active

  function attach(data) {
    active = data
    native.attach(data)
    $('bundleRoll').hidden = !store.canRollback
    if (data) view.attach(data)
  }
  function requireSaved() {
    if (pending.size) fail('saveChanges')
  }
  on('bundleImport',() => $('bundleFile').click())
  on('bundleFile',async () => {
    const file = $('bundleFile').files[0]
    $('bundleFile').value = ''
    if (!file) return
    requireSaved()
    if (file.size > 64*1024*1024) fail('bundleSize')
    let incoming
    try { incoming = JSON.parse(await file.text()) } catch { fail('INVALID_ARGUMENT') }
    if (incoming?.format === 'serial-studio/reviews') {
      const {reviews,added,conflicts} = await combineReviews(active,incoming)
      const summary = added + ' ' + t('feedbackAdded') + ' · ' + conflicts + ' ' + t('feedbackSkipped')
      if (!added) return notify(summary)
      if (!await confirm(t('importReviews'),summary)) return
      await store.saveReviews(reviews)
      active.reviews = reviews
      view.attach(active)
      notify(summary)
      return
    }
    validateBundle(incoming)
    const snapshot = incoming.studio ?? await seedStudio(incoming.plan)
    await checkStudio(client,snapshot)
    if (active && active.sourceHash !== incoming.sourceHash) fail('differentBook')
    incoming.reviews = retainReviews(active,incoming)
    const stats = [incoming.title, incoming.sections.length + ' ' + t('sectionUnit'),
      incoming.cards.length + ' ' + t('cardUnit'), incoming.sourceHash.slice(0,12)].join('  ·  ')
    const plan = await native.prepare(incoming)
    const details = [stats,t(active ? 'replaceLib' : 'beginLib'),native.preview(plan)]
    if (!await confirm(t('bundleImport'),details.join('\n'))) { notify(''); return }

    // Stage and verify the complete source before creating any author records.
    // Author documents are create-only. An interrupted transfer can be retried
    // with this exact file, even if the library head was already committed.
    notify(t('verifying'))
    const ready = await store.install(incoming,(i,n) => notify(t('verifying') + '  ' + i + ' / ' + n))
    attach(ready)
    try {
      await restoreStudio(client,snapshot)
      await refresh()
    } catch (error) {
      if (error.code === 'DOCUMENT_CONFLICT') throw error
      fail('incompleteRestore')
    }
    if (plan) await native.apply(plan)
    else notify(t('imported'))
  },'change')
  on('bundleRoll',async () => {
    requireSaved()
    if (!await confirm(t('bundleRoll'),t('rollHint'))) return
    attach(await store.rollback())
    notify(t('rolledBack'))
  })
  async function exportWorkspace(includeNative) {
    requireSaved()
    if (includeNative && !await confirm(t('nativeExport'),t('nativeExportHint'))) return
    const saved = {...active,studio:await captureStudio(client)}
    // A previous snapshot is a restore point. Never silently re-export it as current.
    delete saved.nativeCopy
    if (includeNative) {
      saved.nativeCopy = await captureNative(client,active,(n,total) =>
        notify(t('nativeReading') + '  ' + n + ' / ' + total))
    }
    const json = JSON.stringify(saved)
    if (new TextEncoder().encode(json).length > 64*1024*1024) fail('bundleSize')
    download(includeNative ? 'workspace.json' : 'serial-workspace.json',json)
  }
  on('bundleExport',() => exportWorkspace(false))
  on('nativeExport',() => exportWorkspace(true))
  on('feedback',async () => {
    if (pending.has('review')) fail('saveChanges')
    const packet = await feedbackFor(active)
    if (!packet.entries.length) fail('noFeedback')
    download('review-notes.json',JSON.stringify(packet,null,2))
  })
  return {
    async init() { await native.init(); attach(await store.load()) },
    render() { native.render(); view.render() },
  }
}
