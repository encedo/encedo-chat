import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { patchManifest, patchActivity, patchSoftInput, PERMISSIONS, OPTIONAL_FEATURES, patchIconBackground, RUNNING_STRING, stringsXml } from '../src-tauri/android/patch.mjs'

/**
 * The real templates, copied from tauri-cli 2.11.4 with its placeholders
 * rendered. They live here so a Tauri template change breaks a test on a laptop
 * rather than an Android build in CI — and so the anchors this patcher depends
 * on are written down where a reader can see them.
 */
const MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />

    <application
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name">
        <activity
            android:name=".MainActivity"
            android:exported="true">
        </activity>
    </application>
</manifest>
`

const ACTIVITY = `package com.onchato.chat

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
`

test('the manifest gains the permissions a foreground service needs', () => {
  const out = patchManifest(MANIFEST)
  for (const p of PERMISSIONS) assert.ok(out.includes(p), `missing ${p}`)
  assert.ok(out.includes('android:name=".OnchatoService"'))
  // The type is the decision: `dataSync` is capped at a few hours a day, which
  // would end a conversation silently in the evening.
  assert.ok(out.includes('android:foregroundServiceType="specialUse"'))
  assert.ok(out.includes('PROPERTY_SPECIAL_USE_FGS_SUBTYPE'))
  // Inside the application element, not beside it.
  assert.ok(out.indexOf('<service') < out.indexOf('</application>'))
  assert.ok(out.indexOf('<service') > out.indexOf('<application'))
})

test('the activity starts the service and gives it back on the way out', () => {
  const out = patchActivity(ACTIVITY)
  assert.ok(out.includes('startForegroundService'))
  assert.ok(out.includes('override fun onDestroy'))
  assert.ok(out.includes('stopService'))
  // Both are asked while a window is on screen: by the time a notification is
  // drawn the app is in the background, where no dialog can be shown, and the
  // microphone is wanted the moment somebody presses record.
  assert.ok(out.includes('POST_NOTIFICATIONS'))
  assert.ok(out.includes('RECORD_AUDIO'))
  assert.ok(out.includes('super.onCreate(savedInstanceState)'))
})

test('the manifest declares BOTH permissions wry asks for on an audio request', () => {
  // The bug this pins (reported from a phone at 0.5.56): the microphone was
  // granted and recording still answered "denied".
  //
  // wry's RustWebChromeClient handles `onPermissionRequest`, and for
  // AUDIO_CAPTURE it launches a request for MODIFY_AUDIO_SETTINGS **and**
  // RECORD_AUDIO together, granting only if every entry comes back true.
  // MODIFY_AUDIO_SETTINGS is a normal permission: undeclared it can never be
  // granted, the AND fails, and the page is refused - while Android's own
  // permission screen shows the microphone as allowed, because it is.
  //
  // The camera path asks for CAMERA alone, which is exactly why scanning
  // worked while recording did not.
  const out = patchManifest(MANIFEST)
  for (const p of ['RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS']) {
    assert.ok(out.includes(`android.permission.${p}`), `the manifest must declare ${p}`)
  }
})

test('patching twice changes nothing the second time', () => {
  const once = patchManifest(MANIFEST)
  assert.equal(patchManifest(once), once)
  const act = patchActivity(ACTIVITY)
  assert.equal(patchActivity(act), act)
})

test('a template that has moved on breaks here, loudly', () => {
  // The whole point: a silent no-op would ship an APK that installs, runs and
  // quietly fails to be reachable in a pocket.
  assert.throws(() => patchManifest('<manifest></manifest>'), /INTERNET permission anchor/)
  assert.throws(() => patchActivity('class MainActivity : TauriActivity() {}'), /onCreate anchor/)
  assert.throws(
    () => patchManifest(MANIFEST.replace('    </application>', '</application>')),
    /no <\/application>/,
  )
})

/**
 * The icon on a phone at 0.4.5 was **Tauri's logo**. Not a missing asset —
 * `src-tauri/icons/android` has every density, adaptive and monochrome — but a
 * generated project that does not take them, so the template's default survives
 * into the APK. Nothing fails and nothing is logged; the only place it shows is
 * a home screen, which is why the patcher copies them now and why the colour
 * behind them is checked here.
 *
 * The adaptive icon draws our foreground over `@color/ic_launcher_background`,
 * and that colour is the template's — left alone, our mark sits on somebody
 * else's backdrop. It is rewritten in place because two definitions of one
 * Android resource is a build error, not a preference.
 */
test('the launcher background is rewritten where the template defines it', () => {
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<resources>',
    '    <color name="ic_launcher_background">#2F2F2F</color>',
    '</resources>',
  ].join('\n')

  const out = patchIconBackground(xml, '#FFFFFF')
  assert.ok(out, 'the colour was there and should have been replaced')
  assert.ok(out!.includes('<color name="ic_launcher_background">#FFFFFF</color>'))
  assert.ok(!out!.includes('#2F2F2F'), 'the template colour should be gone, not duplicated')
  // Exactly one definition, still.
  assert.equal(out!.match(/ic_launcher_background/g)?.length, 1)
})

test('a file that defines no such colour is left alone, so nothing is duplicated', () => {
  const other = '<resources>\n    <color name="something_else">#123456</color>\n</resources>'
  assert.equal(patchIconBackground(other, '#FFFFFF'), null)
})

/**
 * "There is an icon in the status bar all the time, as if a notification were
 * hanging there, and it is empty." Both halves were true, and the empty half is
 * fixed here: a foreground service MUST show a notification — that is Android's
 * rule, not our choice — so the only question is whether it says anything. One
 * with a title and no body reads as a fault. This one explains why the app is
 * running when nobody opened it, in the phone's own language.
 */
test('the service notification has a line to show, in both languages', () => {
  assert.deepEqual(Object.keys(RUNNING_STRING).sort(), ['values', 'values-pl'])
  for (const [dir, text] of Object.entries(RUNNING_STRING)) {
    assert.ok(text.length > 10, `${dir}: "${text}" is not a sentence`)
    const xml = stringsXml(text)
    assert.ok(xml.includes('name="onchato_running"'), `${dir}: the name the Kotlin looks up is missing`)
    assert.ok(xml.startsWith('<?xml'), `${dir}: not a resource file`)
  }
})

test('a string with XML in it is escaped, not injected', () => {
  const xml = stringsXml('tło & <b>pilne</b>')
  assert.ok(xml.includes('tło &amp; &lt;b>pilne&lt;/b>'))
  assert.ok(!xml.includes('<b>'), 'raw markup would break the resource compiler')
})

/**
 * The status-bar icon was tiny next to every other one (reported at 0.5.9),
 * because the service reused `ic_launcher_monochrome`: that layer keeps the
 * adaptive-icon safe zone (glyph ~44% of the canvas, the launcher mask crops
 * 66/108 dp), and the status bar draws a resource full-bleed. The fix is a
 * dedicated `ic_stat_onchato` drawable, and THREE files must agree on it: the
 * PNGs checked into `icons/android/drawable-*`, the Kotlin's `setSmallIcon`,
 * and the message plugin's icon in `tauri.android.conf.json`. Any one of them
 * regressing alone fails silently on a phone — the plugin falls back to the
 * system's ℹ dialog icon, the Kotlin to a build error only if the PNGs are
 * gone too. So this pins all three, and the PNG dimensions (a regenerated
 * icon set that forgets the drawables is the likely way to lose them).
 */
test('the status-bar icon exists at every density and both notification paths name it', () => {
  const root = new URL('../src-tauri/', import.meta.url)
  const densities: Record<string, number> = { mdpi: 24, hdpi: 36, xhdpi: 48, xxhdpi: 72, xxxhdpi: 96 }
  for (const [dpi, px] of Object.entries(densities)) {
    const file = new URL(`icons/android/drawable-${dpi}/ic_stat_onchato.png`, root)
    const bytes = readFileSync(file)
    // PNG IHDR: width and height are big-endian u32 at offsets 16 and 20.
    assert.equal(bytes.readUInt32BE(16), px, `${dpi}: width should be ${px}`)
    assert.equal(bytes.readUInt32BE(20), px, `${dpi}: height should be ${px}`)
  }

  const kt = readFileSync(new URL('android/OnchatoService.kt', root), 'utf8')
  assert.ok(kt.includes('R.drawable.ic_stat_onchato'), 'the service should draw the status-bar icon')
  assert.ok(!kt.includes('setSmallIcon(R.mipmap'), 'a mipmap in the status bar is the bug this fixed')

  // Message notifications (tauri-plugin-notification) name the same drawable
  // on each notification. Never through `plugins.notification` in the config:
  // the plugin's Rust half is `Builder<R, ()>`, so any object there fails its
  // initialisation and the app dies at launch - the 0.5.10 crash the 0.5.20
  // bisect found. Without either, the status bar shows the system's info glyph.
  const conf = JSON.parse(readFileSync(new URL('tauri.android.conf.json', root), 'utf8'))
  assert.equal(conf.plugins?.notification, undefined, 'a notification plugin config kills the app at launch (0.5.10)')
  for (const f of ['tauri.conf.json']) {
    assert.equal(JSON.parse(readFileSync(new URL(f, root), 'utf8')).plugins?.notification, undefined, `${f}: no notification plugin config`)
  }
  const rs = readFileSync(new URL('src/lib.rs', root), 'utf8')
  const mobile = rs.slice(rs.indexOf('mod mobile {'))
  const notify = mobile.slice(mobile.indexOf('fn desk_notify('), mobile.indexOf('fn desk_notify_permission('))
  assert.match(notify, /#\[cfg\(target_os = "android"\)\]\s*let n = n\.icon\("ic_stat_onchato"\);/,
    'a message notification on Android must name the status-bar icon, or it shows the system info glyph')

  // Android creates its own window: the webview belongs to the Activity and
  // Tauri attaches it before `setup` runs. The desktop config says
  // `create: false` so the host can attach `on_download` by hand, and carrying
  // that to Android left the Activity empty — an app that started, ran its
  // service, and showed nothing (2026-09-16, broken since 68eb14b).
  const win = (conf.app?.windows ?? []).find((w) => w.label === 'main')
  assert.ok(win, 'the android config must carry the main window')
  assert.equal(win.create, true, 'Android must let Tauri create the webview itself')
})

test('the camera and the microphone are declared OPTIONAL', () => {
  // Android derives a <uses-feature> from a permission and defaults it to
  // REQUIRED, so declaring CAMERA quietly makes a rear camera mandatory: a
  // device without one installs the package and then filters the activity,
  // which presents as "Activity class does not exist". Both are niceties here —
  // the camera scans a QR code, the microphone records voice notes.
  const xml = patchManifest(MANIFEST)
  for (const f of OPTIONAL_FEATURES) {
    assert.ok(
      xml.includes(`<uses-feature android:name="${f}" android:required="false" />`),
      `${f} must be declared optional, or a device without it cannot run the app`)
  }
})

test('no plugin manifest makes hardware required again', () => {
  // The app's own <uses-feature required="false"> is not the last word: the
  // manifest merger keeps "required" if ANY merged manifest asks for it, and a
  // <uses-feature> with no android:required attribute asks for it. Our vendored
  // barcode scanner declared camera.any that way, so every APK up to 0.8.18
  // required a camera, and Google Play would hide the app from devices with
  // none - while the app's own manifest, the one the test above reads, said
  // optional. Every plugin manifest in the repo must say so explicitly.
  const dir = new URL('../src-tauri/plugins/', import.meta.url)
  const manifests = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('AndroidManifest.xml') && !/(^|\/)(build|\.tauri)\//.test(f))
  assert.ok(manifests.length > 0, 'the plugin manifests were found')
  let features = 0
  for (const f of manifests) {
    const xml = readFileSync(new URL(f, dir), 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    for (const tag of xml.match(/<uses-feature\b[^>]*>/g) ?? []) {
      features++
      assert.match(tag, /android:required="false"/, `${f}: ${tag} would make that hardware REQUIRED for the whole app`)
    }
  }
  assert.ok(features > 0, 'the scanner\'s camera feature was seen, so the check is looking at the right files')
})

/** The active lines of a ProGuard/R8 rules file: comments and blank lines dropped, whitespace folded. */
function proRules(text: string): string {
  return text.split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ')
}

test('the scanner keeps ML Kit\'s registrar constructors through R8', () => {
  // ML Kit builds its registrars by reflection through their no-argument
  // constructors; R8 removed them in release builds, ML Kit ran without its
  // components and the first scan died on a null ("Attempt to read from field
  // 'ef1 db1.a'...", every release up to 0.8.19). The plugin's consumer rules
  // are what reach the app's R8 run.
  const pro = proRules(readFileSync(new URL('../src-tauri/plugins/barcode-scanner/android/consumer-rules.pro', import.meta.url), 'utf8'))
  assert.ok(pro.includes('-keep class * implements com.google.firebase.components.ComponentRegistrar { <init>(); }'),
    'the registrars ComponentDiscovery instantiates lose their constructor to R8')
  assert.ok(pro.includes('-keep class com.google.mlkit.**.*Registrar { <init>(); }'))
  const gradle = readFileSync(new URL('../src-tauri/plugins/barcode-scanner/android/build.gradle.kts', import.meta.url), 'utf8')
  assert.match(gradle, /consumerProguardFiles\("consumer-rules\.pro"\)/, 'the rules file is no longer handed to the app')
})

test('the rules reader ignores a rule that is only in a comment', () => {
  assert.equal(proRules('# -keep class A { <init>(); }\n\n'), '')
  assert.equal(proRules('-keep class A {\n    <init>();\n} # why'), '-keep class A { <init>(); }')
})

test('the keyboard resizes the app instead of sliding it under the status bar', () => {
  // Reported twice (2026-09-25, 2026-09-26): with the keyboard up the whole
  // window was panned and the header disappeared under the status bar. The
  // template sets no mode, so Android chose PAN.
  assert.ok(!MANIFEST.includes('windowSoftInputMode'), 'the template itself sets no mode')
  const out = patchManifest(MANIFEST)
  const act = out.slice(out.indexOf('<activity'), out.indexOf('</activity>'))
  assert.ok(act.includes('android:windowSoftInputMode="adjustResize"'), 'the activity asks to be resized')
  assert.equal(patchSoftInput(out), out, 'patching twice changes nothing')
  assert.equal(out.split('windowSoftInputMode').length, 2, 'set exactly once')
  // Under edge-to-edge the system reports the keyboard as an inset instead of
  // resizing, so the activity must take it as padding - after the content
  // view exists, i.e. after super.onCreate.
  const kt = patchActivity(ACTIVITY)
  assert.ok(!ACTIVITY.includes('WindowInsetsCompat.Type.ime()'))
  assert.ok(kt.includes('WindowInsetsCompat.Type.ime()'))
  assert.ok(kt.includes('v.setPadding(0, 0, 0, ime)'))
  assert.ok(kt.indexOf('setOnApplyWindowInsetsListener') > kt.indexOf('super.onCreate(savedInstanceState)'))
})
