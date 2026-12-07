/**
 * 16 KB memory pages (Google Play refused versionCode 8017 for them, 2026-12-07).
 * What keeps the Android build right: NDK r28 pinned in ONE place, the explicit
 * linker flag for the Rust core, the 16 KB zip alignment of the sideload APK, and
 * scripts/check-16k.sh run on every bundle CI builds.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const wf = read('../../.github/workflows/android.yml')
const cargo = read('../src-tauri/.cargo/config.toml')

test('the Rust core links for 16 KB pages on Android, and only there', () => {
  assert.match(cargo, /\[target\.aarch64-linux-android\]\s*\nrustflags = \["-C", "link-arg=-Wl,-z,max-page-size=16384"\]/)
  assert.doesNotMatch(cargo, /\[build\]|\[target\.x86_64|\[target\.wasm/, 'desktop and wasm builds are not touched')
})

test('CI builds with the NDK it installs - r28 - named once', () => {
  const v = wf.match(/NDK_VERSION: '(\d+)\.[\d.]+'/)
  assert.ok(v, 'NDK_VERSION is set')
  assert.ok(Number(v![1]) >= 28, 'r28 or later: 16 KB alignment by default')
  assert.match(wf, /ndk;\$\{\{ env\.NDK_VERSION \}\}/, 'the installed package is that version')
  assert.match(wf, /NDK_HOME=\$ANDROID_HOME\/ndk\/\$NDK_VERSION/, 'and Tauri builds with that one, not the first glob match')
  assert.doesNotMatch(wf, /ndk\/\* \| head -1/, 'the old glob that picked a preinstalled NDK is gone')
})

test('the sideload APK is zip-aligned for 16 KB pages, and every bundle is checked', () => {
  assert.match(wf, /zipalign" -f -P 16 4/)
  assert.match(wf, /scripts\/check-16k\.sh "\$f"/)
})
