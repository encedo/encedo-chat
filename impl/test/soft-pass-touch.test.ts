/**
 * The profile password field on a touch screen (TestFlight, iPhone, 2026-12-10).
 *
 * The field is read-only until touched, so a password manager does not fill
 * another profile's password by itself. Signing in, the app used to FOCUS that
 * read-only field. iOS opens the keyboard only for a focus a touch gives: the
 * touch then unlocked a field that already had focus, and no keyboard came -
 * nothing could be typed, only pasted, and the password manager's suggestions
 * (which ride the keyboard) never showed.
 *
 * A keyboard is a device fact no harness here can see, so the two halves of
 * the fix are pinned at the source.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const app = readFileSync(new URL('../web/src/app.ts', import.meta.url), 'utf8')

function body(text: string, head: string): string {
  const at = text.indexOf(head)
  assert.ok(at >= 0, `${head} is gone`)
  const end = text.indexOf('\n}\n', at)
  return text.slice(at, end > at ? end : at + 2000)
}

test('signing in on a touch screen does not focus the read-only password field', () => {
  const open = body(app, 'function openSoftModal(')
  const guard = open.indexOf('if (!creating && start && touchFirst()) return')
  const focus = open.indexOf(".focus()")
  assert.ok(guard >= 0, 'the touch guard is gone')
  assert.ok(focus > guard, 'the focus runs before the touch guard')
  assert.match(app, /function touchFirst\(\): boolean \{ return matchMedia\('\(pointer:coarse\)'\)\.matches \}/)
})

test('a touch on the read-only field that already holds focus lets go of it first', () => {
  const at = app.indexOf("for (const ev of ['pointerdown', 'keydown']) $('soft-pass').addEventListener(ev,")
  assert.ok(at >= 0, 'the unlock listener is gone')
  const h = app.slice(at, app.indexOf('\n})\n', at))
  const blur = h.indexOf("f.readOnly && document.activeElement === f) f.blur()")
  const unlock = h.indexOf('f.readOnly = false')
  assert.ok(blur >= 0, 'the blur before unlocking is gone')
  assert.ok(unlock > blur, 'the field is unlocked before the focus is let go')
})

test('the import path does not focus the password field on a touch screen either', () => {
  assert.match(app, /if \(!touchFirst\(\)\) \(\$\('soft-pass'\) as HTMLInputElement\)\.focus\(\)/)
  assert.doesNotMatch(app, /\n\s*;\(\$\('soft-pass'\) as HTMLInputElement\)\.focus\(\)\n\s*toast\(tr\('Przeniesiono/)
})
