/**
 * approve-web.mjs asks for the IPFS management login in a terminal, and the
 * password prompt must be SEEN and the password must NOT be.
 *
 * It used to read the password as a second readline question with
 * `_writeToOutput` stubbed out. Node 24 no longer calls that hook: readline
 * cleared the line "IPFS password:" was printed on, so the approval of v0.8.23
 * looked hung after the login (2026-12-11), and the typed password was echoed.
 *
 * This runs the script's own `ipfsAuth`, cut out of its source, in a real
 * pseudo-terminal (python3's pty), types a login and a password, and reads the
 * screen bytes. Skipped where python3 is missing.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const script = new URL('../../scripts/approve-web.mjs', import.meta.url)
const signer = new URL('../../scripts/lib/signer.mjs', import.meta.url)

/** `async function ipfsAuth() { ... }` as written in the script. */
function ipfsAuthSource(): string {
  const src = readFileSync(script, 'utf8')
  const start = src.indexOf('async function ipfsAuth()')
  assert.ok(start >= 0, 'ipfsAuth is gone from approve-web.mjs')
  const end = src.indexOf('\n}\n', start)
  assert.ok(end > start)
  return src.slice(start, end + 2)
}

const DRIVER = `
import os, pty, sys, time, select
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:2] + [sys.argv[2]])
out = b''
def read(t):
    global out
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try: out += os.read(fd, 4096)
            except OSError: return
def until(s, t):
    end = time.time() + t
    while s.encode() not in out and time.time() < end: read(0.1)
until('IPFS login: ', 10)
read(0.3)
os.write(fd, b'operator\\r')
until('operator', 5)
read(0.5)
os.write(fd, b'Pw-Zx81-q\\r')
until('RESULT ', 10)
read(0.3)
sys.stdout.write(out.decode('utf-8', 'replace'))
try: os.kill(pid, 9)
except ProcessLookupError: pass
`

const hasPython = spawnSync('python3', ['-c', 'import pty'], { stdio: 'ignore' }).status === 0

test('the IPFS password prompt stays on screen and the password is not echoed', { skip: !hasPython && 'no python3' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'approve-prompt-'))
  try {
    const mod = join(dir, 'run.mjs')
    writeFileSync(mod, [
      `import { createInterface } from 'node:readline/promises'`,
      `import { readSecret } from ${JSON.stringify(signer.href)}`,
      ipfsAuthSource(),
      `const a = await ipfsAuth()`,
      `console.log('RESULT ' + JSON.stringify(a))`,
      `process.exit(0)`,
    ].join('\n'))
    const env = { ...process.env }
    delete env.IPFS_RPC_USER; delete env.IPFS_RPC_PASS
    const r = spawnSync('python3', ['-I', '-c', DRIVER, process.execPath, mod], { encoding: 'utf8', env, timeout: 30_000 })
    const screen = r.stdout
    assert.match(screen, /RESULT \{"user":"operator","pass":"Pw-Zx81-q"\}/, `the login was not read:\n${JSON.stringify(screen)}`)
    const shown = screen.slice(0, screen.indexOf('RESULT '))
    assert.ok(!shown.includes('Pw-Zx81-q'), `the password was echoed:\n${JSON.stringify(shown)}`)
    // Nothing may clear the line after the prompt: that is what hid it.
    const prompt = shown.lastIndexOf('IPFS password:')
    assert.ok(prompt >= 0, `no password prompt:\n${JSON.stringify(shown)}`)
    assert.ok(!shown.slice(prompt).includes('\x1b[0J') && !shown.slice(prompt).includes('\x1b[2K'),
      `the password prompt was wiped off the line:\n${JSON.stringify(shown.slice(prompt))}`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
