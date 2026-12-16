/**
 * keys-switch.test.ts - `?keys=1` (key material in the console) is compiled out
 * of a production build unless EC_ALLOW_KEYS=1 asks for an audit build.
 *
 * The release, CI's reproduction and approve-web all build with no variable set,
 * so the default of a production build IS what ships. SPEC 11 / AUDIT.md /
 * THREAT-MODELS promise it; this pins the default where it is decided.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const config = require('../web/webpack.config.cjs')

const allowKeys = (mode: string, v?: string): string => {
  const saved = process.env.EC_ALLOW_KEYS
  if (v === undefined) delete process.env.EC_ALLOW_KEYS; else process.env.EC_ALLOW_KEYS = v
  const log = console.log; console.log = () => {}
  try {
    const c = config({}, { mode })
    const def = c.plugins.find((p: any) => p?.definitions && '__EC_ALLOW_KEYS__' in p.definitions)
    assert.ok(def, 'the DefinePlugin carries __EC_ALLOW_KEYS__')
    return def.definitions.__EC_ALLOW_KEYS__
  } finally {
    console.log = log
    if (saved === undefined) delete process.env.EC_ALLOW_KEYS; else process.env.EC_ALLOW_KEYS = saved
  }
}

test('a production build has no key printing unless asked', () => {
  assert.equal(allowKeys('production'), 'false')
  assert.equal(allowKeys('production', '0'), 'false')
  assert.equal(allowKeys('production', ''), 'false')
})

test('EC_ALLOW_KEYS=1 makes an audit build that has it', () => {
  assert.equal(allowKeys('production', '1'), 'true')
})

test('the dev server keeps it unless told 0', () => {
  assert.equal(allowKeys('development'), 'true')
  assert.equal(allowKeys('development', '0'), 'false')
})
