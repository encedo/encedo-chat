/**
 * The bell from the terminal (cli/ring.ts, SPEC.md 7.6): the CLI keeps the
 * grants it is given and rings through the broker - and refuses, without
 * asking anybody, what it may not do.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RingDesk } from '../cli/ring.ts'
import { makeGrant } from '../lib/ringbook.ts'
import { openCap, openNote, RING_GAP_MS } from '../lib/ring.ts'
import { generateX25519 } from '../lib/x25519.ts'
import { b64, unb64 } from '../lib/wc.ts'
import { namesFromKey } from '../lib/storenames.ts'

const NOW = 1_765_000_000_000
const URL_ = 'https://broker.test/ring'

async function setup(answer = 202) {
  const m = new Map<string, string>()
  const kv = { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v), remove: (k: string) => void m.delete(k), keys: () => [...m.keys()] } as any
  const names = await namesFromKey(new Uint8Array(32).fill(9), 'kid0123456789abcdef0123456789ab'.slice(0, 32))
  const base = new Uint8Array(32).fill(3)
  const broker = await generateX25519()
  const calls: Array<{ url: string; body: any }> = []
  let now = NOW
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return { status: answer } as Response
  }) as unknown as typeof fetch
  const opts = { kv, base, names, url: URL_, fetchImpl, now: () => now }
  const desk = new RingDesk(opts)
  await desk.load()
  // What a phone hands this contact (lib/ringbook.ts makeGrant): the env goes over the 1:1.
  const { env } = await makeGrant(b64(broker.pub), 'fcm-token-1', Math.floor(NOW / 1000))
  return { desk, opts, env, broker, calls, tick: (ms: number) => { now += ms } }
}

test('a held grant rings: the broker gets the capability and a note the phone opens', async () => {
  const s = await setup()
  assert.equal(await s.desk.granted('pubA', s.env), 'new')
  assert.equal(await s.desk.granted('pubA', s.env), 'renewed', 'a second grant is a renewal, not news')
  assert.equal(s.desk.holds('pubA'), true)
  assert.equal(await s.desk.ring('pubA'), 'sent')
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].url, URL_)
  assert.deepEqual(await openCap(s.broker, unb64(s.calls[0].body.cap)), { token: 'fcm-token-1', exp: s.env.exp })
  const opened = await openNote([unb64(s.env.rk)], unb64(s.calls[0].body.note), NOW)
  assert.ok(opened, 'the note opens under the ring key the phone gave')
})

test('it does not ring a contact with no grant, a malformed one, or no broker - and asks nobody', async () => {
  const s = await setup()
  assert.equal(await s.desk.ring('pubA'), 'none')
  assert.equal(await s.desk.granted('pubA', { ...s.env, cap: 'AAAA' }), 'bad')
  assert.equal(await s.desk.ring('pubA'), 'none')
  const off = new RingDesk({ ...s.opts, url: undefined })
  await off.load()
  await off.granted('pubA', s.env)
  assert.equal(await off.ring('pubA'), 'off')
  assert.equal(s.calls.length, 0)
})

test('two minutes between rings to one contact, counted here; a failed ring does not use the turn', async () => {
  const s = await setup()
  await s.desk.granted('pubA', s.env)
  assert.equal(await s.desk.ring('pubA'), 'sent')
  s.tick(RING_GAP_MS - 1000)
  assert.equal(await s.desk.ring('pubA'), 'soon')
  assert.equal(s.calls.length, 1, 'refused before the broker')
  s.tick(2000)
  assert.equal(await s.desk.ring('pubA'), 'sent')

  const f = await setup(502)
  await f.desk.granted('pubA', f.env)
  assert.equal(await f.desk.ring('pubA'), 'failed')
  assert.equal(await f.desk.ring('pubA'), 'failed', 'retried at once: the failure was not a ring')
  assert.equal(f.calls.length, 2)
})

test('an expired or switched-off grant is dropped; a revocation too; the grant outlives the process', async () => {
  for (const [code, word] of [[403, 'expired'], [410, 'gone']] as const) {
    const s = await setup(code)
    await s.desk.granted('pubA', s.env)
    assert.equal(await s.desk.ring('pubA'), word)
    s.tick(RING_GAP_MS + 1)
    assert.equal(await s.desk.ring('pubA'), 'none', `${word}: forgotten`)
  }
  const s = await setup()
  await s.desk.granted('pubA', s.env)
  const again = new RingDesk(s.opts)
  await again.load()
  assert.equal(again.holds('pubA'), true, 'sealed in the store, read back by the next process')
  assert.equal(await again.revoked('pubA'), true)
  assert.equal(await again.revoked('pubA'), false)
  const third = new RingDesk(s.opts)
  await third.load()
  assert.equal(third.holds('pubA'), false)
})

test('a grant past its expiry is not rung', async () => {
  const s = await setup()
  await s.desk.granted('pubA', s.env)
  s.tick((s.env.exp * 1000) - NOW + 1)
  assert.equal(await s.desk.ring('pubA'), 'none')
  assert.equal(s.calls.length, 0)
})
