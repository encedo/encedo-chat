/**
 * Four defects the store screenshots of 0.8.15 showed on an English Android
 * phone (2026-12-06). Each is a fact about markup or wording, so each is
 * pinned at the source; the screenshots themselves are the visual check.
 *
 * 1. A voice note was named `glosowka-<stamp>.webm` in every language, and
 *    that name lands on the recipient's disk.
 * 2. In a group, I was "TY" in the member chips: `memberName` answered the
 *    Polish word without translating it.
 * 3. On a phone the group header clipped "3 members" to "3 me..." and the
 *    member cluster mid-chip; the compact layout hides the cluster and the
 *    count opens the member list instead.
 * 4. The packaged app called itself "this browser" where a contact or a key
 *    is kept.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const app = src('../web/src/app.ts')
const voice = src('../web/src/voice.ts')
const i18n = src('../web/src/i18n.ts')
const html = src('../web/index.html')

/** The text of a function or arrow body, from its head to the first line that is a bare `}`. */
function body(text: string, head: string): string {
  const at = text.indexOf(head)
  assert.ok(at >= 0, `${head} is gone`)
  const end = text.indexOf('\n}\n', at)
  return text.slice(at, end > at ? end : at + 2000)
}

test('a voice note is named in the recorder\'s language', () => {
  assert.doesNotMatch(voice, /`glosowka-/, 'the file name is a Polish literal again')
  assert.match(voice, /\$\{tr\('glosowka'\)\}-\$\{stamp\}/)
  assert.match(i18n, /'glosowka': 'voice-note'/)
})

test('in a group I am named through the translation', () => {
  const b = body(app, 'const memberName = (pub: string): string => {')
  assert.match(b, /return tr\('Ty'\)/)
  assert.doesNotMatch(b, /return 'Ty'/, 'memberName answers the untranslated word')
})

test('on a phone the group header drops the cluster and the count opens the members', () => {
  const compact = html.slice(html.indexOf('.chat-head .who{min-width:0}'))
  assert.match(compact.slice(0, 400), /\.chat-head #members-cluster\{display:none\}/, 'the cluster is shown on phones again')
  const g = body(app, 'async function activateGroup(')
  assert.match(g, /status\.onclick = \(e: any\) => \{ e\.stopPropagation\(\); openMembersPopFor\(gu, status/)
  // ...and a 1:1 must not inherit it: the count is a status line there.
  assert.match(app, /\$\('peer-status'\)\.classList\.remove\('opens'\); \$\('peer-status'\)\.onclick = null/)
})

test('the packaged app does not call itself a browser where things are kept', () => {
  for (const [shell, web] of [
    ['Lokalnie (to urządzenie)', 'Lokalnie (ta przeglądarka)'],
    ['na tym urządzeniu (zapieczętowany)', 'w przeglądarce (zapieczętowany)'],
  ]) {
    const uses = app.split(`tr('${web}')`).length - 1
    const guarded = app.split(`tr(inAppShell ? '${shell}' : '${web}')`).length - 1
    assert.ok(guarded > 0, `"${web}" has no packaged-app wording`)
    assert.equal(uses, 0, `"${web}" is still used without the inAppShell choice`)
    assert.ok(i18n.includes(`'${shell}':`), `"${shell}" has no English`)
  }
})

test('the body() helper really stops at the end of a function', () => {
  const t = 'function a() {\n  x\n}\nfunction b() {\n  y\n}\n'
  assert.equal(body(t, 'function a('), 'function a() {\n  x')
})
