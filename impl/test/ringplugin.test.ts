/**
 * The ring's native wiring (src-tauri/plugins/onchato-ring), checked the way
 * bioplugin.test.ts checks the unlock key: every link fails only at runtime on
 * a phone, where no test reaches.
 *
 *   web/src/ringhost.ts  invoke('plugin:onchato-ring|<cmd>')
 *   capabilities/ring.json  allow-<cmd>
 *   plugins/onchato-ring/build.rs  COMMANDS
 *   RingPlugin.kt  @Command fun <cmd>
 *   src/lib.rs (mobile)  .plugin(tauri_plugin_onchato_ring::init())
 *
 * And the two promises the design rests on: with the ring off the app does not
 * start Firebase (WAKE-PLAN.md), and the phone opens a note exactly as
 * lib/ring.ts seals it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const read = (...p: string[]) => readFileSync(join(root, ...p), 'utf8')
const PLUGIN = ['src-tauri', 'plugins', 'onchato-ring']
const JAVA = [...PLUGIN, 'android', 'src', 'main', 'java']

test('every command the page sends exists in build.rs and the Kotlin plugin, and is allowed', () => {
  const sent = new Set([...read('web', 'src', 'ringhost.ts').matchAll(/plugin:onchato-ring\|([a-z_]+)/g)].map((m) => m[1]))
  assert.deepEqual([...sent].sort(), ['disable', 'enable', 'forget', 'keys', 'log', 'rings', 'status'])
  const m = read(...PLUGIN, 'build.rs').match(/COMMANDS: &\[&str\] = &\[([^\]]*)\]/)
  const have = new Set([...m![1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]))
  const kt = new Set([...read(...JAVA, 'RingPlugin.kt').matchAll(/@Command\s+fun\s+([a-zA-Z_]+)\s*\(/g)].map((x) => x[1]))
  const cap = JSON.parse(read('src-tauri', 'capabilities', 'ring.json'))
  const ok = new Set(cap.permissions.map((p: string) => {
    assert.ok(p.startsWith('onchato-ring:allow-'), `ring.json grants ${p}`)
    return p.slice('onchato-ring:allow-'.length).replace(/-/g, '_')
  }))
  for (const c of sent) {
    assert.ok(have.has(c), `ringhost.ts invokes "${c}", which build.rs does not declare`)
    assert.ok(kt.has(c), `ringhost.ts invokes "${c}", which RingPlugin.kt has no @Command for`)
    assert.ok(ok.has(c), `"${c}" is invoked but not allowed in capabilities/ring.json`)
  }
  for (const c of ok) assert.ok(have.has(c as string), `ring.json allows "${c}", which the plugin does not have`)
  assert.deepEqual(cap.platforms, ['android', 'iOS'], 'phones only: a desktop is never rung')
})

test('the plugin is linked and registered on the phones only, with the Kotlin class it names', () => {
  const cargo = read('src-tauri', 'Cargo.toml')
  const sections = cargo.split(/^(?=\[)/m).filter((sec) => sec.includes('tauri-plugin-onchato-ring'))
  assert.deepEqual(sections.map((sec) => sec.split('\n')[0]), [`[target.'cfg(any(target_os = "android", target_os = "ios"))'.dependencies]`])
  const lib = read('src-tauri', 'src', 'lib.rs')
  assert.equal([...lib.matchAll(/tauri_plugin_onchato_ring::init\(\)/g)].length, 1)
  const rs = read(...PLUGIN, 'src', 'lib.rs')
  const kt = read(...JAVA, 'RingPlugin.kt')
  const pkg = kt.match(/^package ([\w.]+)/m)?.[1]
  assert.ok(rs.includes(`"${pkg}"`), `lib.rs registers a package other than the Kotlin one (${pkg})`)
  assert.ok(rs.includes('"RingPlugin"') && /class RingPlugin\b/.test(kt))
})

test('with the ring off nothing starts Firebase: its provider is removed, auto-init is off, ours checks the switch', () => {
  const man = read(...PLUGIN, 'android', 'src', 'main', 'AndroidManifest.xml')
  assert.match(man, /com\.google\.firebase\.provider\.FirebaseInitProvider"[\s\S]*?tools:node="remove"/)
  assert.match(man, /firebase_messaging_auto_init_enabled" android:value="false"/)
  assert.match(man, /RingInitProvider/)
  const gradle = read(...PLUGIN, 'android', 'build.gradle.kts')
  assert.doesNotMatch(gradle, /id\("com\.google\.gms\.google-services"\)|"com\.google\.firebase:firebase-analytics/, 'no google-services plugin, no Analytics')
  const core = read(...JAVA, 'RingCore.kt')
  // start() must refuse before it touches FirebaseApp.
  const start = core.slice(core.indexOf('fun start('))
  assert.ok(start.indexOf('if (!isOn(ctx)) return null') < start.indexOf('FirebaseApp.'), 'start() checks the switch first')
  const svc = read(...JAVA, 'RingMessagingService.kt')
  assert.match(svc, /if \(!RingCore\.isOn\(this\)\) return/)
})

test('the phone opens the note as lib/ring.ts seals it: same AAD, layout and window', async () => {
  const { NOTE_AAD, NOTE_LEN, NOTE_MAX_AGE_MS } = await import('../lib/ring.ts')
  const core = read(...JAVA, 'RingCore.kt')
  assert.ok(core.includes(`NOTE_AAD = "${NOTE_AAD}"`))
  assert.ok(core.includes(`NOTE_LEN = 12 + 8 + 16`) && NOTE_LEN === 36)
  assert.ok(core.includes(`MAX_AGE_MS = ${NOTE_MAX_AGE_MS.toLocaleString('en').replace(/,/g, '_')}L`))
  assert.match(core, /GCMParameterSpec\(128, note, 0, 12\)/)
  assert.match(core, /ByteBuffer\.wrap\(c\.doFinal\(note, 12, note\.size - 12\)\)\.long/, 'big-endian u64 ms, as sealNote writes it')
})

test('the notification says the same words whoever rang, in both languages', () => {
  const en = read(...PLUGIN, 'android', 'src', 'main', 'res', 'values', 'strings.xml')
  const pl = read(...PLUGIN, 'android', 'src', 'main', 'res', 'values-pl', 'strings.xml')
  assert.match(en, /onchato_ring_body">Someone is ringing</)
  assert.match(pl, /onchato_ring_body">Ktoś dzwoni</)
  const core = read(...JAVA, 'RingCore.kt')
  const show = core.slice(core.indexOf('fun showRing('))
  assert.doesNotMatch(show.slice(0, show.indexOf('\n    }\n')), /slot|\bindex\b|contact|allKeys/i, 'nothing about which key opened the note reaches the banner')
})
