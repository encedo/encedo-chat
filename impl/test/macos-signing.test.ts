/**
 * A Developer ID build runs under the Hardened Runtime, which grants the
 * microphone only to a binary that claims `com.apple.security.device.audio-input`.
 * Without it macOS gives no capture and no consent dialog, and the voice-note
 * button never appears - while every build stays green. Three links must hold:
 * the config names the entitlements file, the file claims the microphone, and
 * the CI leg that signs reads the entitlement back out of the signed app.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'

const here = (p: string) => new URL(p, import.meta.url)
const conf = JSON.parse(readFileSync(here('../src-tauri/tauri.conf.json'), 'utf8'))
const workflow = readFileSync(here('../../.github/workflows/desktop.yml'), 'utf8')
const MIC = 'com.apple.security.device.audio-input'

/** The plist with its comments removed, so a key named only in prose does not count. */
function plistKeys(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '')
}

test('the macOS bundle names an entitlements file that exists', () => {
  const rel = conf.bundle?.macOS?.entitlements
  assert.equal(typeof rel, 'string', 'bundle.macOS.entitlements is gone from tauri.conf.json')
  assert.ok(existsSync(here('../src-tauri/' + rel)), `${rel} does not exist next to tauri.conf.json`)
})

test('the entitlements claim the microphone and are not sandboxed', () => {
  const xml = plistKeys(readFileSync(here('../src-tauri/' + conf.bundle.macOS.entitlements), 'utf8'))
  assert.match(xml, new RegExp(`<key>${MIC.replace(/\./g, '\\.')}</key>\\s*<true/>`), 'no microphone entitlement')
  assert.doesNotMatch(xml, /com\.apple\.security\.app-sandbox/, 'the Developer ID build is not the App Store one')
})

test('the plist-comment filter really removes a key named only in a comment', () => {
  assert.doesNotMatch(plistKeys(`<!-- <key>${MIC}</key><true/> --><dict/>`), /audio-input/)
  assert.match(plistKeys(`<!-- x --><key>${MIC}</key><true/>`), /audio-input/)
})

test('the signing leg reads the entitlement back from the signed app', () => {
  const step = workflow.indexOf('- name: The signed macOS bundle carries what it must')
  assert.ok(step > 0, 'the verification step is gone from desktop.yml')
  const body = workflow.slice(step, workflow.indexOf('\n      - ', step + 10))
  // The name also appears in the step's error text, so look for the grep itself.
  assert.match(body, /codesign -d --entitlements [^\n]*\| grep -q '?com\.apple\.security\.device\.audio-input/,
    'the step no longer greps the signed entitlements for the microphone')
  assert.match(body, /stapler validate/, 'the step no longer checks the notarization ticket')
})

test('signing turns on by a variable and APPLE_* reach Tauri only through that step', () => {
  const setup = workflow.indexOf('- name: Apple signing and notarization')
  assert.ok(setup > 0, 'the setup step is gone')
  const head = workflow.slice(setup, setup + 200)
  assert.match(head, /if: runner\.os == 'macOS' && vars\.APPLE_SIGNING_IDENTITY != ''/)
  // An APPLE_SIGNING_IDENTITY in the action's env would reach every leg, empty
  // on an unconfigured repository - and Tauri tries to sign with an empty one.
  const action = workflow.indexOf('- uses: tauri-apps/tauri-action@v0')
  const actionBody = workflow.slice(action, workflow.indexOf('\n      - ', action + 10))
  assert.doesNotMatch(actionBody, /APPLE_/, 'APPLE_* set on the action itself')
})

// ---- Touch ID: the keychain entitlements and the profile that allows them ----
// Restricted entitlements without a profile that authorises every value are
// not a missing feature: AMFI kills the signed app at launch. Nothing in the
// build would fail, so pin the pair here.

/** The plist inside the CMS envelope: Apple signs it but does not encrypt it. */
function profilePlist(): string {
  const files = conf.bundle?.macOS?.files ?? {}
  const src = files['embedded.provisionprofile']
  assert.equal(typeof src, 'string', 'bundle.macOS.files no longer embeds Contents/embedded.provisionprofile')
  const raw = readFileSync(here('../src-tauri/' + src)).toString('latin1')
  const a = raw.indexOf('<?xml'), b = raw.indexOf('</plist>')
  assert.ok(a >= 0 && b > a, `${src} holds no plist`)
  return raw.slice(a, b + 8)
}
const str = (xml: string, k: string) => new RegExp(`<key>${k.replace(/\./g, '\\.')}</key>\\s*<string>([^<]*)</string>`).exec(xml)?.[1]
const arr = (xml: string, k: string) => [...(new RegExp(`<key>${k.replace(/\./g, '\\.')}</key>\\s*<array>([\\s\\S]*?)</array>`).exec(xml)?.[1] ?? '')
  .matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])
const glob = (pat: string) => new RegExp('^' + pat.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')

test('the keychain entitlements travel with a Developer ID profile that authorises every one of them', () => {
  const ent = plistKeys(readFileSync(here('../src-tauri/' + conf.bundle.macOS.entitlements), 'utf8'))
  const prof = profilePlist()
  const pent = /<key>Entitlements<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(prof)?.[1] ?? ''
  assert.ok(pent, 'the profile has no Entitlements')
  assert.equal(str(ent, 'com.apple.application-identifier'), `KNVMQ774NU.${conf.identifier}`, 'the app id is the bundle identifier under the team')
  for (const k of ['com.apple.application-identifier', 'com.apple.developer.team-identifier']) {
    assert.equal(str(ent, k), str(pent, k), `${k} differs from the profile's`)
  }
  const groups = arr(ent, 'keychain-access-groups'), allowed = arr(pent, 'keychain-access-groups')
  assert.ok(groups.length > 0, 'no keychain group: the Touch ID unlock would be refused')
  for (const g of groups) assert.ok(allowed.some((p) => glob(p).test(g)), `keychain group ${g} is not in the profile (${allowed})`)
  // A Developer ID profile, for macOS, not expired.
  assert.match(prof, /<key>Platform<\/key>\s*<array>\s*<string>OSX<\/string>/)
  assert.match(prof, /<key>ProvisionsAllDevices<\/key>\s*<true\/>/)
  const exp = /<key>ExpirationDate<\/key>\s*<date>([^<]+)<\/date>/.exec(prof)?.[1]
  assert.ok(exp && Date.parse(exp) > Date.now(), `the profile expired (${exp})`)
})

test('the profile check catches a group or an app id the profile does not cover', () => {
  assert.ok(glob('KNVMQ774NU.*').test('KNVMQ774NU.com.onchato.chat'))
  assert.ok(!glob('KNVMQ774NU.*').test('ABCDE12345.com.onchato.chat'))
  assert.ok(!glob('KNVMQ774NU.com.onchato.chat').test('KNVMQ774NU.com.onchato.chatX'))
})

test('the signing leg proves the profile matches and that the signed app starts', () => {
  const step = workflow.indexOf('- name: The signed macOS bundle carries what it must')
  const body = workflow.slice(step, workflow.indexOf('\n      - ', step + 10))
  assert.match(body, /Contents\/embedded\.provisionprofile/)
  assert.match(body, /if leaf not in prof\.get\('DeveloperCertificates', \[\]\)/)
  assert.match(body, /kill -0 "\$pid"/, 'the launch check is gone')
})
