/**
 * ringbook.ts — the ring grants of one identity, and the decisions made on them
 * (SPEC.md 7.6). Pure logic over a sealed record; the platform parts (the FCM
 * token, the phone's list of ring keys) are the host's, behind `RingHost` in
 * web/src/ringhost.ts.
 *
 * Two directions, kept apart because they are about different devices:
 *
 * - **given**: contacts THIS phone allows to ring it. Per contact the ring key
 *   (stable across renewals, replaced only after a revocation), the expiry of
 *   the capability last sent, a hash of the token it was sealed for (so a token
 *   change shows up as a grant due), and whether the contact confirmed it.
 * - **held**: contacts that allow US to ring THEM - the capability and the
 *   ring key as received. Any client holds these, the desktop and the CLI too.
 *
 * `slot` names this identity's share of the phone's ring-key list: the list is
 * device-wide (a ring is checked before anybody signs in), and each identity
 * replaces only its own slot.
 */

import { readSealedKV, writeSealedKV } from './sealedstore.ts'
import type { Names } from './storenames.ts'
import type { KV } from './migrate.ts'
import { b64, unb64, sha256 } from './wc.ts'
import { sealCap, sealNote, openNote, newRingKey, RING_TTL_SEC, RING_RENEW_SEC, RING_GAP_MS, RK_LEN, CAP_LEN } from './ring.ts'

export interface GivenGrant {
  /** The ring key, base64. */
  rk: string
  /** Expiry of the capability last sent, Unix seconds. */
  exp: number
  /** base64 SHA-256 of the token that capability was sealed for. */
  tok: string
  /** The contact confirmed that grant (its envelope was acknowledged). */
  ok: boolean
}

export interface HeldGrant { cap: string; rk: string; exp: number }

export interface RingBook {
  slot: string
  given: Record<string, GivenGrant>
  held: Record<string, HeldGrant>
}

const isStr = (v: unknown) => typeof v === 'string' && v.length > 0
const isGiven = (g: any) => g && isStr(g.rk) && Number.isInteger(g.exp) && isStr(g.tok) && typeof g.ok === 'boolean'
const isHeld = (g: any) => g && isStr(g.cap) && isStr(g.rk) && Number.isInteger(g.exp)

export const isRingBook = (v: unknown): v is RingBook => {
  const o = v as any
  return !!o && typeof o === 'object' && isStr(o.slot)
    && !!o.given && typeof o.given === 'object' && Object.values(o.given).every(isGiven)
    && !!o.held && typeof o.held === 'object' && Object.values(o.held).every(isHeld)
}

export const emptyRingBook = (): RingBook => ({ slot: b64(globalThis.crypto.getRandomValues(new Uint8Array(12))), given: {}, held: {} })

export async function loadRingBook(kv: KV, base: Uint8Array | null, names: Names, log?: (m: string) => void): Promise<RingBook> {
  return (await readSealedKV<RingBook>(kv, base, names, 'ring', isRingBook, log)) ?? emptyRingBook()
}

export async function saveRingBook(kv: KV, base: Uint8Array | null, names: Names, book: RingBook, log?: (m: string) => void): Promise<void> {
  await writeSealedKV(kv, base, names, 'ring', book, log)
}

export const tokenHash = async (token: string): Promise<string> => b64(await sha256(new TextEncoder().encode(token)))

// ---- the phone's side: grants given ----------------------------------------

/**
 * Must a grant go to this contact now? Yes when none was confirmed, when the
 * token changed since, or when the capability is past half its life. The
 * caller asks only for a contact with consent on and a 1:1 established.
 */
export function grantDue(g: GivenGrant | undefined, nowSec: number, tokHash: string): boolean {
  if (!g || !g.ok || g.tok !== tokHash) return true
  return g.exp - nowSec < RING_TTL_SEC - RING_RENEW_SEC
}

/**
 * A grant for one contact: a fresh capability over `token`, the contact's
 * ring key kept if it has one. Returns the record to store (unconfirmed) and
 * the envelope fields to send.
 */
export async function makeGrant(
  brokerPubB64: string, token: string, nowSec: number, prev?: GivenGrant,
): Promise<{ grant: GivenGrant; env: { cap: string; rk: string; exp: number } }> {
  const exp = Math.floor(nowSec) + RING_TTL_SEC
  const cap = b64(await sealCap(unb64(brokerPubB64), token, exp))
  const rk = prev?.rk ?? b64(newRingKey())
  return { grant: { rk, exp, tok: await tokenHash(token), ok: false }, env: { cap, rk, exp } }
}

/** This identity's ring keys, for its slot in the phone's list. */
export const ringKeys = (book: RingBook): string[] => Object.values(book.given).map((g) => g.rk)

// ---- the caller's side: grants held ----------------------------------------

/** Accept a grant envelope, or null for one that cannot be a capability of ours. */
export function heldFrom(env: { cap: unknown; rk: unknown; exp: unknown }): HeldGrant | null {
  if (typeof env.cap !== 'string' || typeof env.rk !== 'string' || !Number.isInteger(env.exp)) return null
  try {
    if (unb64(env.cap).length !== CAP_LEN || unb64(env.rk).length !== RK_LEN) return null
  } catch { return null }
  return { cap: env.cap, rk: env.rk, exp: env.exp as number }
}

export type BellState = 'ring' | 'wait' | 'none'

/** What the bell offers for a contact who is NOT in the room. */
export function bellState(held: HeldGrant | undefined, nowMs: number, lastRingMs: number): BellState {
  if (!held || held.exp * 1000 <= nowMs) return 'none'
  return nowMs - lastRingMs < RING_GAP_MS ? 'wait' : 'ring'
}

/**
 * What the one button does now - the knock and the bell share it (SPEC 7.6).
 * A knock needs someone to hear it: a session, the contact in the room, and
 * their presence still arriving. `quiet` (no Announce for 37.5 s, the room
 * says "no signal") is an app that stopped - killed, suspended, out of range -
 * and hears nothing, so from there it is the bell, if they allowed it. `bell`
 * is null in a network without one.
 */
export type BellAction = 'knock' | 'ring' | 'wait' | 'none'
export function bellAction(o: { secured: boolean; inRoom: boolean; presence: string | null | undefined; bell: BellState | null }): BellAction {
  if (o.secured && o.inRoom && o.presence !== 'quiet' && o.presence !== 'leave') return 'knock'
  if (o.bell === 'ring') return 'ring'
  if (o.bell === 'wait') return 'wait'
  return 'none'
}

/**
 * Who rang: the phone kept the notes of the rings it showed (with the time
 * each arrived); a note opens only under the ring key this profile gave one
 * contact. Returns the recognised ones with that contact's key; the rest -
 * another profile's on the same phone, or a contact no longer allowed - are
 * not this profile's to name.
 */
export async function whoRang(
  given: Record<string, { rk: string }>,
  recent: Array<{ id: string; note: string; at: number }>,
): Promise<Array<{ id: string; pub: string; at: number }>> {
  const pubs = Object.keys(given)
  const keys = pubs.map((p) => unb64(given[p].rk))
  const out: Array<{ id: string; pub: string; at: number }> = []
  for (const r of recent) {
    let opened: { index: number } | null = null
    try { opened = await openNote(keys, unb64(r.note), r.at) } catch { opened = null }
    if (opened) out.push({ id: r.id, pub: pubs[opened.index], at: r.at })
  }
  return out
}

/** The body of `POST /ring`. */
export async function ringBody(held: HeldGrant, nowMs: number): Promise<{ cap: string; note: string }> {
  return { cap: held.cap, note: b64(await sealNote(unb64(held.rk), nowMs)) }
}

export type RingOutcome = 'sent' | 'soon' | 'expired' | 'gone' | 'failed'

/** The broker's answer, as the caller acts on it (SPEC 7.6, infra/ring/README.md). */
export function ringOutcome(status: number): RingOutcome {
  if (status === 202) return 'sent'
  if (status === 429) return 'soon'
  if (status === 403) return 'expired'
  if (status === 410) return 'gone'
  return 'failed'
}
