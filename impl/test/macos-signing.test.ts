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
