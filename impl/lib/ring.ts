/**
 * ring.ts — the doorbell: "Someone is ringing", and nothing else (SPEC.md §7.6).
 *
 * The product is synchronous, and a phone is offline most of the time: Android
 * kills a background process, iOS suspends it within seconds. The ring is the
 * one way to bring the other side back - a push through Google FCM that says
 * "somebody you allowed is ringing" and carries nothing readable. The person
 * opens the app; the conversation then happens the usual way. The network
 * still stores nothing.
 *
 * Two objects, both built here and nowhere else:
 *
 * - **The capability (`cap`)**: B's FCM token SEALED to the broker's public key,
 *   with an expiry inside the seal. B hands one to each contact it allows (a
 *   fresh ephemeral per seal, so two contacts hold unrelated bytes); the
 *   contact cannot read the token, cannot extend the expiry, and cannot compare
 *   it with another contact's to learn they talk to the same phone.
 * - **The note**: what travels in the push. AES-256-GCM under the ring key `rk`
 *   B gave that contact, over the send time. It tells B's phone "this is a live
 *   grant" (not a revoked one, a replay or noise) - NOT who rings: the phone
 *   tries every ring key it holds, of every profile, and shows the same words
 *   whichever opened it. No id travels, because a per-pair id would let Google
 *   link every ring of one pair.
 *
 * The note is deliberately the simplest construction there is (`rk` used as the
 * AES key directly, the purpose bound as AAD): the phone opens it in native code
 * (Kotlin, with the app not running and no profile unlocked), where an AES-GCM
 * call is a platform primitive and an HKDF would be a hand-written one.
 *
 * WAKE-PLAN.md has the whole design and what each party learns.
 */

import { subtle, kdf } from './wc.ts'
import { generateX25519, type Dh } from './x25519.ts'

/** HKDF info of the capability seal. */
export const CAP_LABEL = 'onchato-ring-cap-v1'
/** AAD of the note: binds `rk` to this one purpose. */
export const NOTE_AAD = 'onchato-ring-note-v1'

/** A capability lives this long (the user's call, 2026-12-09). */
export const RING_TTL_SEC = 7 * 24 * 3600
/** B renews a grant once it is past half its life. */
export const RING_RENEW_SEC = RING_TTL_SEC / 2
/** A note older (or further in the future) than this is dropped as a replay. */
export const NOTE_MAX_AGE_MS = 120_000
/** One ring per contact per this long, in the app and at the broker. */
export const RING_GAP_MS = 120_000

const CAP_V = 1
const EPH_LEN = 32
const TAG = 16
/** Longest token a capability carries, in bytes. FCM tokens are ~160 ASCII
 *  characters; the room is for a format change, and every capability is padded
 *  to the same length so its size says nothing about the token. */
export const TOKEN_MAX = 400
/** v(1) | exp(4, seconds, BE) | len(2, BE) | token, zero-padded. */
const PLAIN_LEN = 1 + 4 + 2 + TOKEN_MAX
/** Every capability, whatever the token. */
export const CAP_LEN = EPH_LEN + PLAIN_LEN + TAG

const NONCE_LEN = 12
const TS_LEN = 8
/** nonce(12) | AES-GCM(ts, 8 bytes BE ms) with its tag. */
export const NOTE_LEN = NONCE_LEN + TS_LEN + TAG
/** A ring key: 32 random bytes, an AES-256 key. */
export const RK_LEN = 32

const te = new TextEncoder()
const td = new TextDecoder()

/** k(32) || nonce(12) for one seal. The context binds both public keys, so a
 *  capability opens only under the broker key it was sealed to. */
async function capKey(dh: Uint8Array, ephPub: Uint8Array, brokerPub: Uint8Array) {
  const ctx = new Uint8Array(EPH_LEN * 2)
  ctx.set(ephPub, 0); ctx.set(brokerPub, EPH_LEN)
  const okm = await kdf(CAP_LABEL, dh, ctx, 32 + NONCE_LEN)
  try {
    return {
      key: await subtle.importKey('raw', okm.subarray(0, 32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
      nonce: okm.slice(32),
    }
  } finally { okm.fill(0) }
}

/**
 * Seal B's push token for the broker. `expSec` is a Unix time in seconds and
 * travels inside the seal. Throws on a token the format cannot carry - that
 * is a bug on our side, not input from a stranger.
 */
export async function sealCap(
  brokerPub: Uint8Array,
  token: string,
  expSec: number,
  /** A fixed ephemeral, for the known-answer vector only. The nonce comes from
   *  the key, so a key must never seal twice. */
  kat?: { eph: Dh },
): Promise<Uint8Array> {
  const tok = te.encode(token)
  if (tok.length === 0 || tok.length > TOKEN_MAX) throw new Error(`ring: token of ${tok.length} bytes`)
  if (!Number.isInteger(expSec) || expSec <= 0 || expSec > 0xffffffff) throw new Error('ring: bad expiry')
  const plain = new Uint8Array(PLAIN_LEN)
  const dv = new DataView(plain.buffer)
  plain[0] = CAP_V
  dv.setUint32(1, expSec, false)
  dv.setUint16(5, tok.length, false)
  plain.set(tok, 7)
  const eph = kat?.eph ?? await generateX25519()
  const { key, nonce } = await capKey(await eph.dh(brokerPub), eph.pub, brokerPub)
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain))
  const out = new Uint8Array(CAP_LEN)
  out.set(eph.pub, 0)
  out.set(ct, EPH_LEN)
  return out
}

export interface OpenedCap { token: string; exp: number }

/**
 * The broker's half: the token and the expiry, or null. Null for every
 * failure and never a throw - anybody on the Internet can post to `/ring`.
 * Expiry is NOT judged here: the caller compares `exp` with its own clock.
 */
export async function openCap(broker: Dh, cap: Uint8Array): Promise<OpenedCap | null> {
  if (cap.length !== CAP_LEN) return null
  try {
    const ephPub = cap.subarray(0, EPH_LEN)
    const { key, nonce } = await capKey(await broker.dh(ephPub), ephPub, broker.pub)
    const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, cap.subarray(EPH_LEN)))
    if (plain[0] !== CAP_V) return null
    const dv = new DataView(plain.buffer, plain.byteOffset)
    const exp = dv.getUint32(1, false)
    const len = dv.getUint16(5, false)
    if (len === 0 || len > TOKEN_MAX) return null
    // The padding is part of the format: a sender that put anything there is
    // not one of ours.
    if (plain.subarray(7 + len).some((b) => b !== 0)) return null
    return { token: td.decode(plain.subarray(7, 7 + len)), exp }
  } catch { return null }
}

const aesKey = (rk: Uint8Array, use: KeyUsage) =>
  subtle.importKey('raw', rk, { name: 'AES-GCM' }, false, [use])

/** A fresh ring key. */
export function newRingKey(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(RK_LEN))
}

/** What the caller sends with the capability: "a live grant, now". */
export async function sealNote(rk: Uint8Array, nowMs: number, kat?: { nonce: Uint8Array }): Promise<Uint8Array> {
  if (rk.length !== RK_LEN) throw new Error('ring: bad ring key')
  const nonce = kat?.nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(NONCE_LEN))
  const ts = new Uint8Array(TS_LEN)
  new DataView(ts.buffer).setBigUint64(0, BigInt(Math.floor(nowMs)), false)
  const ct = new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: te.encode(NOTE_AAD) }, await aesKey(rk, 'encrypt'), ts))
  const out = new Uint8Array(NOTE_LEN)
  out.set(nonce, 0)
  out.set(ct, NONCE_LEN)
  return out
}

export interface OpenedNote { index: number; ts: number }

/**
 * The phone's half: which of `keys` opened the note, and when it was sealed -
 * or null for a note no key opens, or one outside the replay window. The
 * caller keeps the seen set (a note repeated inside the window is the same
 * nonce). The Android service does this in Kotlin; this is the reference the
 * known-answer vector pins it to.
 */
export async function openNote(keys: Uint8Array[], note: Uint8Array, nowMs: number): Promise<OpenedNote | null> {
  if (note.length !== NOTE_LEN) return null
  const iv = note.subarray(0, NONCE_LEN)
  const ct = note.subarray(NONCE_LEN)
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].length !== RK_LEN) continue
    try {
      const pt = new Uint8Array(await subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: te.encode(NOTE_AAD) }, await aesKey(keys[i], 'decrypt'), ct))
      const ts = Number(new DataView(pt.buffer).getBigUint64(0, false))
      if (Math.abs(nowMs - ts) > NOTE_MAX_AGE_MS) return null
      return { index: i, ts }
    } catch { /* not this key */ }
  }
  return null
}
