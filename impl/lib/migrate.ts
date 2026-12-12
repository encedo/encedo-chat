/**
 * migrate.ts — moving a software profile from one browser to another.
 *
 * ## Why this exists, and why it is not a backup
 *
 * A software profile is a **randomly generated** keypair sealed with a password
 * (`profile.ts`), not a key derived from one. So clearing a browser's data does
 * not lose "some settings" — it loses the identity itself, and typing the same
 * name and password afterwards mints a DIFFERENT key while every contact still
 * holds the old one. There is no way back from that inside the product: the
 * person has to be re-added by everyone who knows them.
 *
 * That makes an export the only honest answer to "I want to use onchato on my
 * other machine" — and it is a **move**, not a copy. onchato is not
 * multi-device: the same identity live in two places is two windows of one
 * identity, which §9.1 resolves by closing both sessions. The wording
 * everywhere says "przenosisz", never "skopiowano", and that is a product
 * decision rather than a phrasing one.
 *
 * ## What travels
 *
 * Everything this profile owns, decided by the same rule Wipeout uses — a key
 * prefixed `ec-` — rather than by a list somebody has to remember to update:
 *
 * - the sealed identity, `ec-soft-id-<name>`,
 * - everything keyed by this identity's KID: contacts, groups, the group cache,
 *   pins, notification mode, image auto-show,
 * - the browser-level settings (language, theme, node list, transport, sidebar).
 *
 * Two exclusions, and both are deliberate:
 *
 * - **`ec-idkey-swept`** is a boot marker this build writes for itself. Carried
 *   into a fresh browser it would assert something about a state that is not
 *   there. (It is also the marker that once made a harness check flaky, which is
 *   how it earned a name in this file.)
 * - **Another identity's data.** A browser can hold several profiles; an export
 *   takes the one being exported, not everything found.
 *
 * ## What the file is
 *
 * One sealed blob and nothing else — the format marker, the version, and the
 * ciphertext. **The profile's name is inside the seal**, not beside it: a file
 * that names its owner is a file that leaks who it belongs to when it travels,
 * and the only thing the name buys outside the seal is showing a conflict one
 * step earlier. The password is the profile's own, so the file is exactly as
 * strong as the profile it carries, and there is no second secret to lose.
 */

import { seal, unseal, isSealedProfile, type SealedProfile } from './profile.ts'
import { importNetwork, REGISTRY_KEY } from './netprofile.ts'
import { softBindingKey } from './activenet.ts'
import { unlockSlotKey, UNLOCK_SLOT_PREFIX } from './unlockslot.ts'

/** The storage this works over. An interface so the logic can be tested
 *  without a browser, and so the harness can seed one directly. */
export interface KV {
  keys(): string[]
  get(key: string): string | null
  set(key: string, value: string): void
  /** Optional: a store that cannot delete leaves a migrated key behind, which is tolerated. */
  remove?(key: string): void
}

export const localKV = (): KV => ({
  keys: () => Object.keys(localStorage),
  get: (k) => localStorage.getItem(k),
  set: (k, v) => localStorage.setItem(k, v),
  remove: (k) => localStorage.removeItem(k),
})

/** Written by a running build about itself; means nothing in another browser. */
export const NOT_PORTABLE = ['ec-idkey-swept']

/** Settings that belong to the browser rather than to an identity. They travel
 *  because a move should feel like the same app, and they overwrite — which the
 *  import window says out loud rather than doing quietly. */
export const BROWSER_KEYS = [
  'ec-lang', 'ec-theme', 'ec-nodes', 'ec-transport', 'ec-sidebar-w', 'ec-close-tray',
]

export const FILE_MARK = 'onchato-migration'
export const FILE_EXT = 'ocmig'

/**
 * What the import's file picker offers. A desktop dialog filters by extension
 * and `.ocmig` narrows it to profiles. A phone filters by MIME type: Android's
 * picker maps an extension through its own table, drops one it does not know
 * (`.ocmig`), and a file it saved with that extension is
 * application/octet-stream - so the one file you want was greyed out and could
 * not be picked. On a phone, then, no filter at all; the import reads the
 * content and refuses anything that is not a profile.
 */
export const fileAccept = (phone: boolean): string =>
  phone ? '' : `.${FILE_EXT},application/json`

/** What is inside the seal. */
export interface Bundle {
  v: 1
  /** The profile's name — the same string that opens it at the login screen. */
  name: string
  /** The identity key state is keyed by, carried so a reader can check that the
   *  keys inside really belong to the identity inside. */
  kid: string
  /** When the export was made (UTC ms), for the "this file is from ..." line. */
  made: number
  /** The identity's storage-name prefix (lib/storenames.ts), so an import can
   *  tell this identity is already here without opening anything. */
  prefix?: string
  keys: Record<string, string>
  /**
   * The network the identity lives in, when it is not the built-in one: its id
   * and the operator's signed profile (lib/netprofile.ts), so the device it
   * lands on knows the network - an identity moved without it would be a
   * profile that cannot open anywhere (lib/activenet.ts).
   */
  net?: { id: string; envelope: unknown }
}

/** The file as it lands on disk. */
export interface MigrationFile {
  mark: typeof FILE_MARK
  v: 1
  sealed: SealedProfile
}

export const isMigrationFile = (v: any): v is MigrationFile =>
  !!v && v.mark === FILE_MARK && v.v === 1 && isSealedProfile(v.sealed)

/**
 * Which keys belong to this profile.
 *
 * An identity's records sit under its storage-name prefix (lib/storenames.ts).
 * The KID no longer names anything: the records of the builds before 0.7.34
 * that carried it were moved by 0.7.34..0.8.x, and their reader is gone.
 */
export function collectProfile(store: KV, name: string, kid: string, prefix = '', deviceOnly: string[] = []): Record<string, string> {
  const out: Record<string, string> = {}
  const identity = 'ec-soft-id-' + name
  // Its network, and that network's node list and transport setting, when it
  // is not the built-in one (lib/activenet.ts): they belong to the network the
  // identity cannot leave, so they move with it.
  const net = store.get(softBindingKey(name))
  const netKeys = net ? [softBindingKey(name), `ec-nodes:${net}`, `ec-transport:${net}`] : []
  for (const k of store.keys()) {
    if (!k.startsWith('ec-')) continue
    if (NOT_PORTABLE.includes(k)) continue
    // Records that belong to this DEVICE, not the identity (lib/netkey.ts: the
    // stable libp2p key a network's nodes list) - named by the caller, who has
    // the storage names; a moved profile is admitted on the new device anew.
    if (deviceOnly.includes(k)) continue
    const mine = k === identity || ownedBy(k, prefix) || BROWSER_KEYS.includes(k) || netKeys.includes(k)
    if (!mine) continue
    const v = store.get(k)
    if (v !== null) out[k] = v
  }
  return out
}

/**
 * Everything a deleted profile leaves behind: its sealed identity and every key
 * hanging off its KID - the same rule an export uses, so "what moves" and
 * "what goes" cannot drift apart. Browser-level settings are not in it; they
 * belong to the device, not the identity.
 *
 * Without the KID only the sealed identity can be found, and deleting just that
 * is what the app used to do: the contact book, groups, invites and pins stayed
 * behind under a prefix nobody could open or remove any more.
 */
export function keysOfProfile(store: KV, name: string, kid: string, prefix = ''): string[] {
  if (!/^[0-9a-f]{32}$/.test(kid)) throw new Error('not a KID: ' + kid)
  const identity = 'ec-soft-id-' + name
  // Its passkey slot too (lib/unlockslot.ts): left behind, it would open the
  // deleted identity for whoever holds the passkey.
  const slot = unlockSlotKey(name)
  return store.keys().filter((k) => k === identity || k === slot || ownedBy(k, prefix))
}

/** A key of this identity: under its storage-name prefix (lib/storenames.ts). */
function ownedBy(k: string, prefix: string): boolean {
  if (prefix && !/^ec-[0-9a-f]{16}-$/.test(prefix)) throw new Error('not a storage prefix: ' + prefix)
  return !!prefix && k.startsWith(prefix)
}

/** Build the file. Throws if there is no identity to move — an export with no
 *  key in it is a file that looks like a rescue and is not one. */
export async function exportProfile(
  store: KV, name: string, kid: string, password: string, made: number, prefix = '', deviceOnly: string[] = [],
): Promise<MigrationFile> {
  const keys = collectProfile(store, name, kid, prefix, deviceOnly)
  if (!keys['ec-soft-id-' + name]) throw new Error('no sealed identity for ' + name)
  const bundle: Bundle = { v: 1, name, kid, made, keys, ...(prefix ? { prefix } : {}) }
  const net = store.get(softBindingKey(name))
  if (net) {
    let registry: any = {}
    try { registry = JSON.parse(store.get(REGISTRY_KEY) || '{}') } catch { registry = {} }
    // A binding with no profile behind it would move an identity nobody can open.
    if (!registry[net]) throw new Error(`the network ${net} of ${name} is not on this device`)
    bundle.net = { id: net, envelope: registry[net] }
  }
  return { mark: FILE_MARK, v: 1, sealed: await seal(password, JSON.stringify(bundle)) }
}

/** Open the file. `BadPassword` from `profile.ts` propagates unchanged — the
 *  import screen has to tell a wrong password from a broken file. */
export async function openBundle(file: unknown, password: string): Promise<Bundle> {
  if (!isMigrationFile(file)) throw new Error('not an onchato migration file')
  const bundle = JSON.parse(await unseal(password, file.sealed))
  if (!bundle || bundle.v !== 1 || typeof bundle.name !== 'string' || !bundle.keys) {
    throw new Error('the file opened but does not contain a profile')
  }
  // A file from before 0.7.34 names its records by the KID, which nothing
  // reads any more (0.8.2): refused, rather than imported as an empty profile.
  if (typeof bundle.prefix !== 'string' || !/^ec-[0-9a-f]{16}-$/.test(bundle.prefix)) {
    throw new Error('the file is from a version before 0.7.34 - export it again from a newer one')
  }
  return bundle as Bundle
}

/**
 * Is there room for this profile here?
 *
 * A name already in use is refused, never merged and never overwritten: the
 * thing that would be overwritten is somebody's identity, and one wrong click
 * would end every conversation they have. The caller offers a different name;
 * it does not offer a "replace".
 */
export function conflictsWith(store: KV, bundle: Bundle): string | null {
  const identity = 'ec-soft-id-' + bundle.name
  return store.get(identity) !== null ? bundle.name : null
}

/**
 * Is this IDENTITY already here, under whatever name?
 *
 * A rename makes it possible: export "Ala", rename the profile, import the file
 * and no name clashes - while every key of the identity is written over with
 * the older copy from the file, and two profiles end up sharing one KID, so
 * deleting either takes the other's contacts. Refused like a name clash.
 */
export function identityHere(store: KV, bundle: Bundle): boolean {
  return store.keys().some((k) => ownedBy(k, bundle.prefix ?? ''))
}

/** Write the profile in. Refuses on a conflict rather than trusting the caller
 *  to have asked. */
export function applyBundle(store: KV, bundle: Bundle, now = Date.now()): number {
  const clash = conflictsWith(store, bundle)
  if (clash) throw new Error('a profile named ' + clash + ' is already here')
  if (identityHere(store, bundle)) throw new Error('this identity is already here under another name')
  // The network first: if it cannot be taken (forged, or here under another
  // key), nothing of the identity is written.
  if (bundle.net) {
    const r = importNetwork(store, bundle.net.envelope, now)
    if (!r.ok) throw new Error(r.why === 'key'
      ? `the network ${bundle.net.id} is already on this device under another operator key`
      : `the network profile in the file does not open (${r.why})`)
    if (r.id !== bundle.net.id) throw new Error('the network profile in the file is for another network')
  }
  // A passkey slot is this device's, never a file's (lib/unlockslot.ts): one
  // left under this name by anything would open ITS plaintext, not the
  // imported identity, so it goes before the identity arrives.
  store.remove?.(unlockSlotKey(bundle.name))
  let n = 0
  for (const [k, v] of Object.entries(bundle.keys)) {
    if (!k.startsWith('ec-') || NOT_PORTABLE.includes(k)) continue // a file is not to be trusted about this
    if (k.startsWith(UNLOCK_SLOT_PREFIX)) continue
    store.set(k, v); n++
  }
  return n
}
