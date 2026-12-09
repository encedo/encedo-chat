/**
 * The iOS leg of a release (desktop.yml, job `ios-testflight`). Every check
 * here is a way the job could stay green and still ship something App Store
 * Connect refuses, or something nobody chose: the generated project without
 * our patch (Tauri's logo, no privacy manifest, an iPad target), a signing key
 * outside the reviewer gate, or a manual dry run that spends a version number
 * on an upload.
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
  assert.match(ios, /^    environment: release$/m, 'signing keys outside the reviewer gate')
  assert.match(ios, /^    runs-on: macos-/m)
})

test('the project is patched after it is generated and before it is built', () => {
  const gen = step(ios, 'Generate the Xcode project and patch it') ?? ''
  const init = gen.indexOf('tauri -- ios init')
  const patch = gen.indexOf('node src-tauri/ios/patch.mjs src-tauri/gen/apple')
  assert.ok(init > 0 && patch > init, 'patch.mjs must run after ios init')
  assert.ok(ios.indexOf('ios build') > ios.indexOf('patch.mjs'), 'the build must come after the patch')
  assert.match(ios, /components: llvm-tools/, 'swift-rs needs llvm-objcopy or the release link fails')
})

test('the signed IPA is read back for what App Store Connect has refused before', () => {
  const check = step(ios, 'The IPA carries what it must') ?? ''
  assert.match(check, /ITSAppUsesNonExemptEncryption raw "\$PL"\)" = "false"/)
  assert.match(check, /UIDeviceFamily json -o - "\$PL"\)" = "\[1\]"/)
  assert.match(check, /PrivacyInfo\.xcprivacy/)
  assert.match(check, /codesign --verify --deep --strict/)
})

test('only a version tag uploads; a manual run builds and spends no version', () => {
  const upload = step(ios, 'Upload to TestFlight') ?? ''
  assert.match(upload, /^\s+if: startsWith\(github\.ref, 'refs\/tags\/v'\)$/m)
  assert.match(upload, /xcrun altool --upload-app/)
  assert.equal(ios.split('altool').length - 1, 1, 'altool appears outside the guarded step')
})

test('the step reader does not mistake a missing step for an empty one', () => {
  assert.equal(step('      - name: A\n        run: x\n', 'B'), undefined)
  const noGuard = '      - name: Upload to TestFlight\n        run: xcrun altool --upload-app\n'
  assert.doesNotMatch(step(noGuard, 'Upload to TestFlight') ?? '', /if: startsWith/)
})
