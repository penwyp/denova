import { discoverNative, installNative, manuscript, prepareNative } from './native-project.mjs'
import { readNativeCopy } from './native-copy.mjs'
import { privateDoc, fail } from './workspace.mjs'

// The receipt stays with this project. Only the user-selected book layout and
// totals are retained, never a portable path to a different project.
export function nativeView({client,$,t,on,notify,confirm,capable},requireSaved) {
  const receipt = privateDoc(client,'native-import')
  const layout = $('nativeLayout')
  const selected = $('nativeEnable')
  const report = $('nativeReport')
  let features, previous, data
  const count = (n,label) => n + ' ' + t(label)
  const summary = plan => [t(plan.layout + 'Layout'), count(plan.files,'nativeChapters'),
    count(plan.characters,'nativeCharacters'),count(plan.settings,'nativeSettings')].join(' · ')

  function status(state,text) {
    report.dataset.state = state
    report.textContent = text
    report.hidden = !text
  }
  function render() {
    $('nativeChoices').hidden = !selected.checked
    $('nativeLayoutHint').textContent = t(!features ? 'nativeUnavailable'
      : selected.checked ? features.tree ? 'nativeAuto' : 'nativeManual' : 'nativeOff')
    $('nativeFill').hidden = !data || !features
    $('nativeExport').hidden = !features?.tree || !data || previous?.sourceHash !== data.sourceHash
    if (previous && previous.sourceHash === data?.sourceHash && ['idle','saved'].includes(report.dataset.state)) {
      status('saved',t('nativeSaved') + ' · ' + summary(previous))
    }
  }
  function attach(bundle) {
    data = bundle
    status('idle','')
    render()
  }
  async function init() {
    try {
      if (!['library.read','library.write','project.content.read','project.content.write'].every(capable)) {
        fail('nativeUnavailable')
      }
      const detected = await discoverNative(client)
      previous = await receipt.read()
      if (detected.tree) layout.value = (await manuscript(client)).structure
      else if (previous) layout.value = previous.layout
      layout.disabled = detected.tree
      features = detected
    } catch (error) {
      console.warn('Native import unavailable',error.code || error.name)
    }
    selected.checked = !!features
    selected.disabled = !features
    render()
  }
  async function prepare(bundle) {
    if (!selected.checked) return null
    if (!features) fail('nativeUnavailable')
    if (previous && (previous.layout !== layout.value || previous.sourceHash !== bundle.sourceHash)) {
      fail('nativeTreeConflict')
    }
    status('planning',t('nativePlanning'))
    notify(t('nativePlanning'))
    try {
      const fromCopy = Object.hasOwn(bundle,'nativeCopy')
      const plan = await prepareNative(client,bundle,features,layout.value,t,fromCopy ? readNativeCopy : null)
      return {...plan,fromCopy}
    } catch (error) {
      status('error',t(error.code))
      throw error
    }
  }
  function preview(plan) {
    status('idle','')
    return plan ? [summary(plan),t(plan.fromCopy ? 'nativeCopyConfirm' : 'nativeConfirm')].join('\n') : t('nativeOff')
  }
  async function apply(plan) {
    if (!plan) return
    function progress(n,total) {
      const text = t('nativeRunning') + '  ' + n + ' / ' + total
      status('running',text)
      notify(text)
    }
    try {
      progress(0,plan.chapters.length + plan.itemCount)
      const {created,added,keptFiles,keptItems} = await installNative(client,plan,progress)
      const {layout,files,characters,settings} = plan
      const record = {sourceHash:data.sourceHash,layout,files,characters,settings}
      if (JSON.stringify(record) !== JSON.stringify(previous)) await receipt.save(record)
      previous = record
      status('done',[summary(plan),t('nativeCreated') + ' ' + (created+added),
        t('nativeKept') + ' ' + (keptFiles+keptItems),t('nativeWhere')].join(' · '))
      render()
      notify(t('nativeComplete'))
    } catch (error) {
      status('error',t('nativePartial') + ' ' + t(error.code))
      throw error
    }
  }
  on('nativeEnable',render,'change')
  on('nativeFill',async () => {
    if (!data) return
    requireSaved()
    const plan = await prepare(data)
    if (plan && await confirm(t('nativeFill'),preview(plan))) await apply(plan)
    else { render(); notify('') }
  })
  return {init,render,attach,preview,prepare,apply}
}
