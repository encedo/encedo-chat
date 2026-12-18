/**
 * core.ts — headless core facade. ONE API that both front-ends (web GUI + CLI)
 * consume, so the UIs stay pure UI:
 *   - Identity (HEM or software), the ECDH holder,
 *   - deriveRoom: the pair's topic + Announce key, through the identity backend,
 *   - Conversation: transport (peer + relay dial) + join + the typing/away/leave
 *     state machine, behind sendText / noteActivity / leave.
 *
 * The message crypto (Session), rendezvous, and transport layers are unchanged;
 * this is orchestration on top of them. EH-2 / the §13 data plane will slot in
 * here (openConversation) without touching a single UI.
 */

import { topicFromSecret, announceMacKey, todayUTC, paramsInfo, rotationCtx, topicFromMaterial, announceKeyFromMaterial, offsetFromMaterial, RV_LABEL, ANNOUNCE_LABEL, ROTATION_LABEL, type RvParams } from './rendezvous.ts'
import { deriveWith, deriveManyWith, deriveOverEcdh, hemDerivation, type Derive, type DeriveMany } from './derive.ts'
import { startDecoys, decoyCount, type Decoys } from './decoy.ts'
import { nowMs } from './time.ts'
import { joinChat, type RoomKeys, type ChatOpts, type Eh2Options } from './room.ts'
import type { SkdFields, FileMeta } from './envelope.ts'
import type { QuoteRef } from './quote.ts'
import { dhFromEcdh } from './x25519.ts'
import { createPeer, dial } from '../net/peer.ts'
import { createLightPeer } from '../net/light.ts'
import { protoWireOn, wlog } from './protolog.ts'
import { loginChoice, rebalanceChoice, nodeKey, loadFromItsNode, publisherAddr, HOT, LOAD_STALE_MS, type LoadReading } from './nodepick.ts'
import { LOAD_TOPIC, decodeLoad } from '../../relay/load.mjs'
import { origin, unwrap } from './origin.ts'
import { attachWebRTC, type WebRTCPlane } from '../net/webrtc-plane.ts'
import type { webrtcLink } from '../net/webrtc.ts'
import { createXferSession, type XferSession, type XferEv, type FileLike, type OfferResult } from './xfer-session.ts'
import { watchSelfSessionRotating, type SelfWatch } from './selfsession.ts'
import { watchPresenceRotating, rendezvousDay, type PresenceWatch } from './presence.ts'
import { watchInbox as startInboxWatch, sendKnock, inviteKey, type InboxWatch, type InboxKnock } from './inbox.ts'
import { GroupManager, type AdminGk, type GkBackend } from './group.ts'
import {
  SELF_PREFIX, buildSelfDescr, selfLabel, buildPeerDescr, parsePeerDescr, parseSelfDescr, peerSearchPrefix, peerLabel, hemKid, descrText,
} from './descr.ts'
import { MARKER_SEARCH } from './gmarker.ts'
import { joinGroup, type GroupRoom, type GroupRoomOpts } from './grouproom.ts'
import { b64, unb64 } from './wc.ts'
import { token, canSilently, authOf } from './hemauth.ts'

export interface Identity {
  handle: string
  pub: string // base64
  ecdh(peerPubB64: string, peerKid?: string): Promise<Uint8Array> // raw 32-byte shared secret; peerKid -> in-HSM two-KID ECDH
  /** HKDF(ECDH(IK, peer), salt = ctx, info = label, L) where the backend runs it
   *  (lib/derive.ts). Every rendezvous, announce, rotation and group-MAC key
   *  comes through here; absent, the client derives over `ecdh`. */
  derive?: Derive
  /** Several outputs of one ECDH in one go (one device call on a HEM). */
  deriveMany?: DeriveMany
}
export type RoomParams = RvParams
/** A chat peer: raw pubkey, plus an in-HSM `kid` when it's a HEM (imported) contact. */
export interface Peer { pub: string; kid?: string }

/** Build an Identity from an already-authenticated HEM session (browser-safe — no fs). */
export function hemIdentityFrom(hem: any, kid: string, handle: string, pub: string): Identity {
  const ecdh = async (peerPubB64: string, peerKid?: string): Promise<Uint8Array> => {
    const t = await token(hem, `keymgmt:use:${kid}`) // background: a held token, never a prompt
    // HEM contact (imported -> has a kid): two-KID ECDH, both operands in-device.
    // Local / one-off contact (no kid): raw peer pubkey.
    return hem.ecdh(t, kid, peerKid ? { extKid: peerKid } : { pubkey: unb64(peerPubB64) })
  }
  // SPEC.md 4.3: every derivation runs in the device (firmware 1.3); the
  // label, the context and L go there and the pair secret never comes back.
  // The raw `ecdh` above is what is left for the DHs that need the bytes.
  const { derive, deriveMany } = hemDerivation(
    async (peer, items) => hem.ecdhHkdf(await token(hem, `keymgmt:use:${kid}`), kid, { ...peer, items }),
    unb64,
  )
  return { handle, pub, ecdh, derive, deriveMany }
}

/**
 * Rewrite the handle on a HEM identity.
 *
 * One `updateKey` on the IK: the label its owner reads in the device, and the
 * §4.2 self-DESCR the sign-in picker parses. Nothing else moves, and that is
 * the whole reason this is cheap - `KID = SHA-1(pub)` is a function of the KEY,
 * so the contacts scoped to this identity, its group markers and every local
 * record keyed by it stay exactly where they were. It is the dividend of having
 * moved per-identity state off the handle and onto the KID.
 *
 * What it does NOT do is tell anybody. A contact holds the name THEY gave you,
 * locally, by the same rule that makes `renameContact` a local act - so this
 * changes the header, the name inside invites and knocks sent from now on, and
 * the device label. People who already added you go on calling you what they
 * called you.
 */
export function hemRenameIdentity(hem: any, kid: string) {
  return async (handle: string) => {
    const descr = buildSelfDescr(handle) // byte-safe: the handle is sliced to SELF_NAME_MAX
    const tok = await token(hem, 'keymgmt:upd', { kind: 'self-rename', detail: handle })
    await hem.updateKey(tok, kid, selfLabel(handle), descr) // a string is sent as its UTF-8 bytes
  }
}

/**
 * Admin group keys minted INSIDE a HEM (§8, bucket A).
 *
 * What changes versus bucket B: `GK_priv` is generated in the HSM and never
 * exists here, the roster-MAC ECDH runs in the device, and the §10 snapshot
 * stores a KID instead of the scalar — so a stolen cache yields a reference
 * that is useless without the HEM, where before it yielded the key itself.
 *
 * HSM traffic is deliberately small and bounded:
 *   - group creation: one `createKeyPair`, which returns the public key with
 *     the KID. Once per group, ever.
 *   - roster MAC: one `ecdh` per member, memoised by the group engine and
 *     epoch-independent, so a membership change costs one call per NEW member
 *     and nothing at all for everyone already there.
 * The tokens are scoped per KID as the HEM requires; with a password the cached
 * derived key signs them (no re-prompt), with the phone they are asked as an
 * admin action (`group-admin`) - the person is changing the group.
 */
export function hemGkBackend(hem: any, adminKid?: string): GkBackend {
  const use = (kid: string) => token(hem, `keymgmt:use:${kid}`, { kind: 'group-admin' })
  const readPub = pubKeyReader(hem)
  const fromKid = (kid: string): AdminGk => {
    const dh = async (peerPub: Uint8Array): Promise<Uint8Array> => hem.ecdh(await use(kid), kid, { pubkey: peerPub })
    // The roster-MAC key rk_i = HKDF(ECDH(GK, IK_i), gid||epoch, label) is
    // derived in the device: ECDH(GK, IK_i) never leaves the HSM.
    const { derive } = hemDerivation(async (peer, items) => hem.ecdhHkdf(await use(kid), kid, { ...peer, items }), unb64)
    return { kid, dh, derive: (label, peerPub, ctx, len) => derive(label, b64(peerPub), ctx, len) }
  }
  return {
    adminKid,
    fromKid,
    async create(label: string, descr: string) {
      const gen = await token(hem, 'keymgmt:gen', { kind: 'group-create' })
      // The device hands the new public key back with the KID, so creating a
      // group is one call; a reply without it falls back to reading the key.
      const k = await hem.createKeyPair(gen, label, 'CURVE25519', { descr, returnPubkey: true })
      const pub: Uint8Array = k.pubkey ?? unb64(await readPub(k.kid))
      return { gk: fromKid(k.kid), pub }
    },
    // The roster blob is stale the moment the roster moves, and a stale blob
    // reconstructs the OLD member set on a recovering device. One call per
    // membership change — not per member.
    async setMarker(kid: string, label: string, descr: string) {
      await hem.updateKey(await token(hem, 'keymgmt:upd', { kind: 'group-admin' }), kid, label, descr)
    },
    // Dissolving a group takes its marker with it: the portable group list is
    // exactly the set of GK entries, so leaving one behind would keep listing a
    // group nobody can rejoin.
    async destroy(kid: string) {
      await hem.deleteKey(await token(hem, 'keymgmt:del', { kind: 'group-admin' }), kid)
    },
    // A MEMBER's half of the same story: importing GK_pub is what makes being in
    // a group survive this browser. The device stores a public key and a marker
    // and nothing else — `group_secret` and the sender keys stay client-side and
    // forward-secret, so what this recovers is the group's existence, not a word
    // anyone said in it.
    async importPub(pub: Uint8Array, label: string, descr: string, name?: string) {
      // Someone else added us, but the record is ours: a phone session asks for
      // keymgmt:imp naming the group. A refusal leaves writeMemberMarker false and
      // the group working from the cache, without a record that outlives it.
      const imp = await token(hem, 'keymgmt:imp', { kind: 'group-join', detail: name })
      const r = await hem.importPublicKey(imp, label, 'CURVE25519', pub, { descr })
      // Older firmware answers an import with nothing useful; the KID is derived
      // from the key's content, so it is the same value either way.
      return String(r?.kid ?? await hemKid(pub))
    },
    // The portable group list. `MARKER_SEARCH` matches every generation, so a
    // marker written by an older build still turns up here — it simply fails to
    // parse and is skipped, which is what a generation digit is for.
    // GK_pub is what yields the group id. The search hands it back on a device
    // with the `pubkey_in_search` policy; without it, one read per group.
    // Every page: a device holding more than 15 markers used to lose the rest.
    async listMarkers() {
      const listTok = await token(hem, 'keymgmt:list')
      const out: Array<{ kid: string; pub: Uint8Array; descr: string }> = []
      for await (const k of hem.searchKeysAll(listTok, MARKER_SEARCH, { returnPubkey: true })) {
        const text = descrText(k.description)
        if (!text) continue
        try {
          out.push({ kid: String(k.kid), pub: k.pubkey ?? unb64(await readPub(k.kid)), descr: text })
        } catch { /* a key we cannot read is not a group we can rejoin */ }
      }
      return out
    },
  }
}

/**
 * Software identity in the browser (dev / no-HEM): a WebCrypto X25519 keypair
 * persisted via injected load/save (per-tab sessionStorage for testing). Same
 * Identity contract; ECDH via crypto.subtle X25519. Not HSM-anchored — for
 * testing and users without a HEM. Interoperates with HEM identities (X25519).
 */
export async function browserSoftwareIdentity(handleHint: string, load: () => string | null, save: (v: string) => void): Promise<Identity> {
  const subtle = globalThis.crypto.subtle
  let handle: string, pub: string, privJwk: JsonWebKey
  const saved = load()
  if (saved) {
    const d = JSON.parse(saved); handle = d.handle; pub = d.pub; privJwk = d.priv
  } else {
    const kp = (await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair
    pub = b64(new Uint8Array(await subtle.exportKey('raw', kp.publicKey)))
    privJwk = await subtle.exportKey('jwk', kp.privateKey)
    handle = handleHint
    save(JSON.stringify({ handle, pub, priv: privJwk }))
  }
  const priv = await subtle.importKey('jwk', privJwk, { name: 'X25519' }, false, ['deriveBits'])
  const ecdh = async (peerPubB64: string) => {
    const peerPub = await subtle.importKey('raw', unb64(peerPubB64), { name: 'X25519' }, false, [])
    return new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: peerPub }, priv, 256))
  }
  return { handle, pub, ecdh, derive: deriveOverEcdh(ecdh) }
}

// ---- contact book (peer pubkeys) ----------------------------------------
export interface Contact { name: string; pub: string; kid?: string; source: 'hem' | 'local' }
export interface ContactBook {
  list(): Promise<Contact[]>
  add(name: string, pubB64: string): Promise<void>
  remove(c: Contact): Promise<void>
  /**
   * Change a contact's display name, keeping the key it names.
   *
   * Not add()+remove(): on a HEM that would delete and re-import the key, and
   * the KID is not decoration — it is the roster hint in a group marker (§8)
   * and the operand of a two-KID ECDH. Rewriting the DESCR keeps the identity
   * and costs one call instead of two.
   */
  rename(c: Contact, name: string): Promise<void>
}


/**
 * A token that can read ANY public key, instead of one per key.
 *
 * Reading a key (`getKeyPublicInfo`) accepts `keymgmt:use:<KID>`, and that scope is
 * per-key: loading ten contacts meant ten authorisations, each of them two round
 * trips (a challenge, then the signed assertion) at about 2.5 s. In a measured
 * sign-in the token requests were 43% of all device time, and two of the four
 * existed only to read a public key.
 *
 * `keymgmt:get` is KID-independent — one token, every public key. Firmware that
 * does not know it refuses, so the first attempt decides and the answer is
 * remembered for the session: a device that wants the narrow scope pays what it
 * always paid, and one that does not stops paying per contact.
 *
 * Reading a PUBLIC key is the one operation where a broad scope costs nothing to
 * give away: what it authorises is handing out material that is public by
 * definition. The narrow scopes that matter — `use:<KID>` for an ECDH, `imp`,
 * `del` — are untouched.
 */
export function pubKeyReader(hem: any): (kid: string) => Promise<string> {
  let broad: boolean | null = null // null = not yet known for this device
  return async (kid: string) => {
    // A phone session reads a key it already has the per-key scope for (its own
    // IK, at sign-in) without asking the phone for the broad one.
    const own = `keymgmt:use:${kid}`
    if (!canSilently(hem, 'keymgmt:get') && canSilently(hem, own)) {
      const { pubkey } = await hem.getKeyPublicInfo(await token(hem, own), kid)
      return b64(pubkey)
    }
    if (broad !== false) {
      try {
        // Session-class: a device without `pubkey_in_search` needs it for every contact.
        const tok = await token(hem, 'keymgmt:get', { kind: 'read-keys' })
        const { pubkey } = await hem.getKeyPublicInfo(tok, kid)
        broad = true
        return b64(pubkey)
      } catch (e: any) {
        if (broad === true) throw e // it worked before; this is a real failure
        broad = false               // the device wants the per-key scope
      }
    }
    const tok = await token(hem, own)
    const { pubkey } = await hem.getKeyPublicInfo(tok, kid)
    return b64(pubkey)
  }
}

/**
 * Take, in one authorisation, the tokens a signed-in HEM session asks for
 * first: the contact search, the public-key read and the identity's own ECDH.
 * Each separate scope is a challenge and a signed assertion against the device
 * (a sign-in trace measured ~2.5 s apiece); the SDK caches a token under every
 * scope it holds, so the later `token(hem, <one of these>)` calls
 * are answered locally. A device that refuses the combination costs nothing:
 * the calls ask one scope at a time, as before.
 */
/** Every item of an async iterator, in order - `Array.fromAsync` without
 *  needing a webview new enough to have it (Chrome 121, Safari 16.4). */
export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const x of it) out.push(x)
  return out
}

export async function hemWarmTokens(hem: any, kid: string): Promise<void> {
  if (authOf(hem)?.mode === 'remote') return // the phone's sign-in push already took the session scopes
  try { await hem.authorizePassword(null, ['keymgmt:list', 'keymgmt:get', `keymgmt:use:${kid}`]) } catch { /* per-scope then */ }
}

/**
 * The contact's key is already in this HEM, under a DIFFERENT identity.
 *
 * A device refuses to hold one public key twice whatever DESCR it sits under —
 * `KID` indexes the key's *content* — so a contact belongs to exactly one
 * identity per device (§4 Proposal). Raised BEFORE the device is touched, so the
 * app can say who holds them instead of surfacing an import failure.
 */
export class ContactHeldByOtherIdentity extends Error {
  // Fields written out rather than declared as constructor parameters: Node
  // strips types, it does not compile them, and a parameter property is syntax
  // it refuses outright.
  readonly ownerKid: string
  readonly ownerHandle: string | null
  readonly contactKid: string
  constructor(ownerKid: string, ownerHandle: string | null, contactKid: string) {
    super(`this key is already a contact of ${ownerHandle ?? ownerKid.slice(0, 8)}`)
    this.name = 'ContactHeldByOtherIdentity'
    this.ownerKid = ownerKid
    this.ownerHandle = ownerHandle
    this.contactKid = contactKid
  }
}

/**
 * HEM-backed contact book for ONE identity: peers live in the HSM as CURVE25519
 * public keys under `ETSEIC:peer1,<ownerKid>,<name>` — HSM-anchored + portable
 * (same HEM elsewhere = same contacts), and scoped, because `key_search` matches
 * an anchored prefix and `ownerKid` precedes the name.
 *
 * `ownerKid` is the KID of this identity's own IK entry: an id that already
 * exists, is derived from the key's content, and therefore needs neither storage
 * nor a migration to be portable.
 *
 * The search returns the public keys on a device with the `pubkey_in_search`
 * policy; without it, one read per contact (`pubKeyReader`). Every page is read -
 * the first page alone stopped at 15 contacts.
 */
export function hemContactBook(hem: any, ownerKid: string): ContactBook {
  const readPub = pubKeyReader(hem)
  /** Who owns the key with this KID, if anyone — one broad search, add path only. */
  const findOwner = async (contactKid: string): Promise<{ ownerKid: string } | null> => {
    const listTok = await token(hem, 'keymgmt:list')
    for await (const k of hem.searchKeysAll(listTok, peerSearchPrefix())) {
      if (String(k.kid).toLowerCase() !== contactKid) continue
      const owner = parsePeerDescr(k.description)?.ownerKid
      return owner ? { ownerKid: owner } : null
    }
    return null
  }
  /** The handle of an identity on this device, for the message. Null if it has none. */
  const handleOf = async (kid: string): Promise<string | null> => {
    try {
      const listTok = await token(hem, 'keymgmt:list')
      for await (const k of hem.searchKeysAll(listTok, SELF_PREFIX)) {
        if (String(k.kid).toLowerCase() === kid) return parseSelfDescr(k.description)?.handle ?? null
      }
      return null
    } catch { return null }
  }

  return {
    async list() {
      const listTok = await token(hem, 'keymgmt:list')
      const out: Contact[] = []
      for await (const k of hem.searchKeysAll(listTok, peerSearchPrefix(ownerKid), { returnPubkey: true })) {
        const pub = k.pubkey ? b64(k.pubkey) : await readPub(k.kid)
        out.push({ name: parsePeerDescr(k.description)?.name || '(?)', pub, kid: k.kid, source: 'hem' })
      }
      return out
    },
    async add(name: string, pubB64: string) {
      const descr = buildPeerDescr(ownerKid, name)
      if (!descr) throw new Error('add: this identity has no usable KID')
      // The collision is predictable without touching the device, because the KID
      // is SHA-1 of the very public key we are holding. Checking first turns a
      // firmware error into a sentence about which identity already has them.
      const contactKid = await hemKid(unb64(pubB64))
      const held = await findOwner(contactKid)
      if (held && held.ownerKid !== ownerKid) {
        throw new ContactHeldByOtherIdentity(held.ownerKid, await handleOf(held.ownerKid), contactKid)
      }
      const impTok = await token(hem, 'keymgmt:imp', { kind: 'contact-add', detail: name })
      await hem.importPublicKey(impTok, peerLabel(name), 'CURVE25519', unb64(pubB64), { descr })
    },
    async remove(c: Contact) {
      if (!c.kid) return
      const delTok = await token(hem, 'keymgmt:del', { kind: 'contact-del', detail: c.name })
      await hem.deleteKey(delTok, c.kid)
    },
    async rename(c: Contact, name: string) {
      if (!c.kid) throw new Error('rename: this contact has no HEM key')
      const descr = buildPeerDescr(ownerKid, name)
      if (!descr) throw new Error('rename: this identity has no usable KID')
      const updTok = await token(hem, 'keymgmt:upd', { kind: 'contact-rename', detail: name })
      // Both fields, always: the label is a caption the device shows and the
      // DESCR is what the client reads, and a rename that moved only one of them
      // would leave the two disagreeing about the same contact.
      await hem.updateKey(updTok, c.kid, peerLabel(name), descr)
    },
  }
}

/**
 * Local contact book (browser-only / one-off): peers kept in injected
 * load/save storage (e.g. localStorage). Nothing leaves the device, nothing is
 * written to the HEM. ECDH still works — it only needs the raw peer pubkey.
 */
export function localContactBook(load: () => Array<{ name: string; pub: string }>, save: (list: Array<{ name: string; pub: string }>) => void): ContactBook {
  return {
    async list() { return load().map((c) => ({ name: c.name, pub: c.pub, source: 'local' as const })) },
    async add(name: string, pubB64: string) {
      const l = load().filter((c) => c.name !== name)
      l.push({ name, pub: pubB64 })
      save(l)
    },
    async remove(c: Contact) { save(load().filter((x) => x.name !== c.name)) },
    async rename(c: Contact, name: string) {
      // Keyed by pub, not by name: renaming to a name that already exists must
      // move THIS contact, not silently merge it with the other one.
      save(load().map((x) => (x.pub === c.pub ? { ...x, name } : x)))
    },
  }
}

export interface ContactManager {
  list(): Promise<Contact[]>
  add(name: string, pubB64: string, persistent: boolean): Promise<void>
  remove(c: Contact): Promise<void>
  rename(c: Contact, name: string): Promise<void>
}

/**
 * Merge a permanent (HEM) and a local book into one: `list()` concatenates both,
 * `add(..., persistent)` routes (HEM vs local), `remove(c)` routes by `c.source`.
 */
export function mergedContactBook(hem: ContactBook, local: ContactBook): ContactManager {
  return {
    async list() { return [...(await hem.list()), ...(await local.list())] },
    add(name: string, pubB64: string, persistent: boolean) { return (persistent ? hem : local).add(name, pubB64) },
    remove(c: Contact) { return (c.source === 'hem' ? hem : local).remove(c) },
    rename(c: Contact, name: string) { return (c.source === 'hem' ? hem : local).rename(c, name) },
  }
}

/** A ContactManager with only a local backend (software identities have no HEM). */
export function localOnlyManager(local: ContactBook): ContactManager {
  return {
    list: () => local.list(),
    add: (name: string, pubB64: string, _persistent: boolean) => local.add(name, pubB64),
    remove: (c: Contact) => local.remove(c),
    rename: (c: Contact, name: string) => local.rename(c, name),
  }
}

/**
 * Derive the day's room for a pair: the topic (§5) plus the content keys.
 *
 * Rendezvous and content use the identity differently: topic and Announce MAC
 * key are derived through the identity backend from `ECDH(IK_a, IK_b)`
 * (lib/derive.ts), while content is sealed by a per-peer EH-2 handshake +
 * ratchet negotiated inside the room (§6–7). The pair secret is used ONLY for
 * rendezvous; the message keys never derive from it.
 */
export async function deriveRoom(
  id: Identity,
  peer: Peer,
  p: RoomParams,
  eh2: { onState?: Eh2Options['onState']; ratchet?: Eh2Options['ratchet']; rv?: { topic: string; macKey: CryptoKey } } = {},
): Promise<{ topic: string; keys: RoomKeys }> {
  // `rv` may be supplied by a caller that already derived the day's keys (the
  // session memoises them per contact and day, so the presence watch, the
  // rotation offset and the room share one set of device calls).
  const { topic, macKey } = eh2.rv ?? await derivePresence(id, peer, p)
  // The EH-2 DHs run against the peer's EPHEMERAL keys, so no contact `kid`
  // here — just our IK against raw public keys, derived through the backend (§4.3, §6.2).
  // The DH with our IK goes through the identity backend's derivation (a HEM
  // runs the HKDF in the device; spec 4.0), so EH-2 never asks it for a raw DH.
  const ik = dhFromEcdh(id.pub, (peerPubB64) => id.ecdh(peerPubB64), (label, peerPubB64, salt, len) => deriveWith(id, label, peerPubB64, salt, len))
  const { rv: _rv, ...rest } = eh2
  return { topic, keys: { macKey, eh2: { ik, peerIkPub: unb64(peer.pub), ...rest } } }
}

/**
 * The rendezvous half of a pair room, without the EH-2 keys — all the light
 * presence layer needs (`lib/presence.ts`): the pair topic to subscribe to and
 * the Announce MAC key. Two derivations through the identity backend, no raw
 * pair secret in the caller's hands.
 */
export async function derivePresence(id: Identity, peer: Peer, p: RoomParams): Promise<{ topic: string; macKey: CryptoKey }> {
  const ctx = paramsInfo(p)
  // One ECDH, two outputs: one device call on a HEM.
  const [rv, mac] = await deriveManyWith(id, [{ label: RV_LABEL, ctx, len: 32 }, { label: ANNOUNCE_LABEL, ctx, len: 32 }], peer.pub, peer.kid)
  const topic = topicFromMaterial(rv)
  const macKey = await announceKeyFromMaterial(mac)
  return { topic, macKey }
}

/** The pair's rotation instant (§5.4), through the identity backend. */
export async function deriveRotationOffset(id: Identity, peer: Peer, p: RoomParams): Promise<number> {
  return offsetFromMaterial(await deriveWith(id, ROTATION_LABEL, peer.pub, rotationCtx(p.networkId), 4, peer.kid))
}

/**
 * The presence topic + MAC key from a pair secret held in the clear - the
 * REFERENCE derivation `test/derive.test.ts` checks `derivePresence` against.
 * Production never holds `ss`: the watch derives through the identity backend
 * (`derivePresence`) and caches the day's values.
 */
export async function presenceFromSecret(ss: Uint8Array, p: RoomParams): Promise<{ topic: string; macKey: CryptoKey }> {
  return { topic: await topicFromSecret(ss, p), macKey: await announceMacKey(ss, p) }
}

/**
 * The self-topic (§5.2): the same derivation as a pair topic, with ourselves as
 * the peer. `ss = ECDH(IK, IK_pub)` is computable only by the holder of that IK,
 * so the topic and its Announce key are ours alone — which is what makes
 * anything valid on it another window of *us* (§9.1).
 */
export async function deriveSelfRoom(id: Identity, p: RoomParams): Promise<{ topic: string; macKey: CryptoKey }> {
  return derivePresence(id, { pub: id.pub }, p)
}

const TYPING_STOP_MS = 4_000 // stop "typing" after this idle gap
const AWAY_MS = 60_000 // go "away" after this much no activity
const FLUSH_MS = 250 // let the leave reach the relay before teardown

export interface OpenOpts extends ChatOpts {
  relay: string
  /** See `SessionOpts.relays` — ordered relay candidates for failover (libp2p). */
  relays?: string[]
  /** See `SessionOpts` — which libp2p surface the session runs on. */
  transport?: 'libp2p' | 'light'
  params?: RoomParams
  webrtc?: boolean // enable the WebRTC direct data plane (browser only)
  /** STUN servers for the direct attempt. Derived from the node list by the
   *  front-end (`lib/ice.ts`) — a node runs STUN as part of being a node — so
   *  core does not know them and must not invent them. Absent or empty means
   *  host candidates only, which is right for a LAN pair and for `?stun=0`. */
  iceServers?: { urls: string }[]
  onWebrtcState?: (s: string) => void // WebRTC conn/ICE state (for a UI badge)
  /** Content may only travel on the direct channel; the node stays for
   *  discovery, handshake and signalling (`room.ts` contentDirectOnly). */
  directOnly?: boolean
  /**
   * Build the direct link some other way than `new RTCPeerConnection`. The
   * Linux desktop has no RTCPeerConnection in its webview and gets a channel
   * from the Tauri host instead (`net/webrtc-tauri.ts`); the engine does not
   * know which it is holding, and must not — only the front-end knows what
   * the platform can do.
   */
  makeLink?: typeof webrtcLink
  /** File transfer over the direct channel: offers, progress, the finished blob. */
  onXfer?: (e: XferEv) => void
  /** EH-2 handshake progress per peer (for a UI badge). */
  onSecurity?: Eh2Options['onState']
  /** Narration for a UI console (the engine never writes to one itself). */
  onLog?: ChatOpts['onLog']
  /** Delivery confirmations for the message status in the UI. */
  onDelivered?: ChatOpts['onDelivered']
  onUndelivered?: ChatOpts['onUndelivered']
  onLateDelivered?: ChatOpts['onLateDelivered']
  /**
   * Our own transport, as opposed to the peer's presence. `offline` means this
   * client currently has no way to reach the relay at all — a distinction the UI
   * had no way to draw, so a frozen laptop and a peer who left looked identical.
   */
  onLink?: (state: LinkState) => void
  /** Someone in the room is not this contact — usually a second tab on the same identity. */
  onForeign?: ChatOpts['onForeign']
  /**
   * Another window of THIS identity took the session over (§9.1). The transport
   * is already down and the ratchets are gone by the time this fires; the UI
   * should clear what it is showing and say where the session went (§9.2).
   * Omit it and the self-topic watch is not started at all.
   */
  onSessionTakenOver?: (byPeer: string) => void
}
export type LinkState = 'online' | 'reconnecting' | 'offline'

/** A read-only snapshot of the transport, for the Network tab. */
export interface NetStatus {
  transport: 'libp2p' | 'light'
  relay: string      // relay multiaddr
  self: string       // our ephemeral PeerId
  link: LinkState
  connected: boolean // at least one live connection
  peers: number      // live connections
  topics: string[]   // topics we are subscribed to (pair + self + groups)
}
export interface Conversation {
  peerId: string
  topic: string
  /** This pair's rotation offset in seconds-of-day (§5.4): the topic rotates at
   *  `UTC-midnight + rotationOffsetSec`, so the UI can show the pair's real next
   *  rotation instead of a global midnight. Equals `forcedRotationSec` when set.
   *  Optional because `openRoom` does not know it — `session.open` fills it in. */
  rotationOffsetSec?: number
  sendText(body: string, re?: QuoteRef): string // returns the sent message id (for reactions/replies)
  /** Send a message marked undelivered again, keeping its id. False = nothing to resend. */
  resend(id: string): boolean
  sendReaction(toId: string, emoji: string): void
  /** Replace the text of a message we sent (1:1 only, `lib/edits.ts`). Returns
   *  the correction's own id — delivery is tracked under it, so the UI can show
   *  whether the other side actually got it. */
  sendEdit(toId: string, body: string): string
  /** Ask for attention now. Not queued, not re-sent, not acknowledged. */
  sendKnock(): void
  /** Allow this contact to ring our phone (SPEC.md 7.6); tracked, returns the id. */
  sendRingGrant(cap: string, rk: string, exp: number): string
  /** Withdraw it; tracked, returns the id. */
  sendRingRevoke(): string
  /** Ask this contact for proof that its key is in a HEM (SPEC.md 7.7); tracked, returns the id. */
  sendAttestReq(nonce: string, eph: string): string
  /** Answer such a question - only after the person said yes; tracked, returns the id. */
  sendAttestRes(ref: string, a: { kind: 'hem'; jwt: string; crt?: string } | { kind: 'soft' }): string
  /** Hand a group's Sender-Key Distribution to this contact over the ratchet (§8). */
  sendGroupSkd(skd: SkdFields): void
  /** Ask this contact to hand ITS sender key for a group over again (§8 repair) —
   *  we hold none and cannot derive one. `gid` is base64, as in the SKD itself. */
  sendGroupSkdReq(gid: string, epoch: number): void
  /** Send a file's metadata — CID, key, manifest. The bytes were encrypted and
   *  uploaded before this; the store never sees any of these fields. */
  sendFile(f: FileMeta): string
  noteActivity(): void // UI calls on user input -> drives "typing" + resets "away"
  noteAway(): void // UI calls on blur/tab-hidden -> "away" now
  noteBack(): void // UI calls when the window comes back into view — "I'm back" without pretending to type
  refresh(): void | Promise<void> // UI calls when the tab becomes visible again (throttled/frozen)
  who(): string[]
  secured(): string[] // peers with a live EH-2 ratchet (empty in interim mode)
  /** Peers heard on this topic a moment ago by the presence watch (see room.ts seed). */
  seed(peers: Array<{ peer: string; at: number }>): void
  /** Move to `topic` in place (the pair's current rendezvous day). See room.ts retarget. */
  retarget(topic: string, macKey: CryptoKey): boolean
  /**
   * Send a file straight down the DataChannel, bypassing the store entirely
   * (`lib/xfer.ts`, SPEC.md §13.1). `'no-channel'` whenever content is
   * not already going direct — a transfer never falls back to the relay, where
   * it would be a slower copy of the store at ~1 MB/s of relay bandwidth.
   */
  offerFile(f: FileLike, body?: string): OfferResult
  /** Answer an incoming offer (`onXfer` reported it). */
  acceptFile(): void
  rejectFile(): void
  /** Stop a transfer in either direction; the peer is told. */
  cancelFile(): void
  /** Is a transfer possible right now — the question the UI asks the paperclip. */
  canTransfer(): boolean
  leave(): Promise<void> // presence:leave last-will + clean transport stop
}

/**
 * A client session: ONE transport, many rooms.
 *
 * Everything that is per-CLIENT rather than per-conversation lives here — the
 * libp2p node, the relay connection and its health, and the §9.1 self-topic
 * watch. Rooms are opened on top of it.
 *
 * That split is not tidiness. The previous shape built a whole node and a whole
 * relay connection *inside* `openConversation`, which was invisible while the UI
 * only ever held one chat: twenty contacts open at once would have meant twenty
 * nodes and twenty WebSockets to the same relay, for twenty topics that one
 * connection carries happily. It also duplicated the takeover watch per room,
 * when "one active session per identity" is by definition a per-identity thing.
 */
export interface ClientSession {
  /** Our ephemeral PeerId for this session. */
  readonly self: string
  /** Open a room with one contact on this session's transport. */
  open(peer: Peer, opts: RoomOpts): Promise<Conversation>
  /**
   * Start the LIGHT presence layer for a set of contacts: a subscribe+announce
   * watch each, so they can see us online and we them, with no handshake. A
   * contact is upgraded to a full conversation by `open`, or automatically when
   * their EH-2 frame arrives (`onWantsConversation` — the app opens the room).
   */
  watchContacts(contacts: Peer[], handlers: {
    onOnline?: (p: Peer) => void
    onOffline?: (p: Peer) => void
    onWantsConversation?: (p: Peer) => void
  }): Promise<void>
  /** Drop one contact's presence watch (e.g. it was removed). */
  unwatch(pub: string): void
  /**
   * Listen on one published invite's inbox (SPEC.md §5.7).
   *
   * Unlike `watchContacts` this is not about people we know: the topic is named
   * by a secret printed wherever the invite was published, so anybody who read
   * it can knock. A knock is a REQUEST and never a contact (§4.4) — this hands
   * one up, and whether it becomes a contact is the app's and the person's
   * decision, made against the fingerprint.
   *
   * One watch per published invite, sharing this session's single transport.
   * Retiring an invite is `stop()` on its watch: it unsubscribes, tells nobody,
   * cannot be refused, and leaves the other invites alone (§4.1).
   */
  watchInbox(inboxSecret: Uint8Array, handlers: {
    onKnock(k: InboxKnock): void
    onLog?(m: string): void
  }): InboxWatch
  /**
   * Knock on somebody else's published invite — the Source's half of §2.
   *
   * Publish-only: this side does not join the topic, and gets no answer on it.
   * The reply, when there is one, is the other side simply appearing on the
   * pair topic, which this client could always derive. So "waiting" is an
   * ordinary contact that has not announced yet, and needs no new machinery.
   */
  /**
   * Knock on a published invite. Resolves with how many peers carried the frame
   * (null when the transport does not say). Zero is not an error - it means
   * nothing is listening on that topic from here, which is §4.7 - but it is the
   * difference between "sent" and "sent to nobody", so it is reported.
   */
  knock(inboxSecret: Uint8Array, invitePub: string, body: { name: string; note?: string }): Promise<number | null>
  /**
   * The public half of this identity's key for one invite (`k` in the link,
   * SPEC.md 4.2): derived, never stored, the same in every window and on every
   * device holding the identity. One identity-backend derivation per call.
   */
  inviteKeyPub(inboxSecret: Uint8Array): Promise<string>
  /** This identity's group manager (Sender Keys, §8) — createGroup / applySkd /
   *  skdFor / rekey. Incoming SKDs on any 1:1 room are applied to it automatically. */
  readonly groups: GroupManager
  /** Join an established group's topic (broadcast + dispatch). The group must
   *  already exist in `groups` (created here, or admitted from a received SKD). */
  openGroup(gidHex: string, handlers: GroupRoomOpts): Promise<GroupRoom>
  /**
   * The tab came back: re-dial if needed, then wake every open room. `awayMs`
   * is how long it was hidden; after a real absence the relay is asked, not
   * trusted (`resumeStep`).
   */
  refresh(awayMs?: number): Promise<void>
  /**
   * The platform says the network went away or came back (the browser's
   * `offline`/`online` events). Worth wiring: it is immediate and certain,
   * where everything else here has to infer it from silence — and a socket
   * that survives a Wi-Fi drop as a zombie infers it very slowly. Coming back
   * forces a hang-up and a fresh dial, because that zombie is still there.
   */
  setOffline(offline: boolean): void
  /**
   * Replace the failover candidate list on a LIVE session (libp2p only) — the
   * node editor is reachable after login, not just on the way in.
   *
   * A running connection is not torn down for a reorder: the new order simply
   * decides the next sweep, so preferring a different primary costs nothing
   * until something reconnects anyway. The exception is the node we are
   * actually on being dropped from the list — staying on a node the user just
   * removed is the one outcome that would make the editor a lie — so that case
   * hangs up and re-dials immediately.
   */
  setRelays(list: string[]): void
  /** A read-only transport snapshot for the Network tab (relay, link, topics...). */
  netStatus(): NetStatus
  /** Stop every room and the transport. */
  close(): Promise<void>
}

export interface SessionOpts {
  /** libp2p relay multiaddr. */
  relay: string
  /**
   * A stable libp2p key (protobuf bytes, lib/netkey.ts) - ONLY for a network
   * whose profile admits devices by list. Absent: a fresh key, a new PeerId
   * every session, as everywhere else.
   */
  peerKey?: Uint8Array
  /**
   * Ordered relay candidates for failover (libp2p only). When set, every dial —
   * the first one and every re-dial — sweeps this list from the top and the
   * first node that connects wins, so an unreachable or hung node falls through
   * to the next. Sweeping from the top means the primary (index 0) is preferred:
   * once it recovers, the next re-dial returns to it. `relay` stays the
   * single-node shorthand and the fallback when this is empty. Because the
   * relays are meshed, failing over does NOT partition users (a client on the
   * fallback still reaches everyone), which is what makes this safe.
   */
  relays?: string[]
  /**
   * Where admin group keys are minted (§8 GK). `hemGkBackend(hem)` puts GK_priv
   * in the HSM; omitted, groups fall back to a software scalar. The front-end
   * decides, because only it knows whether this identity has a HEM behind it.
   */
  gkBackend?: GkBackend
  /**
   * The network this session derives its topics for (5.1 `network_id`). The
   * shipped app compiles it in (`EC_NETWORK` at build time, `main` by
   * default); the terminal client takes `--network`. Independent networks are
   * disjoint by derivation, so two clients on different ids never meet even
   * on one node. `params`, when given, carries it instead.
   */
  networkId?: string
  /**
   * Which libp2p surface carries rendezvous, presence and signalling: the
   * light pick/push stream (`net/light.ts`, the default in the app) or a full
   * GossipSub peer. Same relays either way.
   */
  transport?: 'libp2p' | 'light'
  /**
   * The relay refused a topic (light transport only -- the first refusal in the
   * system that is said rather than silent). GossipSub never reports this.
   */
  onRefused?: (topic: string) => void
  /** Decoy subscriptions (SPEC.md 5.10, lib/decoy.ts): on unless false. */
  decoys?: boolean
  /** Test seam: the transport node this session runs on, e.g. to break it on purpose. */
  onTransport?: (node: any) => void
  /** Test seam: the presence watches' heartbeat (default 15 s; a hidden tab or phone stretches it to 60 s). */
  presenceHeartbeatMs?: number
  /** Test seam: false turns off handing the watch's heard peers to a new room (presence.ts seen). */
  presenceHints?: boolean
  /** Test seam: how often a room pinned to an old rendezvous day is checked (default 60 s). */
  realignEveryMs?: number
  params?: RoomParams
  /**
   * Force every pair to rotate its topic at this second-of-day (UTC) instead of
   * the per-pair `rotationOffsetSec` (§5.4). For testing the rollover on demand:
   * both ends set the same value (web `?rot=<hour>`) so they share a known
   * instant. Undefined = the real per-pair offset algorithm (the default).
   */
  forcedRotationSec?: number
  onLog?: ChatOpts['onLog']
  /** A group Sender-Key Distribution arrived over some 1:1 room (§8) and the
   *  engine TOOK it (a join, a rekey, or a member's sender key - a refused or
   *  stale copy is never reported). This lets the app react (surface the group,
   *  hand its own key back); the roster to show is `session.groups.roster(gid)`,
   *  not the envelope's. */
  onGroupSkd?: ChatOpts['onGroupSkd']
  /** A contact cannot open our group frames and asks for our sender key again.
   *  Unlike an SKD there is nothing for core to apply — answering means deciding
   *  whether they are in that group: `session.groups.isMember(gid, from)`, the
   *  attested roster, and `skdFor` refuses an outsider on its own as well. `from`
   *  is the sender's IK pub, as for `onGroupSkd` and for the same reason. */
  onGroupSkdReq?: ChatOpts['onGroupSkdReq']
  /** The day's rendezvous keys, when the caller already derived them — see `deriveRoom`. */
  rv?: { topic: string; macKey: CryptoKey }
  /** Our own transport state — see `LinkState`. */
  onLink?: (state: LinkState) => void
  /**
   * The active relay changed — a failover to a fallback node, or a return to the
   * preferred one. Carries the new relay multiaddr. Lets the app note it (toast,
   * repaint the Network tab). Not fired when the first dial lands on the primary.
   */
  onRelay?: (addr: string) => void
  /**
   * Choose the node by load (libp2p/light only): read every node's announced
   * load from the node we reached, move once at login if a second random
   * choice is lighter by MOVE_GAP, and later only under hysteresis (lib/nodepick.ts).
   */
  loadBalance?: boolean
  /** Capacity weights by node key ('bs1'), for the second choice. Missing = 1. */
  nodeWeights?: Record<string, number>
  /** How a relay address maps to the name it announces under. Default: `nodeKey`. */
  nodeKeyOf?: (addr: string) => string
  /**
   * Another window of THIS identity appeared, so both stand down (§9.1). By the
   * time this fires the transport is gone and every room is stopped; the UI
   * should clear what it shows. Omit it and the self-topic watch is not started.
   */
  onSessionTakenOver?: (byPeer: string) => void
}

/** Per-room options: everything in OpenOpts that is not about the transport. */
export type RoomOpts = Omit<OpenOpts, 'relay' | 'params' | 'onLink' | 'onSessionTakenOver'>

const REDIAL_BACKOFF = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000]
const DIAL_TIMEOUT_MS = 8_000
/** Away at least this long and the connection is asked, not trusted. */
export const PROBE_AFTER_AWAY_MS = 60_000
/** How long the relay gets to answer that question. */
export const PROBE_TIMEOUT_MS = 3_000

/**
 * What to do when the app comes back on screen (`refresh`). Coming back from a
 * long background (Android, 2026-11-12: ten hours, then a minute of
 * "reconnecting") the transport is in one of two traps, and each used to cost
 * up to half a minute:
 *   - a re-dial is already under way and SLEEPING in its backoff (up to 30 s,
 *     and a frozen timer only resumes with the app) -> `wake` it now;
 *   - the connection looks alive and is not: nothing has noticed yet, and the
 *     rooms' isolation detector needs two silent heartbeats -> after a real
 *     absence, `probe` it, and re-dial if the relay does not answer.
 * A short absence (a glance at another app) is trusted, so returning costs no
 * round trip.
 */
export function resumeStep(s: { redialing: boolean; connected: boolean; awayMs: number; canProbe: boolean }): 'wake' | 'redial' | 'probe' | 'none' {
  if (s.redialing) return 'wake'
  if (!s.connected) return 'redial'
  if (s.canProbe && s.awayMs >= PROBE_AFTER_AWAY_MS) return 'probe'
  return 'none'
}

/** A backoff wait that `wake()` cuts short; `wake` with nothing waiting does nothing. */
export function wakeableWait() {
  let cut: (() => void) | null = null
  return {
    wait(ms: number): Promise<void> {
      return new Promise<void>((resolve) => {
        const done = () => { clearTimeout(t); if (cut === done) cut = null; resolve() }
        const t = setTimeout(done, ms)
        cut = done
      })
    },
    /** True if a wait was running and is now over. */
    wake(): boolean { const c = cut; if (!c) return false; c(); return true },
  }
}

/**
 * Try each relay candidate in order; the first that connects wins and its addr
 * is returned. A per-dial timeout (an AbortSignal per candidate) means a node
 * that hangs rather than fast-fails — exactly the "operation was aborted"
 * behaviour a blocked path shows — falls through to the next instead of
 * stalling the whole sweep. Throws the last error if none connect. Pure over an
 * injected `dialOne`, so the failover order and time-out fall-through are unit
 * tested without a real transport.
 */
export async function failoverDial(
  candidates: string[],
  dialOne: (addr: string, signal: AbortSignal) => Promise<void>,
  timeoutMs: number = DIAL_TIMEOUT_MS,
): Promise<string> {
  let lastErr: unknown
  for (const addr of candidates) {
    try { await dialOne(addr, AbortSignal.timeout(timeoutMs)); return addr }
    catch (e) { lastErr = e }
  }
  throw lastErr ?? new Error('failoverDial: no relay candidates')
}

/** The rendezvous parameters a session runs with: explicit `params`, else the network id and today. */
export function sessionParams(opts: Pick<SessionOpts, 'params' | 'networkId'>): RoomParams {
  return opts.params ?? { networkId: opts.networkId || 'main', dateUTC: todayUTC() }
}

export async function startSession(id: Identity, opts: SessionOpts): Promise<ClientSession> {
  const log = opts.onLog ?? (() => {})
  const params = sessionParams(opts)
  // Group Sender Keys (§8). Incoming SKDs on any 1:1 room feed this; `openGroup`
  // joins a group's topic. The manager is identity-scoped, like the self-topic watch.
  const groups = new GroupManager(id, params, opts.gkBackend)
  const dialT0 = Date.now()
  // Relay candidates for failover (libp2p only). `relays` first, else the single
  // `relay`. `activeRelay` tracks whichever we last connected through — netStatus
  // reports it, and the app shows which node is live.
  // `let`, not `const`: the node editor can replace this on a live session
  // (`setRelays`). Every dial reads it fresh, so a change lands on the next sweep.
  // A refused topic: a refused DECOY just goes; a refused REAL topic means the
  // node is full, and cover traffic must not keep a slot a room needs.
  const refused = (t: string) => {
    if (decoys?.isDecoy(t)) { log(`node refused a decoy topic - dropping decoys`) }
    else opts.onRefused?.(t)
    decoys?.yieldAll('the node refused a topic')
  }
  let candidates = (opts.relays?.length ? opts.relays : [opts.relay]).filter(Boolean)
  if (candidates.length === 0) throw new Error('startSession: no relay to dial')
  let activeRelay = candidates[0]
  // 'light' dials the same relays and fails over the same way; only the
  // pubsub surface is pick/push instead of GossipSub (net/light.ts).
  const node: any = opts.transport === 'light'
      ? await createLightPeer({
        onLog: opts.onLog, onRefused: (t: string) => refused(t), peerKey: opts.peerKey,
        // A stream that ended on a live connection: re-open it, a moment later
        // so an attach already under way can finish first.
        onPickClosed: () => {
          const t = setTimeout(() => {
            if (closed || redialing || connected()) return
            log('pick stream lost on a live connection — re-opening it')
            void reconnect()
          }, 1_500)
          ;(t as any).unref?.()
        },
      })
      : await createPeer(opts.peerKey)
  opts.onTransport?.(node)
  /**
   * Dial, or re-dial: sweep the relay
   * candidates (first that connects wins) and remembers which one, so a dead or
   * hung primary fails over to the next and a recovered primary is preferred again.
   */
  const redial = async () => {
    const connectedTo = await failoverDial(candidates, (addr, signal) => dial(node, addr, { signal }))
    if (connectedTo !== activeRelay) {
      log(`failover: connecting via ${connectedTo.slice(0, 46)}...`)
      activeRelay = connectedTo
      opts.onRelay?.(connectedTo)
    }
  }
  // The FIRST dial must be as resilient as re-dialing. A phone on a flaky/slow
  // mobile link — or one whose battery saver is throttling the tab — routinely
  // drops the opening connection, and a single attempt turned that into a hard
  // "login failed, refresh". Retry with backoff (~15 s budget), then surface the
  // error so a genuinely unreachable relay still fails rather than hanging.
  {
    const FIRST_DIAL_BACKOFF = [500, 1_000, 2_000, 4_000, 8_000]
    for (let i = 0; ; i++) {
      try { await redial(); break } catch (e: any) {
        if (i >= FIRST_DIAL_BACKOFF.length) throw e
        log(`initial dial failed (${e?.message ?? e}) — retry ${i + 1}/${FIRST_DIAL_BACKOFF.length} in ${FIRST_DIAL_BACKOFF[i]} ms`)
        await new Promise((r) => setTimeout(r, FIRST_DIAL_BACKOFF[i]))
      }
    }
  }
  const self = node.peerId.toString()
  // `?debug=2`: every frame at the node edge, both ways (lib/protolog.ts
  // `wire`). Tapped HERE, on the session's one pubsub surface, so it sees the
  // same thing whichever transport is under it -- GossipSub or pick/push -- and
  // every topic: pair, self, group, inbox.
  if (protoWireOn()) {
    const ps = node.services.pubsub
    ps.addEventListener('message', (evt: any) => {
      const o = origin(evt)
      wlog('<-', 'node', evt.detail.topic, o?.from ?? '', o?.data ?? evt.detail.data)
    })
    const publish = ps.publish.bind(ps)
    ps.publish = (topic: string, data: Uint8Array) => {
      const u = unwrap(data)
      wlog('->', 'node', topic, u?.from ?? '', u?.frame ?? data)
      return publish(topic, data)
    }
  }
  log(`session up over ${opts.transport === 'light' ? 'libp2p light (pick/push)' : 'libp2p'} in ${Date.now() - dialT0} ms as ${self.slice(0, 12)}...`)

  /** Every room open on this transport — refreshed, flushed and stopped together. */
  interface OpenRoom { refresh(): void; flushPending(): void; stop(): void; sendPresence(s: any): void }
  const rooms = new Set<OpenRoom>()

  // ---- the transport, watched out loud -------------------------------------
  // Losing the relay connection used to be invisible: rooms kept their state,
  // badges stayed green, presence took 90 s to expire, and messages went into a
  // socket that no longer existed. The only thing that noticed was the user,
  // once nothing had arrived for a while. So watch it, say so, and get back on
  // by ourselves instead of waiting for a tab to be focused.
  let link: LinkState = 'online'
  let redialing = false
  let closed = false
  const backoff = wakeableWait()
  const setLink = (s: LinkState) => {
    if (s === link) return
    link = s
    log(`link: ${s}`)
    opts.onLink?.(s)
  }
  // A light client is connected only while its pick stream is: a connection
  // without it carries nothing, and counting it as "online" is how a client
  // went deaf and mute with a green header (2026-09-29).
  const connected = () => {
    try { return node.getConnections().length > 0 && (node.pickConnected?.() ?? true) } catch { return false }
  }
  /**
   * `force` is for the case where the transport SAYS it is connected and is not:
   * the connection object is there, nothing has written to it since the network
   * went away, and waiting for `connected()` to turn false would mean waiting
   * for a TCP timeout. Hang up first, then dial.
   */
  const reconnect = async (force = false) => {
    if (redialing || closed) return
    redialing = true
    setLink('reconnecting')
    if (force) {
      for (const c of node.getConnections()) { try { await c.close() } catch {} }
    }
    for (let i = 0; !closed && !connected(); i++) {
      try {
        await redial()
        break
      } catch (e: any) {
        const wait = REDIAL_BACKOFF[Math.min(i, REDIAL_BACKOFF.length - 1)]
        log(`re-dial failed (${e?.message ?? e}) — again in ${wait} ms`)
        // Past the first few tries this is a machine with no network at all;
        // saying "offline" is more honest than an endless "reconnecting".
        if (i >= 2) setLink('offline')
        await backoff.wait(wait) // cut short by refresh(): the app came back on screen
      }
    }
    redialing = false
    if (closed) return
    if (connected()) {
      setLink('online')
      log('relay connection restored — announcing and flushing what is waiting')
      for (const r of rooms) { r.refresh(); r.flushPending() } // oldest first: an outage must not reorder a backlog
    }
  }
  node.addEventListener?.('connection:close', () => {
    if (!closed && !connected()) { log('lost the relay connection'); void reconnect() }
  })

  // ---- load-aware node choice (lib/nodepick.ts) -----------------------------
  // The node we reached replays every node's latest load the moment we ask
  // for LOAD_TOPIC (relay/load.mjs makeLoadCache), so the login decision is
  // taken within a second, before rooms have much to lose; after that only a
  // sustained overload moves anybody, and only a fraction at a time.
  let lbTimer: any = null
  if (opts.loadBalance) {
    const keyOf = opts.nodeKeyOf ?? nodeKey
    const loads = new Map<string, LoadReading>()
    // Which address of a node its readings came from: with a host listed under
    // its old and new PeerId, that is the one that answers (nodepick.ts).
    const liveAddr = new Map<string, string>()
    const weights = new Map(Object.entries(opts.nodeWeights ?? {}))
    let hotSince: number | null = null
    let lastMove = 0
    const keys = () => candidates.map(keyOf)
    const summary = () => [...loads.values()].sort((a, b) => a.node.localeCompare(b.node)).map((r) => `${r.node} ${r.pct}%`).join(', ') || 'no readings'
    // A reading names its node in its own body, so it is believed only from
    // that node: the publisher (GossipSub-signed, or named by our relay on the
    // light path) must be the PeerId in the candidate's multiaddr. Anyone else
    // on the topic - any full peer - could otherwise steer clients between
    // nodes. Readings dated ahead of us are dropped here too (loginChoice would
    // ignore them, but they would still displace the real one in `loads`).
    node.services.pubsub.addEventListener('message', (evt: any) => {
      if (evt.detail?.topic !== LOAD_TOPIC) return
      const r = decodeLoad(evt.detail.data)
      const from = evt.detail.from?.toString?.()
      if (r && loadFromItsNode(r, from, candidates, keyOf, Date.now())) {
        loads.set(r.node, r)
        liveAddr.set(r.node, publisherAddr(r, from, candidates, keyOf)!)
      }
    })
    node.services.pubsub.subscribe(LOAD_TOPIC)
    const moveTo = async (key: string, why: string) => {
      const addr = (liveAddr.get(key) && candidates.includes(liveAddr.get(key)!) ? liveAddr.get(key) : undefined)
        ?? candidates.find((a) => keyOf(a) === key)
      if (!addr || addr === activeRelay || closed) return
      lastMove = Date.now()
      log(`load: moving ${keyOf(activeRelay)} -> ${key} (${why})`)
      candidates = [addr, ...candidates.filter((a) => a !== addr)]
      await reconnect(true)
    }
    void (async () => {
      const t0 = Date.now()
      while (!closed && !loads.has(keyOf(activeRelay)) && Date.now() - t0 < 3_000) await new Promise((r) => setTimeout(r, 100))
      if (closed) return
      const cur = keyOf(activeRelay)
      const to = loginChoice(cur, keys(), loads, weights, Math.random(), Date.now())
      log(`load at login: ${summary()} -> ${to ? `moving to ${to}` : `staying on ${cur}`}`)
      if (to) await moveTo(to, `lighter by at least the gap at login`)
    })()
    lbTimer = setInterval(() => {
      if (closed || redialing) return
      const now = Date.now(), cur = keyOf(activeRelay), mine = loads.get(cur)
      if (mine && now - mine.at <= LOAD_STALE_MS && mine.pct >= HOT) { if (hotSince === null) hotSince = now } else hotSince = null
      if (now - lastMove < 10 * 60_000) return // one move per ten minutes, whatever happens
      const to = rebalanceChoice(cur, keys(), loads, hotSince, Math.random(), now)
      if (to) void moveTo(to, `${cur} at ${mine?.pct}% for ${Math.round((now - (hotSince ?? now)) / 1000)} s; ${summary()}`)
    }, 20_000)
    lbTimer.unref?.()
  }
  // Belt and braces: events can be missed (a frozen tab wakes with a socket that
  // is dead but never fired a close), so look for ourselves as well.
  const linkWatch = setInterval(() => {
    if (closed) return
    if (!connected()) void reconnect()
    else setLink('online')
  }, 10_000)
  ;(linkWatch as any).unref?.()

  // ---- presence layer (light): one subscribe+announce watch per contact -----
  // Being visible to N contacts is N cheap watches on one transport, NOT N
  // handshakes. A contact is upgraded to a full room only on demand (`open`) or
  // when their EH-2 frame arrives (`onWantsConversation`); on `leave` it drops
  // back to a watch.
  interface Watched { peer: Peer; watch: PresenceWatch }
  const presence = new Map<string, Watched>() // key = peer.pub
  /**
   * Topics an open room holds, counted: a presence watch must never unsubscribe
   * one of these (see PresenceOpts.keep). A background room and a light watch of
   * the same contact share the pair topic, and the watch's rotation used to
   * unsubscribe it from under the room.
   */
  const roomTopics = new Map<string, number>()
  const holdTopic = (t: string) => roomTopics.set(t, (roomTopics.get(t) ?? 0) + 1)
  const releaseTopic = (t: string) => { const n = (roomTopics.get(t) ?? 0) - 1; if (n > 0) roomTopics.set(t, n); else roomTopics.delete(t) }
  /**
   * Open conversations by contact, so a room pinned to an old rendezvous day
   * can be moved to the current one (2026-10-01: after one side reopened,
   * the pair met only through presence - orange both ways, no handshake -
   * until the side with the old room restarted too).
   */
  const openConvs = new Map<string, { conv: Conversation; peer: Peer }>()
  /** Move `pub`'s room to `dateUTC`'s topic (default: the pair's current day), if it is elsewhere. */
  const realign = async (pub: string, why: string, dateUTC?: string) => {
    const o = openConvs.get(pub); if (!o || closed) return
    const off = await offsetSecFor(o.peer)
    const day = dateUTC ?? rendezvousDay(nowMs(), off * 1000)
    const { topic, macKey } = await pairDay(o.peer, day)
    const old = o.conv.topic
    if (topic === old || openConvs.get(pub) !== o) return
    if (o.conv.retarget(topic, macKey)) {
      releaseTopic(old); holdTopic(topic)
      log(`conversation with ${pub.slice(0, 12)}... moved to the ${day} topic (${why})`)
    }
  }
  // The on-screen room has no presence watch to hear a handshake on the new
  // day, so also check once a minute: a room whose peer is not on its (old)
  // topic moves to the current one. A peer still there keeps it put - a live
  // conversation is never moved mid-sentence; it follows once one side leaves.
  const realignTimer = setInterval(() => {
    for (const [pub, o] of openConvs) if (o.conv.who().length === 0) void realign(pub, 'nobody on the old topic').catch(() => {})
  }, opts.realignEveryMs ?? 60_000)
  ;(realignTimer as any).unref?.()
  /** One per published invite; stopped with the session (SPEC.md §5.7). */
  const inboxes = new Set<InboxWatch>()
  // The day a contact's handshake arrived on, remembered until we open the room
  // so it lands on the exact rotating topic the handshake is using (see `open`).
  // Time-bounded: only an upgrade opened promptly should override today, never a
  // handshake seen hours ago on a since-rotated topic.
  const upgradeDate = new Map<string, { date: string; at: number }>()
  const UPGRADE_DATE_TTL = 5 * 60_000
  // Per-pair rotation offset (§5.4), in seconds-of-day. Stable per pair so it is
  // computed once (from the same ss as the topic) and cached; a forced override
  // (`?rot=<hour>`) skips the derivation entirely so both test ends share it.
  const offsetCache = new Map<string, number>()
  /**
   * The day's rendezvous keys of a pair - topic and Announce MAC key - once per
   * contact per day, through the identity backend (lib/derive.ts). No raw pair
   * secret is held by the session: what is memoised is the material of a day,
   * so a leak of this memory costs that day's linkability, not every day's
   * until the identity key rotates.
   *
   * Three things want the keys - the presence watch, the rotation offset and
   * opening the room - and on a HEM every derivation is a device round trip,
   * so the PROMISE is cached, not the result: callers that arrive while the
   * device is still working share that call instead of starting another.
   */
  const dayCache = new Map<string, Promise<{ topic: string; macKey: CryptoKey }>>()
  const pairDay = (peer: Peer, dateUTC: string): Promise<{ topic: string; macKey: CryptoKey }> => {
    const key = `${peer.pub}|${dateUTC}`
    let p = dayCache.get(key)
    if (!p) {
      p = derivePresence(id, peer, { ...params, dateUTC })
      p.catch(() => dayCache.delete(key)) // a failed call must not be remembered as an answer
      dayCache.set(key, p)
      // A day's keys are wanted for two days at most (the rotation guard);
      // keep the map from growing with the calendar.
      if (dayCache.size > 512) { const first = dayCache.keys().next().value; if (first) dayCache.delete(first) }
    }
    return p
  }
  const offsetSecFor = async (peer: Peer): Promise<number> => {
    if (opts.forcedRotationSec != null) return opts.forcedRotationSec
    const cached = offsetCache.get(peer.pub)
    if (cached != null) return cached
    const off = await deriveRotationOffset(id, peer, params)
    offsetCache.set(peer.pub, off)
    return off
  }
  let presenceHandlers: {
    onOnline?: (p: Peer) => void
    onOffline?: (p: Peer) => void
    onWantsConversation?: (p: Peer) => void
  } = {}
  const startWatch = async (peer: Peer) => {
    if (closed || presence.has(peer.pub)) return
    try {
      // The rotating watch asks for each active day's keys; the session memo
      // (pairDay) makes that one set of device calls per contact per day,
      // shared with the room that may open on the same topic.
      const offsetSec = await offsetSecFor(peer)
      const watch = watchPresenceRotating(node, self, (dateUTC) => pairDay(peer, dateUTC), {
        offsetMs: offsetSec * 1000,
        heartbeatMs: opts.presenceHeartbeatMs,
        onOnline: () => presenceHandlers.onOnline?.(peer),
        onOffline: () => presenceHandlers.onOffline?.(peer),
        onIncomingHandshake: (_f, _from, dateUTC) => {
          // A room already open with this contact, on another day's topic:
          // the contact is handshaking HERE, so move the room here.
          if (openConvs.has(peer.pub)) { void realign(peer.pub, 'the contact is handshaking there', dateUTC).catch(() => {}); return }
          upgradeDate.set(peer.pub, { date: dateUTC, at: Date.now() }); presenceHandlers.onWantsConversation?.(peer)
        },
        onLog: opts.onLog,
        keep: (t) => roomTopics.has(t),
        reply: opts.presenceHints !== false,
      })
      presence.set(peer.pub, { peer, watch })
    } catch (e: any) { log(`presence watch for ${peer.pub.slice(0, 12)}... failed: ${e?.message ?? e}`) }
  }
  const stopWatch = (pub: string) => { presence.get(pub)?.watch.stop(); presence.delete(pub); upgradeDate.delete(pub); void decoys?.resize(decoyCount(presence.size)) }

  // The §9.1 rotating watch (declared here — shutdown stops it).
  let selfWatch: SelfWatch | null = null
  // Decoy subscriptions (SPEC.md 5.10); started with the contact watches.
  let decoys: Decoys | null = null

  const shutdown = async (why: string) => {
    if (closed) return
    closed = true
    log(`session closing: ${why}`)
    if (lbTimer) clearInterval(lbTimer)
    for (const w of [...inboxes]) { try { w.stop() } catch {} }
    inboxes.clear()
    for (const w of presence.values()) { try { w.watch.stop() } catch {} }
    presence.clear(); upgradeDate.clear()
    selfWatch?.stop()
    decoys?.stop()
    clearInterval(linkWatch)
    clearInterval(realignTimer)
    for (const r of rooms) { try { r.sendPresence('leave') } catch {} }
    await new Promise((r) => setTimeout(r, FLUSH_MS))
    for (const r of rooms) { try { r.stop() } catch {} }
    rooms.clear()
    try { await node.stop() } catch {}
  }

  // ---- §9.1: one active session per identity -------------------------------
  // Best effort by design: if the self-topic cannot be derived (a HEM that
  // refuses an ECDH against its own public key, say) the session runs on without
  // it. Losing the takeover rule is a nuisance; losing the chat is not an
  // acceptable trade for it.
  //
  // The self-DH is done ONCE — for a HEM identity that is the device call — and
  // each active day's topic + MAC key derive from it client-side, so the
  // rotating watch (`watchSelfSessionRotating`, which walks the date so §9.1
  // keeps firing across the rollover) costs no hardware round-trip. The instant
  // is the identity's own, derived from the self-DH the way a pair derives its
  // from the pair secret (§5.4) — every window computes the same one.
  if (opts.onSessionTakenOver) {
    try {
      const selfPeer: Peer = { pub: id.pub }
      const selfOffsetMs = (await deriveRotationOffset(id, selfPeer, params)) * 1000
      selfWatch = watchSelfSessionRotating(node, (dateUTC) => pairDay(selfPeer, dateUTC), self, {
        onLog: opts.onLog,
        offsetMs: selfOffsetMs,
        onTakenOver: (byPeer) => {
          void (async () => {
            await shutdown(`a second window of this identity appeared (${byPeer.slice(0, 12)}...)`)
            opts.onSessionTakenOver?.(byPeer)
          })()
        },
      })
    } catch (e: any) {
      log(`self-topic unavailable (${e?.message ?? e}) — running without the §9.1 takeover rule`)
    }
  }

  return {
    self,
    async open(peer: Peer, roomOpts: RoomOpts) {
      // The room's day is the pair's CURRENT rendezvous day (its rotation instant
      // is `midnight + offset`, §5.4), not the session's frozen `params.dateUTC`
      // — a session held across a rotation must open new rooms on the live topic,
      // coherent with the rotating presence watch. On an upgrade we use the day
      // the contact's handshake actually arrived on, so the room lands on the
      // exact topic the handshake is using (within the overlap the two can differ
      // by a day). The session's networkId is preserved.
      const pending = upgradeDate.get(peer.pub)
      upgradeDate.delete(peer.pub)
      const offsetSec = await offsetSecFor(peer) // §5.4 per-pair rotation offset (or forced)
      const dateUTC = pending && Date.now() - pending.at < UPGRADE_DATE_TTL
        ? pending.date
        : rendezvousDay(nowMs(), offsetSec * 1000)
      const liveParams = { ...params, dateUTC }
      // Upgrade: the full room does presence too, so retire the light watch while
      // the conversation is open — but HAND OFF the topic (keep the subscription
      // and its warm mesh) so the room does not have to re-graft. Restore a fresh
      // watch on leave.
      const wasWatched = presence.has(peer.pub)
      // What the watch already knows travels with the topic: who is here.
      const heard = presence.get(peer.pub)?.watch.seen?.() ?? []
      presence.get(peer.pub)?.watch.stop(false) // false = handoff, do not unsubscribe
      presence.delete(peer.pub)
      const rv = await pairDay(peer, dateUTC) // paid for once; the watch used the same derivation
      const conv = await openRoom(id, peer, node, self, liveParams, {
        rv,
        ...roomOpts,
        // A group SKD on this 1:1 room feeds the group manager (§8), then the app
        // is told — but only AFTER applySkd resolves: the app's handler calls
        // openGroup, which needs the session applySkd creates. Racing them (fire
        // applySkd, notify synchronously) throws "unknown group" on the invite.
        // applySkd is keyed by the SENDER'S IDENTITY (IK pub), which the group's
        // `receive` uses to find the sender key (senderId = SHA-256(IK_pub)[0:8]).
        // `from` here is the transport PeerId, not the IK pub — so pass peer.pub.
        // EVERY consumer gets peer.pub, not just applySkd: the app compares the
        // sender against the roster (which is IK pubs) to decide whether a
        // metadata change came from the admin, and a PeerId can never match one.
        // Handing two different notions of "who" to two callers is how a group
        // rename silently did nothing.
        // A refusal (no roster MAC, a member's key that beat the admin's to a new
        // epoch) is an ordinary outcome, not a crash: in Node an unhandled rejection
        // ends the process. The refused member's key is asked for again (§8 repair).
        // The app is told only what the engine TOOK (joined / rekeyed / a
        // member's sender key). A copy it set aside - same epoch from outside
        // the roster, an older epoch - stops here: the roster the app shows and
        // distributes to is the engine's (`groups.roster`), never the SKD's, and
        // a refused SKD must not even wake the handler (audit 2026-10-11).
        onGroupSkd: async (_from, skd) => {
          let outcome
          try { outcome = await groups.applySkd(peer.pub, skd) } catch (e: any) { log(`group-skd from ${peer.pub.slice(0, 8)} epoch ${skd.epoch} refused: ${e?.message ?? e}`); return }
          if (outcome === 'refused' || outcome === 'stale') { log(`group-skd from ${peer.pub.slice(0, 8)} epoch ${skd.epoch} ${outcome} - not a member at this epoch, or an older epoch`); return }
          roomOpts.onGroupSkd?.(peer.pub, skd); opts.onGroupSkd?.(peer.pub, skd)
        },
        onGroupSkdReq: (_from, req) => { roomOpts.onGroupSkdReq?.(peer.pub, req); opts.onGroupSkdReq?.(peer.pub, req) },
      }, {
        log,
        onIsolated: () => { setLink('reconnecting'); void reconnect(true) },
        ensureConnected: async () => { if (!connected()) await reconnect() },
        register: (r: OpenRoom) => { rooms.add(r); return () => rooms.delete(r) },
      })
      holdTopic(conv.topic)
      openConvs.set(peer.pub, { conv, peer })
      if (opts.presenceHints !== false) conv.seed(heard.filter((h) => h.topic === conv.topic))
      let released = false
      const roomLeave = conv.leave
      // Object.assign, not a spread: `topic` is a getter (the room can move) and
      // a spread would freeze it at today's value.
      return Object.assign(conv, {
        rotationOffsetSec: offsetSec,
        leave: async () => {
          if (!released) { released = true; releaseTopic(conv.topic); if (openConvs.get(peer.pub)?.conv === conv) openConvs.delete(peer.pub) }
          await roomLeave(); if (wasWatched && !closed) await startWatch(peer)
        },
      })
    },
    async watchContacts(contacts: Peer[], handlers) {
      presenceHandlers = handlers
      for (const c of contacts) await startWatch(c)
      // Decoys last, so the real watches had their slots first (lib/decoy.ts).
      if (opts.decoys !== false) {
        decoys ??= startDecoys(node, self, {
          deriveSelf: (label, ctx, len) => deriveWith(id, label, id.pub, ctx, len),
          params, heartbeatMs: opts.presenceHeartbeatMs, onLog: opts.onLog,
        })
        void decoys.resize(decoyCount(presence.size))
      }
    },
    unwatch(pub: string) { stopWatch(pub) },
    setRelays(list: string[]) {
      const next = list.filter(Boolean)
      if (!next.length) return // an empty list would leave nothing to dial
      candidates = next
      log(`node list updated (${next.length}): ${next.map((a) => a.match(/\/dns[46]\/([^/]+)/)?.[1] ?? a.slice(0, 24)).join(', ')}`)
      // Only being dropped from the list forces a switch. A reorder is a
      // preference for the next sweep, and hanging up a healthy connection to
      // honour it would cost a re-handshake for nothing.
      if (!next.includes(activeRelay)) {
        log('the active node is no longer on the list — re-dialing')
        void reconnect(true)
      }
    },
    netStatus() {
      let topics: string[] = []
      try { topics = [...(node.services?.pubsub?.getTopics?.() ?? [])] } catch {}
      let peers = 0
      try { peers = node.getConnections().length } catch {}
      return { transport: opts.transport === 'light' ? 'light' : 'libp2p', relay: activeRelay, self, link, connected: connected(), peers, topics }
    },
    async knock(inboxSecret, invitePub, body) {
      return sendKnock(node, inboxSecret, unb64(invitePub), params, {
        ik: unb64(id.pub), name: body.name, note: body.note,
      })
    },
    async inviteKeyPub(inboxSecret) {
      return b64((await inviteKey(inboxSecret, (label, ctx, len) => deriveWith(id, label, id.pub, ctx, len))).pub)
    },
    watchInbox(inboxSecret, handlers) {
      // The identity is asked twice per invite per session, through the
      // derivation seam: once for the invite's own key, which opens the knocks
      // locally, and once for the decoy seed. Never once per frame - the topic
      // is public. Nothing about either is stored.
      const dh = dhFromEcdh(id.pub, (peerPubB64) => id.ecdh(peerPubB64))
      const inner = startInboxWatch(node, inboxSecret, dh, params, {
        onKnock: handlers.onKnock,
        onLog: handlers.onLog ?? log,
        deriveSelf: (label, ctx, len) => deriveWith(id, label, id.pub, ctx, len),
      })
      const w: InboxWatch = {
        decoy: () => inner.decoy(),
        // Forwarded, not dropped: nothing here type-checks at build time (Node
        // strips types, Babel transpiles), so a member left out of this wrapper
        // is not an error anywhere - it is `undefined` at the call site.
        pump: () => inner.pump(),
        stop() { try { inner.stop() } catch {} ; inboxes.delete(w) },
      }
      inboxes.add(w)
      return w
    },
    groups,
    async openGroup(gidHex: string, handlers: GroupRoomOpts) {
      const gs = groups.session(gidHex)
      if (!gs) throw new Error(`openGroup: unknown group ${gidHex.slice(0, 12)}...`)
      return joinGroup(node, gs, handlers)
    },
    async refresh(awayMs = 0) {
      const step = resumeStep({ redialing, connected: connected(), awayMs, canProbe: typeof node.probe === 'function' })
      // reconnect() refreshes and flushes the rooms itself once it is through;
      // the loop below is the same as it always was, for the watches above all.
      if (step === 'wake' && backoff.wake()) log('back on screen during a re-dial wait - dialing now')
      if (step === 'redial') { log('back with no relay connection — re-dialing'); await reconnect() }
      if (step === 'probe' && !(await node.probe(PROBE_TIMEOUT_MS)) && !closed) {
        log(`back after ${Math.round(awayMs / 1000)} s and the relay did not answer in ${PROBE_TIMEOUT_MS / 1000} s - re-dialing`)
        await reconnect(true)
      }
      if (closed) return
      for (const r of rooms) { r.refresh(); r.flushPending() }
      for (const w of presence.values()) w.watch.announce()
    },
    setOffline(offline: boolean) {
      if (offline) {
        log('the platform reports no network')
        setLink('offline')
        return
      }
      log('the platform reports the network is back — re-dialing')
      void reconnect(true)
    },
    close: () => shutdown('closed by the app'),
  }
}

/** What a room needs from the session that owns its transport. */
interface RoomHost {
  log: (m: string, level?: 'info' | 'debug') => void
  onIsolated: () => void
  ensureConnected: () => Promise<void>
  register: (r: { refresh(): void; flushPending(): void; stop(): void; sendPresence(s: any): void }) => () => void
}

/**
 * Join one room on an existing transport, and run the typing/away/leave presence
 * machine. The UI only renders (via the on* callbacks) and feeds intent.
 */
async function openRoom(
  id: Identity, peer: Peer, node: any, self: string, params: RoomParams, opts: RoomOpts, host: RoomHost,
): Promise<Conversation> {
  const log = opts.onLog ?? host.log
  log(`opening conversation: network=${params.networkId} date=${params.dateUTC} webrtc=${!!opts.webrtc}`)
  // In EH-2 mode the WebRTC offer cannot go out before the session exists —
  // signaling rides the room encrypted. So the plane is kicked when the
  // handshake completes, not (only) when presence says the peer joined.
  let plane: WebRTCPlane | null = null
  const onSecurity: Eh2Options['onState'] = (p, state) => {
    log(`security: ${state} with ${p.slice(0, 12)}...`)
    opts.onSecurity?.(p, state)
    if (state === 'established') plane?.onPeer(p)
  }
  const { topic, keys } = await deriveRoom(id, peer, params, { onState: onSecurity, rv: opts.rv })
  log(`room derived: topic ${topic.slice(0, 16)}...`)

  const room = joinChat(node, topic, keys, {
    contentDirectOnly: !!opts.directOnly,
    onMessage: opts.onMessage,
    onTyping: opts.onTyping,
    // The plane is kicked from onSecurity (see above), not on presence 'join':
    // WebRTC signaling needs a live session, which a join does not imply.
    // A peer coming back from a silence DOES matter to it, though: the channel
    // may have died while the peer was away (a sleeping phone), and the session
    // that survives it never says 'established' again.
    onPresence: (p, ev) => {
      if (ev === 'join' || ev === 'active') plane?.onPeerBack(p)
      opts.onPresence?.(p, ev)
    },
    onReaction: opts.onReaction,
    onEdit: opts.onEdit,
    onKnock: opts.onKnock,
    onRingGrant: opts.onRingGrant,
    onRingRevoke: opts.onRingRevoke,
    onAttestReq: opts.onAttestReq,
    onAttestRes: opts.onAttestRes,
    onFile: opts.onFile,
    onSentVia: opts.onSentVia,
    onSignal: (from, env) => plane?.onSignal(from, env),
    // Group Sender-Key Distribution rides this 1:1 ratchet (it authenticates
    // the invite); without forwarding it the invite reaches the room, decodes,
    // and dies in the default no-op — the receiver never surfaces the group.
    onGroupSkd: opts.onGroupSkd,
    onGroupSkdReq: opts.onGroupSkdReq,
    // The peer reloaded: rebind the data plane onto the PeerId that is alive.
    onPeerReplaced: (old, now) => { log(`peer ${old.slice(0, 12)}... is now ${now.slice(0, 12)}... — rebinding the data plane`); plane?.onPeer(now) },
    heartbeatMs: opts.heartbeatMs,
    onLog: opts.onLog,
    onDelivered: (mid, ms) => { log(`delivered ${mid} in ${ms} ms`); opts.onDelivered?.(mid, ms) },
    onUndelivered: (mid) => { log(`UNDELIVERED ${mid} — peer never confirmed`); opts.onUndelivered?.(mid) },
    onLateDelivered: (mid, ms) => { log(`late: ${mid} arrived after all, ${Math.round(ms / 1000)}s`); opts.onLateDelivered?.(mid, ms) },
    onStall: () => plane?.demote(),
    // Heartbeats reaching nobody is the honest signal that the transport is
    // dead — `getConnections()` still reports a connection nothing has tried to
    // write to, which is why an offline tab used to look perfectly healthy.
    onIsolated: host.onIsolated,
    onForeign: (p) => { log(`foreign peer in the room: ${p.slice(0, 12)}... — its handshake does not verify`); opts.onForeign?.(p) },
  })
  // Feature-detect the webview's WebRTC: WebKitGTK (the Tauri shell on Linux) ships
  // without RTCPeerConnection, so attaching the plane would throw `new
  // RTCPeerConnection` mid-handshake. Without it, content simply stays on the relay
  // (GossipSub) — the fallback the plane would have used anyway.
  const webRtcOk = typeof RTCPeerConnection !== 'undefined' || !!opts.makeLink
  if (opts.webrtc && webRtcOk) plane = attachWebRTC(room, self, {
    iceServers: opts.iceServers,
    makeLink: opts.makeLink,
    onState: (st) => { log(`webrtc: ${st}`); opts.onWebrtcState?.(st) },
    onControl: (b) => xfer.onFrame(b),
    onDown: () => xfer.down(),
  })
  else if (opts.webrtc) log('WebRTC unavailable in this webview — content stays on the relay')
  // The session exists even without a plane: it then answers 'no-channel' to
  // everything, which is exactly what the UI needs to hear.
  const xfer: XferSession = createXferSession(
    { direct: () => plane?.direct() ?? null },
    (e) => { if (e.t !== 'progress') log(`xfer: ${e.t}${'why' in e ? ` (${e.why})` : ''}`); opts.onXfer?.(e) },
  )
  const unregister = host.register(room)

  let typingSent = false
  let away = false
  let tT: any
  let aT: any
  const stopTyping = () => { clearTimeout(tT); if (typingSent) { typingSent = false; room.sendTyping('stop') } }
  const armAway = () => { clearTimeout(aT); aT = setTimeout(() => { away = true; stopTyping(); room.sendPresence('away') }, AWAY_MS) }
  const noteActivity = () => {
    if (away) { away = false; room.sendPresence('active') }
    if (!typingSent) { typingSent = true; room.sendTyping('start') }
    clearTimeout(tT); tT = setTimeout(stopTyping, TYPING_STOP_MS)
    armAway()
  }
  const noteAway = () => { stopTyping(); clearTimeout(aT); if (!away) { away = true; room.sendPresence('away') } }
  // The half of noteActivity that raising the window can honestly claim:
  // presence, without the typing notice. Reported live — coming back from the
  // tray left the peer seeing "away" until the first keystroke, because the
  // only road out of `away` ran through noteActivity, which also says
  // "pisze..." about somebody who has not touched a key.
  const noteBack = () => { if (away) { away = false; room.sendPresence('active') } armAway() }

  return {
    peerId: self,
    // A getter: the room can move to the current rendezvous day (retarget).
    get topic() { return room.currentTopic() },
    retarget: (t: string, k: CryptoKey) => room.retarget(t, k),
    seed: (peers) => room.seed(peers),
    sendText: (body, re) => { const mid = room.sendText(body, re); stopTyping(); return mid },
    resend: (mid) => room.resend(mid),
    sendReaction: (toId, emoji) => room.sendReaction(toId, emoji),
    sendEdit: (toId, body) => room.sendEdit(toId, body),
    sendKnock: () => room.sendKnock(),
    sendRingGrant: (cap, rk, exp) => room.sendRingGrant(cap, rk, exp),
    sendRingRevoke: () => room.sendRingRevoke(),
    sendAttestReq: (nonce, eph) => room.sendAttestReq(nonce, eph),
    sendAttestRes: (ref, a) => room.sendAttestRes(ref, a),
    sendGroupSkd: (skd) => room.sendGroupSkd(skd),
    sendGroupSkdReq: (gid, epoch) => room.sendGroupSkdReq(gid, epoch),
    sendFile: (f) => room.sendFile(f),
    noteActivity,
    noteAway,
    noteBack,
    refresh: async () => {
      // A tab that was hidden for a while may come back with its transport dead:
      // throttling turns into freezing (laptop asleep, app in the background)
      // and the relay connection goes with it. Nothing downstream notices, so
      // the room looks alive while nothing can leave it.
      await host.ensureConnected()
      room.refresh()
      room.flushPending()
      if (away) { away = false; room.sendPresence('active') }
    },
    who: () => room.who(),
    secured: () => room.secured(),
    offerFile: (f, body) => xfer.offer(f, body),
    acceptFile: () => xfer.accept(),
    rejectFile: () => xfer.reject(),
    cancelFile: () => xfer.cancel(),
    canTransfer: () => !!plane?.direct() && !xfer.busy(),
    leave: async () => {
      log(`leaving room ${topic.slice(0, 12)}...`)
      clearTimeout(tT); clearTimeout(aT)
      unregister()
      // Before the presence:leave, so a transfer in flight tells the peer why
      // it stopped instead of leaving a progress bar to time out.
      try { xfer.cancel(); xfer.stop() } catch {}
      try { room.sendPresence('leave') } catch {}
      await new Promise((r) => setTimeout(r, FLUSH_MS))
      try { plane?.stop() } catch {}
      try { room.stop() } catch {}
    },
  }
}

/**
 * One conversation on a transport of its own — the shape everything used before
 * sessions existed, kept for the CLI and the tests. `leave()` takes the whole
 * session with it, which is what a single-room caller means by leaving.
 */
export async function openConversation(id: Identity, peer: Peer, opts: OpenOpts): Promise<Conversation> {
  const session = await startSession(id, {
    relay: opts.relay,
    relays: opts.relays,
    transport: opts.transport,
    params: opts.params,
    onLog: opts.onLog,
    onLink: opts.onLink,
    onSessionTakenOver: opts.onSessionTakenOver,
  })
  const conv = await session.open(peer, opts)
  return {
    ...conv,
    refresh: () => session.refresh(),
    leave: async () => { await conv.leave(); await session.close() },
  }
}
