/**
 * scripts/play-keystore.sh with a throwaway keystore made here by keytool:
 * the pinned certificate is what makes it refuse a key that is not ours.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const SCRIPT = new URL('../../scripts/play-keystore.sh', import.meta.url).pathname
const hasJava = spawnSync('keytool', ['-help']).status !== null && spawnSync('jarsigner', ['-help']).status !== null
const dir = mkdtempSync(join(tmpdir(), 'play-ks-'))
const KS = join(dir, 'k.jks')
let PIN = ''
if (hasJava) {
  execFileSync('keytool', ['-genkeypair', '-keystore', KS, '-storepass', 'pw123456', '-keypass', 'pw123456', '-alias', 'upload',
    '-keyalg', 'RSA', '-keysize', '2048', '-validity', '2', '-dname', 'CN=test'], { stdio: 'ignore' })
  PIN = execFileSync('keytool', ['-list', '-v', '-keystore', KS, '-storepass', 'pw123456', '-alias', 'upload'], { encoding: 'utf8' })
    .match(/SHA256: (\S+)/)![1]
}
const run = (args: string[], env: Record<string, string>) => spawnSync('bash', [SCRIPT, ...args], {
  env: { PATH: process.env.PATH!, RUNNER_TEMP: dir, PLAY_UPLOAD_KEYSTORE_B64: readFileSync(KS).toString('base64'),
    PLAY_UPLOAD_KEYSTORE_PASSWORD: 'pw123456', PLAY_UPLOAD_KEY_ALIAS: 'upload', PLAY_UPLOAD_CERT_SHA256: PIN, ...env },
  encoding: 'utf8',
})

test('the real pin is the upload certificate Play registered', () => {
  assert.match(readFileSync(SCRIPT, 'utf8'), /8C:09:F8:C5:F2:13:DA:93:29:4D:6D:7B:C2:B0:65:7A:99:F6:14:CA:71:38:CD:EC:4F:F4:01:B0:4D:5C:20:F8/)
})

test('check passes for the pinned key and refuses any other', { skip: !hasJava && 'no keytool here' }, () => {
  const ok = run(['check'], {})
  assert.equal(ok.status, 0, ok.stderr)
  const other = run(['check'], { PLAY_UPLOAD_CERT_SHA256: '00:11' })
  assert.notEqual(other.status, 0)
  assert.match(other.stderr, /not the registered upload key/)
})

test('a wrong password or alias is named, not a stack trace', { skip: !hasJava && 'no keytool here' }, () => {
  assert.match(run(['check'], { PLAY_UPLOAD_KEYSTORE_PASSWORD: 'nope-nope' }).stderr, /does not open with this password and alias/)
  assert.match(run(['check'], { PLAY_UPLOAD_KEY_ALIAS: 'other' }).stderr, /does not open with this password and alias/)
})

test('sign produces a bundle carrying the pinned certificate', { skip: !hasJava && 'no keytool here' }, () => {
  const inp = join(dir, 'in.aab'); const out = join(dir, 'out.aab')
  execFileSync('python3', ['-c', `import zipfile; z=zipfile.ZipFile(${JSON.stringify(inp)},'w'); z.writestr('base/manifest/AndroidManifest.xml','x'); z.close()`])
  const r = run(['sign', inp, out], {})
  assert.equal(r.status, 0, r.stderr)
  const cert = execFileSync('keytool', ['-printcert', '-jarfile', out], { encoding: 'utf8' })
  assert.ok(cert.includes(PIN), 'the bundle is signed by the pinned key')
  writeFileSync(join(dir, 'x'), '')
})
