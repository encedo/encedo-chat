/**
 * The ring grants of one identity (lib/ringbook.ts, SPEC.md 7.6): when a grant
 * is due, what a grant carries, what the bell offers, and the sealed record.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  grantDue, makeGrant, ringKeys, heldFrom, bellState, bellAction, whoRang, ringBody, ringOutcome, tokenHash,
  emptyRingBook, loadRingBook, saveRingBook, isRingBook,
} from '../lib/ringbook.ts'
import { openCap, openNote, sealNote, newRingKey, RING_TTL_SEC, RING_GAP_MS } from '../lib/ring.ts'
import { generateX25519 } from '../lib/x25519.ts'
import { b64, unb64 } from '../lib/wc.ts'
import { namesFromKey } from '../lib/storenames.ts'

const NOW = 1_765_000_000

test('a grant is due: none yet, unconfirmed, the token changed, or past half its life - and not otherwise', async () => {
  const tok = await tokenHash('t1')
  const fresh = { rk: 'x', exp: NOW + RING_TTL_SEC, tok, ok: true }
  assert.equal(grantDue(undefined, NOW, tok), true, 'none yet')
  assert.equal(grantDue({ ...fresh, ok: false }, NOW, tok), true, 'not confirmed')
  assert.equal(grantDue(fresh, NOW, await tokenHash('t2')), true, 'the token changed')
  assert.equal(grantDue(fresh, NOW + RING_TTL_SEC / 2 + 1, tok), true, 'past half its life')
  assert.equal(grantDue(fresh, NOW, tok), false, 'a fresh confirmed grant for the same token')
  assert.equal(grantDue(fresh, NOW + RING_TTL_SEC / 2 - 1, tok), false)
})

test('a grant seals the token for the broker and keeps the contact\'s ring key across renewals', async () => {
  const broker = await generateX25519()
  const first = await makeGrant(b64(broker.pub), 'tok-A', NOW)
  assert.equal(first.env.exp, NOW + RING_TTL_SEC)
  assert.equal(first.grant.ok, false)
  assert.deepEqual(await openCap(broker, unb64(first.env.cap)), { token: 'tok-A', exp: NOW + RING_TTL_SEC })
  const renewed = await makeGrant(b64(broker.pub), 'tok-B', NOW + 100, { ...first.grant, ok: true })
  assert.equal(renewed.env.rk, first.env.rk, 'the ring key stays - the phone list does not have to change')
  assert.notEqual(renewed.env.cap, first.env.cap)
  assert.equal(renewed.grant.tok, await tokenHash('tok-B'))
  const other = await makeGrant(b64(broker.pub), 'tok-A', NOW)
  assert.notEqual(other.env.rk, first.env.rk, 'a new contact gets its own key')
})

test('the phone list is the ring keys this identity gave', () => {
  const book = { ...emptyRingBook(), given: { a: { rk: 'k1', exp: 1, tok: 't', ok: true }, b: { rk: 'k2', exp: 1, tok: 't', ok: false } } }
  assert.deepEqual(ringKeys(book).sort(), ['k1', 'k2'])
})

test('a held grant must look like one of ours', async () => {
  const broker = await generateX25519()
  const { env } = await makeGrant(b64(broker.pub), 'tok', NOW)
  assert.deepEqual(heldFrom(env), env)
  assert.equal(heldFrom({ ...env, cap: b64(new Uint8Array(10)) }), null, 'short capability')
  assert.equal(heldFrom({ ...env, rk: b64(new Uint8Array(16)) }), null, 'short ring key')
  assert.equal(heldFrom({ ...env, cap: '***' }), null, 'not base64')
  assert.equal(heldFrom({ ...env, exp: 'soon' }), null)
})

test('the bell: rings with a live grant, waits out the gap, offers nothing without one', () => {
  const held = { cap: 'c', rk: 'r', exp: NOW + 100 }
  const ms = NOW * 1000
  assert.equal(bellState(held, ms, 0), 'ring')
  assert.equal(bellState(held, ms, ms - RING_GAP_MS + 1), 'wait')
  assert.equal(bellState(held, ms, ms - RING_GAP_MS), 'ring')
  assert.equal(bellState(held, (NOW + 100) * 1000, 0), 'none', 'expired')
  assert.equal(bellState(undefined, ms, 0), 'none')
})

test('the ring body carries the capability as held and a note the phone opens with that key', async () => {
  const broker = await generateX25519()
  const { env } = await makeGrant(b64(broker.pub), 'tok', NOW)
  const body = await ringBody(env, NOW * 1000)
  assert.equal(body.cap, env.cap)
  assert.deepEqual(await openNote([unb64(env.rk)], unb64(body.note), NOW * 1000), { index: 0, ts: NOW * 1000 })
})

test('the broker\'s answers map to what the caller does', () => {
  assert.deepEqual([202, 429, 403, 410, 502, 400].map(ringOutcome), ['sent', 'soon', 'expired', 'gone', 'failed', 'failed'])
})

test('the record is sealed per identity and comes back as written; anything else is a fresh book', async () => {
  const m = new Map<string, string>()
  const kv = { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v), remove: (k: string) => void m.delete(k), keys: () => [...m.keys()] } as any
  const names = await namesFromKey(new Uint8Array(32).fill(7), 'kid0123456789abcdef0123456789ab'.slice(0, 32))
  const base = new Uint8Array(32).fill(9)
  const book = { ...emptyRingBook(), held: { p: { cap: 'c', rk: 'r', exp: 5 } } }
  await saveRingBook(kv, base, names, book)
  assert.ok(![...m.values()].some((v) => v.includes('"held"')), 'stored sealed, not as JSON')
  assert.deepEqual(await loadRingBook(kv, base, names), book)
  const other = await loadRingBook(kv, new Uint8Array(32).fill(1), names)
  assert.ok(isRingBook(other) && Object.keys(other.held).length === 0, 'the wrong base reads as empty')
})

test('the one button: a knock only while they are heard, otherwise the bell - never a knock into silence', () => {
  const live = { secured: true, inRoom: true, presence: 'active', bell: 'ring' as const }
  assert.equal(bellAction(live), 'knock', 'in the room and announcing: knock, even with a grant')
  assert.equal(bellAction({ ...live, presence: 'away' }), 'knock', 'a hidden window still hears a knock')
  assert.equal(bellAction({ ...live, presence: 'join' }), 'knock')
  // "no signal": the app stopped announcing (killed, suspended) - it cannot hear a knock.
  assert.equal(bellAction({ ...live, presence: 'quiet' }), 'ring', 'quiet is the bell, not a knock')
  assert.equal(bellAction({ ...live, presence: 'quiet', bell: 'wait' }), 'wait')
  assert.equal(bellAction({ ...live, presence: 'quiet', bell: 'none' }), 'none', 'quiet and no grant: nothing to send')
  assert.equal(bellAction({ ...live, inRoom: false, presence: 'leave' }), 'ring')
  assert.equal(bellAction({ ...live, inRoom: false, presence: 'leave', bell: 'none' }), 'none', 'out of the room without a grant: no knock')
  assert.equal(bellAction({ ...live, secured: false }), 'ring', 'no session: a knock has no way in')
  assert.equal(bellAction({ ...live, secured: false, bell: null }), 'none', 'a network without the bell')
  assert.equal(bellAction({ ...live, presence: 'quiet', bell: null }), 'none')
})

test('who rang: a kept note names the one contact whose key opens it - and nobody for another profile\'s note', async () => {
  const T = 1_765_000_000_000
  const rkEwa = newRingKey(), rkJan = newRingKey(), rkOther = newRingKey()
  const given = { ewaPub: { rk: b64(rkEwa) }, janPub: { rk: b64(rkJan) } }
  const kept = [
    { id: 'n1', note: b64(await sealNote(rkJan, T)), at: T + 1500 },
    { id: 'n2', note: b64(await sealNote(rkOther, T)), at: T + 1500 },   // another profile on the phone
    { id: 'n3', note: b64(await sealNote(rkEwa, T + 60_000)), at: T + 61_000 },
    { id: 'n4', note: 'AAAA', at: T },                                    // junk from a broken host
  ]
  assert.deepEqual(await whoRang(given, kept), [
    { id: 'n1', pub: 'janPub', at: T + 1500 },
    { id: 'n3', pub: 'ewaPub', at: T + 61_000 },
  ])
  // A contact no longer allowed has no key here: their note names nobody.
  assert.deepEqual(await whoRang({ ewaPub: given.ewaPub }, kept.slice(0, 1)), [])
  assert.deepEqual(await whoRang(given, []), [])
})
