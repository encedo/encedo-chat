/**
 * An outward link in a packaged shell goes to the system browser, on the
 * phones too. The webview turns `target="_blank"` into a new-window request
 * nobody handles, so without the click catcher in web/src/app.ts the link
 * dies silently. The phones were once excluded from it, and "Open" in a
 * message link's warning did nothing on Android until 0.8.13 (2026-11-18).
 * The reverse bug: the catcher runs in the capture phase, so it also took the
 * arrow beside a URL in a message and opened the page BEFORE the arrow's
 * warning showed - every packaged shell until 0.8.22 (2026-12-11).
 * Source checks: no browser test runs inside a packaged shell.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { shellTakesLink } from '../web/src/desktop.ts'

const app = readFileSync(new URL('../web/src/app.ts', import.meta.url), 'utf8')
const lib = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8')

/** The capture-phase click catcher for `a[target="_blank"]`, up to its `}, true)`. */
function catcher(src: string): string {
  const start = src.indexOf("if (isDesktopShell()) document.addEventListener('click'")
  assert.ok(start >= 0, 'the outward-link click catcher is gone')
  const end = src.indexOf('}, true)', start)
  assert.ok(end > start)
  return src.slice(start, end)
}

test('the outward-link catcher hands every http(s) target=_blank anchor to the host', () => {
  const c = catcher(app)
  assert.match(c, /a\[target="_blank"\]/)
  assert.match(c, /shellTakesLink\(a\)/)
  assert.match(c, /openExternal\(a\.href\)/)
  assert.match(c, /e\.preventDefault\(\)/)
})

test('the catcher does not leave the phones out', () => {
  assert.doesNotMatch(catcher(app), /isMobileShell/, 'a phone would drop the click: "Open" does nothing')
})

test('the phone shell registers desk_open_url, so the catcher has someone to ask', () => {
  const mobile = lib.slice(lib.indexOf('mod mobile {'))
  const handler = mobile.slice(mobile.indexOf('generate_handler!['))
  assert.match(handler.slice(0, handler.indexOf(']')), /\bdesk_open_url\b/)
  assert.match(mobile, /fn desk_open_url\(app: AppHandle, url: String\)/)
})

const anchor = (href: string, dataset: Record<string, string> = {}) => ({ href, dataset: dataset as DOMStringMap })

test('the catcher takes a plain outward link, and nothing that is not http(s)', () => {
  assert.equal(shellTakesLink(anchor('https://crt.sh/?id=1')), true)
  assert.equal(shellTakesLink(anchor('http://example.com/')), true)
  assert.equal(shellTakesLink(anchor('mailto:a@b.c')), false)
  assert.equal(shellTakesLink(anchor('')), false)
  assert.equal(shellTakesLink(null), false)
})

test('the catcher leaves an invite and a message link arrow to their own listeners', () => {
  assert.equal(shellTakesLink(anchor('https://app.onchato.com/#i=x', { invite: '1' })), false)
  // The arrow asks first. The catcher runs in the capture phase, BEFORE the
  // arrow's listener: taking it opened the page and left the warning behind.
  assert.equal(shellTakesLink(anchor('https://crt.sh/?id=1', { ask: '1' })), false)
})

/** The block that builds a message link's arrow, from its anchor to the next `into.appendChild(a)` after the warning. */
function arrow(src: string): string {
  const start = src.indexOf("a.className = 'lnk'")
  assert.ok(start >= 0, 'the message link arrow is gone')
  const ask = src.indexOf("tr('Otworzyć link?')", start)
  assert.ok(ask > start)
  return src.slice(start, src.indexOf('into.appendChild(a)', ask))
}

test('a message link arrow is marked to be asked about, and a muted warning opens through the host', () => {
  const a = arrow(app)
  assert.match(a, /a\.dataset\.ask = '1'/, 'unmarked, the shell opens the page before the warning')
  const muted = a.slice(a.indexOf('if (linkWarnMuted)'), a.indexOf('e.preventDefault()\n      const warn'))
  assert.match(muted, /isDesktopShell\(\)/)
  assert.match(muted, /openExternal\(l\.href\)/, 'muted, a shell drops the click: no new-window handler')
})
