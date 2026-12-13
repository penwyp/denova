import { detectStarts, planSections } from './sample.mjs'
import { extractPlan, outlineStats } from './outline.mjs'
import { privateDoc, parseStarts, fail } from './workspace.mjs'

export function outlineView({ client, $, t, on, confirm, notify, download, dirty, runModel }) {
  const notes = privateDoc(client, 'author-plan')
  let chapters = []
  let currentKey = ''
  let selection
  let progress = ''

  function plan() {
    if (!chapters.length) fail('selectBook')
    const rows = planSections(chapters, parseStarts($('starts').value), parseStarts($('omit').value))
    const key = rows.map(item => item.index).join(',')
    if (key !== currentKey) {
      currentKey = key
      $('outlineResult').value = ''
      progress = ''
    }
    selection = { rows, ...outlineStats(chapters, rows) }
    return { rows, summary: render() }
  }

  // Repaint the last confirmed sample on a locale change. Never reparse
  // unsubmitted boundary edits or discard existing evidence during repaint.
  function render() {
    if (!selection) {
      $('estimate').textContent = t('selectBook')
      return
    }
    const { rows, batches, characters } = selection
    $('progress').textContent = progress ? t('batch') + ' ' + progress : ''
    const summary = [rows.length + ' / ' + chapters.length + ' ' + t('chapters'), characters + ' ' + t('units'), t('batch') + ' ' + batches].join(' · ')
    $('estimate').textContent = summary
    $('plan').replaceChildren(...rows.map(({index, reasons}) => {
      const li = document.createElement('li')
      li.value = index + 1
      li.textContent = chapters[index].title || t('unnamed')
      const reason = document.createElement('small')
      reason.textContent = reasons.map(t).join(' · ')
      li.append(reason)
      return li
    }))
    return summary
  }

  function detect() {
    $('starts').value = detectStarts(chapters).map(n => n + 1).join(', ')
    plan()
  }

  on('importOutline', () => $('file').click())
  on('autoStarts', detect)
  on('replan', plan)
  on('selection', async () => {
    const { rows, summary } = plan()
    const text = rows.map(({ index, reasons }) =>
      [index + 1, chapters[index].title || t('unnamed'), reasons.map(t).join(' · ')].join('  '))
    await confirm(t('selection'), t('sampleHint'), [summary, ...text].join('\n'))
  })
  on('storePlan', async () => {
    const text = $('authorPlan').value
    await notes.save({ text })
    if (text !== $('authorPlan').value) return notify(t('DOCUMENT_CONFLICT'), true)
    dirty('plan', false)
    notify(t('planSaved'))
  })
  $('authorPlan').addEventListener('input', () => dirty('plan'))
  on('exportNotes', () => download('author-plan.md', $('authorPlan').value))
  on('exportPlan', () => download('sample-outline.md', $('outlineResult').value))
  on('extract', async () => {
    const source = chapters
    const { rows, summary } = plan()
    if (!await confirm(t('extractConfirm'), summary + '\n' + t('extractHint'))) return
    await runModel('abortExtract', signal => extractPlan(client, source, rows, {
      signal,
      onProgress({ done, total, markdown }) {
        progress = done + ' / ' + total
        $('progress').textContent = t('batch') + ' ' + progress
        $('outlineResult').value = markdown
      },
    }))
    notify(t('outlines') + ' · ' + $('estimate').textContent)
  })
  return {
    render,
    setBook(value) {
      chapters = value
      $('omit').value = ''
      currentKey = ''
      detect()
    },
    async init() {
      $('authorPlan').value = (await notes.read())?.text ?? ''
      $('estimate').textContent = t('selectBook')
    },
  }
}
