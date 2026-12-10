/**
 * The doorbell's two objects (SPEC.md §7.6, lib/ring.ts).
 *
 * What the design rests on, each with the case that would break it: the
 * capability opens only at the broker and says nothing by its size; two
 * capabilities for one token are unrelated bytes; the note opens only under a
 * live ring key and only inside the replay window; and nothing in the note
 * names the key that opens it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  sealCap, openCap, sealNote, openNote, newRingKey,
  CAP_LEN, NOTE_LEN, TOKEN_MAX, NOTE_MAX_AGE_MS,
} from '../lib/ring.ts'
import { generateX25519 } from '../lib/x25519.ts'

const TOKEN = 'fcm:' + 'A'.repeat(150)
const EXP = 1_800_000_000

test('the broker opens a capability: token and expiry', async () => {
  const broker = await generateX25519()
  const cap = await sealCap(broker.pub, TOKEN, EXP)
  assert.deepEqual(await openCap(broker, cap), { token: TOKEN, exp: EXP })
})

test('nobody but the broker opens it - not the contact holding it, not another broker', async () => {
  const broker = await generateX25519()
  const other = await generateX25519()
  const cap = await sealCap(broker.pub, TOKEN, EXP)
  assert.equal(await openCap(other, cap), null)
})

test('every capability is the same length, whatever the token', async () => {
  const broker = await generateX25519()
  const a = await sealCap(broker.pub, 'x', EXP)
  const b = await sealCap(broker.pub, 'y'.repeat(TOKEN_MAX), EXP)
  assert.equal(a.length, CAP_LEN)
  assert.equal(b.length, CAP_LEN)
})

test('two contacts holding the same token hold unrelated bytes', async () => {
  const broker = await generateX25519()
  const a = await sealCap(broker.pub, TOKEN, EXP)
  const b = await sealCap(broker.pub, TOKEN, EXP)
  let same = 0
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) same++
  // Random bytes agree on ~1/256 of positions; anything near the length is a
  // fixed ephemeral or a deterministic seal.
  assert.ok(same < a.length / 16, `${same} of ${a.length} bytes equal`)
})

test('a contact cannot move the expiry: one flipped bit and the broker refuses', async () => {
  const broker = await generateX25519()
  const cap = await sealCap(broker.pub, TOKEN, EXP)
  for (const at of [0, 40, CAP_LEN - 1]) {
    const bad = cap.slice(); bad[at] ^= 1
    assert.equal(await openCap(broker, bad), null, `bit flipped at ${at}`)
  }
  assert.equal(await openCap(broker, cap.subarray(1)), null, 'short')
})

test('a token the format cannot carry is refused at sealing, not truncated', async () => {
  const broker = await generateX25519()
  await assert.rejects(sealCap(broker.pub, '', EXP))
  await assert.rejects(sealCap(broker.pub, 'z'.repeat(TOKEN_MAX + 1), EXP))
  await assert.rejects(sealCap(broker.pub, TOKEN, 0))
})

test('a note opens under the live ring key and says which one, among many', async () => {
  const keys = [newRingKey(), newRingKey(), newRingKey()]
  const now = 1_765_000_000_000
  const note = await sealNote(keys[2], now)
  assert.equal(note.length, NOTE_LEN)
  assert.deepEqual(await openNote(keys, note, now + 1000), { index: 2, ts: now })
})

test('a revoked key (no longer on the phone) and noise do not open', async () => {
  const gone = newRingKey()
  const keys = [newRingKey(), newRingKey()]
  const now = 1_765_000_000_000
  assert.equal(await openNote(keys, await sealNote(gone, now), now), null)
  assert.equal(await openNote(keys, globalThis.crypto.getRandomValues(new Uint8Array(NOTE_LEN)), now), null)
  assert.equal(await openNote(keys, new Uint8Array(3), now), null)
})

test('a note outside the replay window is dropped, either side of now', async () => {
  const rk = newRingKey()
  const now = 1_765_000_000_000
  const note = await sealNote(rk, now)
  assert.ok(await openNote([rk], note, now + NOTE_MAX_AGE_MS))
  assert.equal(await openNote([rk], note, now + NOTE_MAX_AGE_MS + 1), null, 'late')
  assert.equal(await openNote([rk], note, now - NOTE_MAX_AGE_MS - 1), null, 'from the future')
})

test('the note is bound to its purpose: the same key without the AAD does not open it', async () => {
  const rk = newRingKey()
  const note = await sealNote(rk, 1)
  const key = await crypto.subtle.importKey('raw', rk, { name: 'AES-GCM' }, false, ['decrypt'])
  await assert.rejects(crypto.subtle.decrypt({ name: 'AES-GCM', iv: note.subarray(0, 12) }, key, note.subarray(12)))
})

// ---- the known-answer vector (docs/kat/ring.json, scripts/export-kat.mjs) ----

test('KAT: the capability and the note match docs/kat/ring.json', async () => {
  const { readFileSync } = await import('node:fs')
  const { x25519FromPriv } = await import('../lib/x25519.ts')
  const KAT = JSON.parse(readFileSync(new URL('../../docs/kat/ring.json', import.meta.url), 'utf8'))
  const unhex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)))
  const hex = (u: Uint8Array) => [...u].map((b) => b.toString(16).padStart(2, '0')).join('')
  const broker = await x25519FromPriv(unhex(KAT.broker_priv))
  assert.equal(hex(broker.pub), KAT.broker_pub)
  const cap = await sealCap(broker.pub, KAT.token, KAT.exp, { eph: await x25519FromPriv(unhex(KAT.eph_priv)) })
  assert.equal(hex(cap), KAT.cap, 'the capability schedule or layout moved')
  assert.deepEqual(await openCap(broker, unhex(KAT.cap)), { token: KAT.token, exp: KAT.exp })
  const note = await sealNote(unhex(KAT.rk), KAT.ts_ms, { nonce: unhex(KAT.note_nonce) })
  assert.equal(hex(note), KAT.note, 'the note layout moved - the native openers check this vector')
  assert.deepEqual(await openNote([unhex(KAT.rk)], unhex(KAT.note), KAT.ts_ms), { index: 0, ts: KAT.ts_ms })
})

// ---- the two envelopes (SPEC.md 7.4, 7.6) ----

test('ring-grant and ring-revoke decode; a malformed grant is dropped', async () => {
  const { decodeEnvelope, encodeEnvelope, envRingGrant, envRingRevoke } = await import('../lib/envelope.ts')
  const g = decodeEnvelope(encodeEnvelope(envRingGrant(1, 'Y2Fw', 'cms=', 1_800_000_000))) as any
  assert.equal(g.t, 'ring-grant')
  assert.equal(g.exp, 1_800_000_000)
  assert.equal((decodeEnvelope(encodeEnvelope(envRingRevoke(2))) as any).t, 'ring-revoke')
  const bad = (o: object) => decodeEnvelope(new TextEncoder().encode(JSON.stringify({ v: 1, t: 'ring-grant', id: 'abcdefgh', ts: 1, seq: 1, ...o })))
  assert.equal(bad({ cap: '', rk: 'x', exp: 5 }), null, 'empty cap')
  assert.equal(bad({ cap: 'x', rk: 'x', exp: 1.5 }), null, 'fractional expiry')
  assert.equal(bad({ cap: 'x', rk: 'x' }), null, 'no expiry')
  assert.equal(bad({ cap: 'x'.repeat(2000), rk: 'x', exp: 5 }), null, 'oversized cap')
  assert.ok(bad({ cap: 'x', rk: 'x', exp: 5 }))
})
