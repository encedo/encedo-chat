/**
 * The iOS leg of a release (desktop.yml, job `ios-testflight`). Every check
 * here is a way the job could stay green and still ship something App Store
 * Connect refuses, or something nobody chose: the generated project without
 * our patch (Tauri's logo, no privacy manifest, an iPad target), a signing key
 * outside the reviewer gate, or a manual dry run that spends a version number
 * on an upload. The same file holds the desktop bundle job, which follows the
 * same rule: the `release` environment, and every signing step, on a tag only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const workflow = readFileSync(new URL('../../.github/workflows/desktop.yml', import.meta.url), 'utf8')

/** One job's text: from its key to the next job key at the same indent. */
function job(yml: string, name: string): string | undefined {
  const start = yml.search(new RegExp(`^  ${name}:\\n`, 'm'))
  if (start < 0) return undefined
  const rest = yml.slice(start + 1)
  const next = rest.search(/^  [A-Za-z0-9_-]+:\n/m)
  return next < 0 ? yml.slice(start) : yml.slice(start, start + 1 + next)
}

/** One step's text inside a job, by its name. */
function step(body: string, name: string): string | undefined {
  const at = body.indexOf(`- name: ${name}`)
  if (at < 0) return undefined
  const next = body.indexOf('\n      - ', at + 10)
  return next < 0 ? body.slice(at) : body.slice(at, next)
}

const ios = job(workflow, 'ios-testflight') ?? ''
const bundle = job(workflow, 'bundle') ?? ''
const TAG = "startsWith(github.ref, 'refs/tags/v')"
/** `release` on a version tag, no environment on any other ref. */
const ENV_ON_TAG = /^    environment: \$\{\{ startsWith\(github\.ref, 'refs\/tags\/v'\) && 'release' \|\| '' \}\}$/m

test('the job reader finds a job and stops at the next one', () => {
  const yml = 'jobs:\n  a:\n    runs-on: x\n  b:\n    runs-on: y\n'
  assert.equal(job(yml, 'a'), '  a:\n    runs-on: x\n')
  assert.equal(job(yml, 'b'), '  b:\n    runs-on: y\n')
  assert.equal(job(yml, 'c'), undefined)
})

test('the iOS job exists, waits for the release gate and sits behind the release environment', () => {
  assert.ok(ios, 'job ios-testflight is gone from desktop.yml')
  assert.match(ios, /^    needs: gate$/m)
  assert.match(ios, /needs\.gate\.result == 'success'/, 'a red gate must not build')
  assert.match(ios, ENV_ON_TAG, 'signing keys outside the reviewer gate, or a manual run refused by its ref policy')
  assert.match(ios, /^    runs-on: xcode-27$/m, 'App Store Connect wants the iOS 27 SDK; macos-latest has Xcode 26 only')
})

test('the project is patched after it is generated and before it is built', () => {
  const gen = step(ios, 'Generate the Xcode project and patch it') ?? ''
  const init = gen.indexOf('tauri -- ios init')
  const patch = gen.indexOf('node src-tauri/ios/patch.mjs src-tauri/gen/apple')
  assert.ok(init > 0 && patch > init, 'patch.mjs must run after ios init')
  assert.ok(ios.indexOf('ios build') > ios.indexOf('patch.mjs'), 'the build must come after the patch')
  assert.match(ios, /components: llvm-tools/, 'swift-rs needs llvm-objcopy or the release link fails')
})

test('the built app is read back for what App Store Connect has refused before', () => {
  const check = step(ios, 'The app carries what it must') ?? ''
  assert.match(check, /ITSAppUsesNonExemptEncryption raw "\$PL"\)" = "false"/)
  assert.match(check, /UIDeviceFamily json -o - "\$PL"\)" = "\[1\]"/)
  assert.match(check, /PrivacyInfo\.xcprivacy/)
  assert.match(check, /codesign --verify --deep --strict/)
  // The ring (SPEC 7.6): the alert's strings, and push allowed by the signature.
  assert.match(check, /for l in en pl; do[\s\S]*Localizable\.strings[\s\S]*"ring\.body"/)
  assert.match(check, /codesign -d --entitlements - --xml "\$APP"[^\n]*aps-environment raw - \| grep -qx production/)
})

test('a manual run switches signing off after patch.mjs, and only then', () => {
  const gen = step(ios, 'Generate the Xcode project and patch it') ?? ''
  const off = gen.indexOf('CODE_SIGNING_ALLOWED: NO')
  assert.ok(off > gen.indexOf('patch.mjs'), 'the unsigned switch comes after the patch')
  assert.match(gen.slice(gen.indexOf('patch.mjs'), off), /if \[ "\$SIGNED" != true \]; then/, 'the switch is not guarded by SIGNED')
  assert.match(ios, /^      SIGNED: \$\{\{ startsWith\(github\.ref, 'refs\/tags\/v'\) \}\}$/m)
  const build = step(ios, 'Build (signed on a tag)') ?? ''
  assert.match(build, /if \[ "\$SIGNED" = true \]; then exit "\$rc"; fi/, 'a failed signed build must fail the job')
  // An empty IOS_CERTIFICATE is still an order to Tauri; a run step is bash -e.
  assert.doesNotMatch(build, /^ +IOS_CERTIFICATE: \$\{\{/m, 'the signing variables reach Tauri on every run')
  assert.match(build, /if \[ "\$SIGNED" = true \]; then\n +export IOS_CERTIFICATE=/)
  assert.match(build, /set \+e/)
})

test('desktop bundles: release and every signing step on a tag only, unsigned overlay otherwise', () => {
  assert.ok(bundle, 'job bundle is gone')
  assert.match(bundle, ENV_ON_TAG)
  for (const name of ['Sign in to Azure', 'The signing tool Tauri will call', 'What the signing tool actually said',
    'Apple signing and notarization', 'The signed macOS bundle carries what it must']) {
    const body = step(bundle, name)
    assert.ok(body, `step "${name}" is gone`)
    assert.ok(body.split('\n')[1].includes(TAG), `step "${name}" can run without a tag`)
  }
  assert.match(bundle, /'--config src-tauri\/tauri\.sign\.conf\.json'/)
  assert.ok(bundle.includes(`!${TAG} && '--config src-tauri/tauri.unsigned.conf.json'`), 'a manual run would ask for updater artifacts it cannot sign')
  assert.match(step(bundle, 'Unsigned run - no updater artifacts') ?? '', /"createUpdaterArtifacts":false/)
})

test('only a version tag uploads; a manual run builds and spends no version', () => {
  const upload = step(ios, 'Upload to TestFlight') ?? ''
  assert.match(upload, /^\s+if: startsWith\(github\.ref, 'refs\/tags\/v'\)$/m)
  assert.match(upload, /xcrun altool --upload-app/)
  assert.equal(ios.split('altool').length - 1, 1, 'altool appears outside the guarded step')
})

test('the environment rule refuses a fixed environment and an inverted one', () => {
  assert.doesNotMatch('    environment: release\n', ENV_ON_TAG)
  assert.doesNotMatch("    environment: ${{ startsWith(github.ref, 'refs/tags/v') && '' || 'release' }}\n", ENV_ON_TAG)
})

test('the step reader does not mistake a missing step for an empty one', () => {
  assert.equal(step('      - name: A\n        run: x\n', 'B'), undefined)
  const noGuard = '      - name: Upload to TestFlight\n        run: xcrun altool --upload-app\n'
  assert.doesNotMatch(step(noGuard, 'Upload to TestFlight') ?? '', /if: startsWith/)
})
