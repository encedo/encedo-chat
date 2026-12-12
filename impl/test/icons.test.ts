import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { icon } from '../web/src/icons.ts'

// The UI is flat (the user's rule, 2026-12-12): an emoji appears only in the
// reactions and in what people write. An icon is an SVG in currentColor
// (web/src/icons.ts); an emoji is painted by the platform's colour font - on
// iOS a glossy 3D picture beside flat outlines.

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

/** Pictographs in the UI's code, comments and the reaction set aside. */
export function pictographs(name: string, src: string): string[] {
  const out: string[] = []
  // The one place emoji belong: the reactions a person picks.
  const body = src.replace(/const QUICK_EMOJI = \[[\s\S]*?\]/, '')
  let inBlock = false
  body.split('\n').forEach((l, i) => {
    const t = l.trim()
    if (inBlock) { if (t.includes('*/') || t.includes('-->')) inBlock = false; return }
    if (t.startsWith('/*') || t.startsWith('<!--')) { inBlock = !(t.includes('*/') || t.includes('-->')); return }
    if (t.startsWith('//') || t.startsWith('*')) return
    const code = l.replace(/\/\/ .*$/, '').replace(/<!--.*?-->/g, '')
    if (EMOJI.test(code)) out.push(`${name}:${i + 1}: ${t.slice(0, 80)}`)
  })
  return out
}

test('no emoji anywhere in the UI but the reaction set', () => {
  const dir = new URL('../web/src/', import.meta.url)
  const found = [
    ...pictographs('index.html', HTML),
    ...readdirSync(dir).filter((f) => f.endsWith('.ts')).flatMap((f) => pictographs(f, readFileSync(new URL(f, dir), 'utf8'))),
  ]
  assert.deepEqual(found, [])
  assert.match(APP, /const QUICK_EMOJI = \[\s*'\u{1F44D}'/u, 'the reaction set is still where the scan expects it')
})

test('the whole-UI scan finds a pictograph put back (negative case)', () => {
  assert.equal(pictographs('x.ts', "toast(tr('\u26A0\uFE0F Uwaga'))").length, 1)
  assert.equal(pictographs('x.ts', "// a comment \u{1F44B} is fine\nconst QUICK_EMOJI = ['\u{1F44D}']").length, 0)
})
