import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { icon } from '../web/src/icons.ts'

// An icon in this UI is an SVG in currentColor, never a glyph (web/src/icons.ts).
// An emoji is painted by the platform's colour font: on iOS a glossy 3D picture
// beside flat outlines. Content keeps its emoji; the chrome does not.

const HTML = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
const APP = readFileSync(new URL('../web/src/app.ts', import.meta.url), 'utf8')
const EMOJI = /\p{Extended_Pictographic}/u

/** The inner markup of every element that is an icon slot: the round icon
 *  buttons, the composer's clip buttons, the badge icons. */
export function iconSlots(html: string): Array<{ id: string; inner: string }> {
  const out: Array<{ id: string; inner: string }> = []
  for (const m of html.matchAll(/<button class="(?:icon-btn|clip)"[^>]*?id="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)) out.push({ id: m[1], inner: m[2] })
  for (const m of html.matchAll(/<span class="b-ico">([\s\S]*?)<\/span><span class="b-txt">/g)) out.push({ id: 'b-ico', inner: m[1] })
  return out
}
const glyphs = (html: string) => iconSlots(html).filter((s) => EMOJI.test(s.inner.replace(/<svg[\s\S]*?<\/svg>/g, ''))).map((s) => s.id)

test('every icon is an outline in currentColor, the dots a CSS circle', () => {
  for (const n of ['lock', 'laptop', 'warn', 'sync'] as const) {
    const s = icon(n)
    assert.match(s, /^<svg [^>]*stroke="currentColor"[^>]*stroke-width="2"/)
    assert.ok(!EMOJI.test(s), n)
  }
  assert.equal(icon('dot'), '<span class="ico-dot" aria-hidden="true"></span>')
  assert.equal(icon('dot-on'), '<span class="ico-dot on" aria-hidden="true"></span>')
})

test('no icon button or badge in the markup is an emoji', () => {
  const slots = iconSlots(HTML)
  assert.ok(slots.length >= 6, `only ${slots.length} icon slots found - the scanner lost the markup`)
  assert.ok(slots.some((s) => s.id === 'btn-settings') && slots.some((s) => s.id === 'btn-attach'))
  assert.deepEqual(glyphs(HTML), [])
})

test('the scanner finds an emoji put back (negative case)', () => {
  const broken = HTML.replace(/(id="btn-settings"[^>]*>)[\s\S]*?(<\/button>)/, '$1⚙️$2')
  assert.deepEqual(glyphs(broken), ['btn-settings'])
})

test('badges and list markers take an icon name, and the labels lost their emoji', () => {
  for (const m of APP.matchAll(/setBadge\([^,]+, '[^']+', ([^,]+),/g)) assert.match(m[1], /^'(lock|laptop|warn|sync|dot|dot-on)'$/, m[0])
  assert.match(APP, /routeHtml\(ico: Icon/)
  assert.match(APP, /\{ i: icon\('lock', 12\)/)
  // The labels that used to open with a pictograph (store choice, transport,
  // the security heading, pins) - none may come back with one.
  for (const k of ['W HEM —', 'Tylko lokalnie —', 'Jednorazowo —', 'Automatycznie', 'Tylko przez węzeł', 'Tylko bezpośrednio', 'Tylko węzeł', 'Rozmowa zabezpieczona', 'Grupa zabezpieczona', 'Przypięte (']) {
    for (const src of [HTML, APP]) assert.ok(!new RegExp(`\\p{Extended_Pictographic}\\uFE0F? ${k.replace(/[()]/g, '\\$&')}`, 'u').test(src), k)
  }
})
