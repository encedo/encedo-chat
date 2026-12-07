/**
 * Block and Report (2026-12-07, for app review: Apple 1.2 asks for both in an
 * app where people exchange messages). The behaviour is checked end to end in a
 * browser; what is pinned here is the wiring a refactor could quietly undo.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const app = read('../web/src/app.ts')
const fb = read('../web/src/feedback.ts')
const html = read('../web/index.html')
const server = read('../../infra/feedback/feedback.mjs')
const i18n = read('../web/src/i18n.ts')

const body = (name: string) => {
  const i = app.indexOf(`async function ${name}(`)
  assert.ok(i >= 0, `${name} exists`)
  return app.slice(i, app.indexOf('\n}\n', i))
}

test('blocking ignores the key BEFORE the contact goes', () => {
  // The other order leaves a window in which a failure deletes the contact and
  // leaves its key free to knock straight back in.
  const b = body('blockContact')
  const ign = b.indexOf('ignoreKnock(c.pub)')
  const rm = b.indexOf('book.remove(c)')
  assert.ok(ign > 0 && rm > 0, 'both steps are there')
  assert.ok(ign < rm, 'ignore first, remove second')
  assert.match(b, /await ask\(/, 'it asks first: blocking is not undone by a tap')
})

test('a report names the key and never carries the conversation', () => {
  const r = body('reportContact')
  assert.match(r, /fingerprint\(c\.pub\)/)
  assert.match(r, /openFeedback\('report'/)
  assert.doesNotMatch(r, /messages|transcript|history|room\./, 'no message text goes into a report')
})

test('the contact window offers Report and Block, and the name in a 1:1 header opens it', () => {
  const sec = app.slice(app.indexOf('function openSecInfo'), app.indexOf('function openSecInfo') + 4000)
  assert.match(sec, /id="ix-report"/)
  assert.match(sec, /id="ix-block"/)
  assert.match(app, /\['peer-name', 'peer-avatar'\]\) \{ \$\(id\)\.classList\.add\('opens'\); \$\(id\)\.onclick = \(\) => openSecInfo\(\) \}/)
  assert.match(app, /\$\(id\)\.onclick = null \} \/\/ a group's name is not a contact/)
})

test('the feedback form and its server know the report kind', () => {
  assert.match(fb, /'report'\]/, 'a kind the form can set')
  assert.match(html, /data-kind="report"/, 'and a chip for it')
  // Without it the server files a report as a "question" (an unknown kind falls back).
  assert.match(server, /KINDS = new Set\(\[[^\]]*'report'/)
})

test('every new label has its English text', () => {
  for (const k of ['Zgłoś', 'Zablokuj', 'Nadużycie', 'Zablokować {name}?', 'Zablokowano: {name}']) {
    assert.ok(i18n.includes(`'${k}':`), `missing translation for ${k}`)
  }
})
