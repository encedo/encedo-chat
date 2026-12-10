/**
 * passkey.ts - the browser side of a software profile's unlock slot: WebAuthn
 * with the PRF extension (SPEC 4.5, Unlock slot; lib/unlockslot.ts).
 *
 * A passkey here is not a login to anything. Nothing is sent anywhere and no
 * server verifies an assertion: the passkey is asked for ONE thing, the output
 * of its PRF (CTAP2 hmac-secret) for a salt we keep, and those 32 bytes become
 * the key of the slot. The platform decides how the person proves it is them -
 * Touch ID, Face ID, Windows Hello, a phone's fingerprint, a security key's PIN -
 * and `userVerification: 'required'` is what makes it ask at all.
 *
 * The challenge is random and never checked, because there is no verifier: the
 * PRF output is the secret, and a passkey that is not the enrolled one, or one
 * that skipped verification, yields bytes the slot's AEAD refuses.
 *
 * Not offered in the packaged apps: their pages load from tauri://localhost or
 * http://tauri.localhost, which is no relying party a passkey can belong to.
 * The apps use the device's own store instead (the bottom of this file, and
 * src-tauri/plugins/onchato-bio): the Android keystore, Windows Hello, the
 * Keychain behind Face ID / Touch ID on iOS and macOS. Linux has none.
 */

import { randomBytes, b64, unb64 } from '../../lib/wc.ts'
import type { SlotMeta, UnlockSlot } from '../../lib/unlockslot.ts'

/** The person closed the prompt, or it timed out: not an error to report. */
export class PasskeyCancelled extends Error {
  constructor() { super('cancelled'); this.name = 'PasskeyCancelled' }
}
/** The browser or the passkey provider does not support PRF. */
export class PasskeyNoPrf extends Error {
  constructor() { super('no PRF'); this.name = 'PasskeyNoPrf' }
}
/** A device-bound passkey was asked for and a syncable one came back. */
export class PasskeySynced extends Error {
  constructor() { super('the passkey can be synced'); this.name = 'PasskeySynced' }
}

/**
 * Whether to show the option at all: a secure context, WebAuthn present, a
 * real web origin. PRF support itself is only known by trying (a browser may
 * claim it and the chosen provider still not have it), so this is a first cut
 * that `prfDeclaredMissing` can only narrow.
 */
export function passkeyPossible(): boolean {
  // Decided here rather than taken from app.ts: its `inAppShell` is declared far
  // below the sign-in code, and a read before that line is undefined, not an error.
  const inAppShell = !/^https?:$/.test(location.protocol) || location.hostname === 'tauri.localhost'
  return !inAppShell && typeof window !== 'undefined' && window.isSecureContext === true
    && typeof (window as any).PublicKeyCredential === 'function'
    && !!navigator.credentials?.create
}

/** True only when the browser says outright that it has no PRF. */
export async function prfDeclaredMissing(): Promise<boolean> {
  try {
    const caps = await (PublicKeyCredential as any).getClientCapabilities?.()
    return !!caps && caps['extension:prf'] === false
  } catch { return false }
}

const rpId = () => location.hostname

/** Authenticator data flags (WebAuthn 6.1): BE = backup eligible, i.e. the passkey can be synced. */
function backupEligible(authData: ArrayBuffer | undefined | null): boolean | null {
  if (!authData || authData.byteLength < 33) return null
  return (new Uint8Array(authData)[32] & 0x08) !== 0
}

function mapError(e: any): Error {
  if (e?.name === 'NotAllowedError' || e?.name === 'AbortError') return new PasskeyCancelled()
  return e instanceof Error ? e : new Error(String(e))
}

function prfFirst(cred: any): Uint8Array | null {
  const r = cred?.getClientExtensionResults?.()?.prf?.results?.first
  if (!r) return null
  const u8 = new Uint8Array(r instanceof ArrayBuffer ? r : r.buffer.slice(r.byteOffset, r.byteOffset + r.byteLength))
  return u8.length === 32 ? u8 : null
}

async function assertPrf(credId: Uint8Array, salt: Uint8Array): Promise<{ secret: Uint8Array; be: boolean | null }> {
  let cred: any
  try {
    cred = await navigator.credentials.get({
      publicKey: {
        challenge: randomBytes(32),
        rpId: rpId(),
        allowCredentials: [{ type: 'public-key', id: credId }],
        userVerification: 'required',
        timeout: 120_000,
        extensions: { prf: { eval: { first: salt } } } as any,
      },
    })
  } catch (e) { throw mapError(e) }
  if (!cred) throw new PasskeyCancelled()
  const secret = prfFirst(cred)
  if (!secret) throw new PasskeyNoPrf()
  return { secret, be: backupEligible(cred.response?.authenticatorData) }
}

/** Ask the provider to forget a passkey we will not use (best effort; Chrome 132+). */
function forget(credId: Uint8Array) {
  try {
    void (PublicKeyCredential as any).signalUnknownCredential?.({ rpId: rpId(), credentialId: b64url(credId) })?.catch?.(() => {})
  } catch {}
}
const b64url = (u8: Uint8Array) => b64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export type Enrolled = SlotMeta & { secret: Uint8Array }

/**
 * Make a passkey for this profile and get its PRF secret. `deviceOnly` asks
 * for a passkey that cannot be synced; the browser cannot be told to refuse a
 * syncable one, so the BE flag is checked afterwards and such a passkey is
 * refused (`PasskeySynced`).
 */
export async function enrollPasskey(name: string, deviceOnly: boolean): Promise<Enrolled> {
  const salt = randomBytes(32)
  let cred: any
  try {
    cred = await navigator.credentials.create({
      publicKey: {
        challenge: randomBytes(32),
        rp: { id: rpId(), name: 'onchato' },
        user: { id: randomBytes(16), name, displayName: name },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
        attestation: 'none',
        timeout: 120_000,
        // A hint, not a rule: the browser still offers whatever the person has.
        // Device-bound means a security key first: on macOS and iOS every
        // platform passkey lands in iCloud Keychain or Google Password Manager
        // and reports BE (Windows Hello is the platform that keeps one local).
        ...(deviceOnly ? { hints: ['security-key', 'client-device'] } : {}),
        extensions: { prf: { eval: { first: salt } } } as any,
      } as any,
    })
  } catch (e) { throw mapError(e) }
  if (!cred) throw new PasskeyCancelled()
  const credId = new Uint8Array(cred.rawId)
  const ext = cred.getClientExtensionResults?.()?.prf
  if (ext?.enabled === false) { forget(credId); throw new PasskeyNoPrf() }

  let secret = prfFirst(cred)
  let be = backupEligible(cred.response?.getAuthenticatorData?.())
  // Most providers give PRF only on an assertion, not at creation (Safari among
  // them): a second prompt, once, at enrolment.
  if (!secret) {
    const got = await assertPrf(credId, salt).catch((e) => { if (e instanceof PasskeyNoPrf) forget(credId); throw e })
    secret = got.secret
    be = got.be ?? be
  }
  // Unknown counts as syncable: the safe reading for a rule that refuses them.
  const synced = be !== false
  if (deviceOnly && synced) { forget(credId); secret.fill(0); throw new PasskeySynced() }
  return { kind: 'webauthn-prf', rpId: rpId(), credId: b64(credId), prfSalt: b64(salt), synced, secret }
}

/** The PRF secret of an enrolled passkey, after the platform verified the person. */
export async function unlockPasskey(slot: { credId: string; prfSalt: string }): Promise<{ secret: Uint8Array; synced: boolean | null }> {
  const { secret, be } = await assertPrf(unb64(slot.credId), unb64(slot.prfSalt))
  return { secret, synced: be }
}

// ---- the Android app: AndroidKeyStore behind BiometricPrompt -----------------
//
// The host makes a non-exportable AES key that opens only after a fingerprint,
// a face or the device's own unlock (BIOMETRIC_STRONG | DEVICE_CREDENTIAL),
// draws 32 random bytes and returns them with their sealing by that key. The
// 32 bytes are the slot's secret exactly as a passkey's PRF output is; the
// sealing goes into the slot, and only the keystore can undo it.

/** The keystore entry is gone or was invalidated (a new fingerprint, a removed screen lock). */
export class UnlockKeyGone extends Error {
  constructor() { super('the unlock key is gone'); this.name = 'UnlockKeyGone' }
}

const tauriInvoke = (): ((cmd: string, args?: any) => Promise<any>) | null => {
  const i = (globalThis as any).__TAURI_INTERNALS__
  return typeof i?.invoke === 'function' ? i.invoke.bind(i) : null
}

/** The host's rejection as one of its codes: the plugin rejects with the code as the message. */
function hostCode(e: any): string {
  const m = typeof e === 'string' ? e : (e?.message ?? '')
  return String(m).trim()
}

function mapHost(e: any): Error {
  const c = hostCode(e)
  if (c === 'cancelled') return new PasskeyCancelled()
  if (c === 'invalidated' || c === 'missing') return new UnlockKeyGone()
  return e instanceof Error ? e : new Error(c || String(e))
}

type NativeKind = 'android' | 'windows' | 'apple'
let nativeState: NativeKind | null | undefined
let biometryName = ''
/** What the host answered about itself, as a way in, or null for none. Exported for its test. */
export function nativeKindOf(r: any): { kind: NativeKind; bio: string } | null {
  if (r?.available !== true) return null
  if (r.platform === 'windows') return { kind: 'windows', bio: 'Windows Hello' }
  if (r.platform === 'ios' || r.platform === 'macos') {
    const bio = r.biometry === 'faceid' ? 'Face ID' : r.biometry === 'touchid' ? 'Touch ID' : r.biometry === 'opticid' ? 'Optic ID' : ''
    return bio ? { kind: 'apple', bio } : null
  }
  return { kind: 'android', bio: '' }
}
/**
 * Ask the host once whether it can hold an unlock key: Android with a screen
 * lock, Windows with Hello set up, an iPhone or a Mac with Face ID / Touch ID
 * and a Keychain this app may use. Windows and Apple name themselves
 * (`platform`, Apple also `biometry`); the Kotlin side predates that and
 * answers without it.
 */
async function nativeKind(): Promise<NativeKind | null> {
  if (nativeState !== undefined) return nativeState
  const inv = tauriInvoke()
  if (!inv) return (nativeState = null)
  try {
    const k = nativeKindOf(await inv('plugin:onchato-bio|status'))
    nativeState = k?.kind ?? null
    biometryName = k?.bio ?? ''
  } catch { nativeState = null }   // a shell without the plugin (Linux)
  return nativeState
}
/** "Face ID", "Touch ID" or "Optic ID" in the Apple apps; empty elsewhere. */
export const biometry = (): string => biometryName

export type UnlockKind = 'passkey' | NativeKind
let kind: UnlockKind | null = null
/**
 * Which way in this page can offer: a passkey in a browser, the keystore in
 * the Android app, Windows Hello in the Windows app, or none. Resolved once at startup (`resolveUnlockKind`);
 * null until then, which shows nothing.
 */
export const unlockKind = (): UnlockKind | null => kind
export async function resolveUnlockKind(): Promise<UnlockKind | null> {
  kind = passkeyPossible() ? 'passkey' : await nativeKind()
  return kind
}

/** Whether a stored slot belongs to the way in this page has. */
export function slotUsableHere(slot: UnlockSlot): boolean {
  if (slot.kind === 'webauthn-prf') return kind === 'passkey' && slot.rpId === rpId()
  if (slot.kind === 'windows-hello') return kind === 'windows'
  if (slot.kind === 'apple-keychain') return kind === 'apple'
  return kind === 'android'
}

const hexId = () => Array.from(randomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('')

/**
 * Words for the system prompt, in the page's language: Android shows a title
 * and a subtitle; Apple shows one reason, which macOS puts after "<app> is
 * trying to", so it is a verb phrase. Each host is sent only its own fields.
 */
export interface PromptText { title: string; subtitle: string; reason: string }
const hostText = (t: PromptText) => (kind === 'apple' ? { reason: t.reason } : { title: t.title, subtitle: t.subtitle })

/** A new unlock key: a passkey here, the keystore in the Android app, Hello in the Windows app, the Keychain on Apple. */
export async function enrollUnlock(name: string, deviceOnly: boolean, text: PromptText): Promise<Enrolled> {
  if (kind !== 'android' && kind !== 'windows' && kind !== 'apple') return enrollPasskey(name, deviceOnly)
  const inv = tauriInvoke()
  if (!inv) throw new Error('not the app')
  const alias = hexId()
  let r: any
  try { r = await inv('plugin:onchato-bio|enroll', { alias, ...hostText(text) }) } catch (e) { throw mapHost(e) }
  const secret = unb64(String(r?.secret ?? ''))
  if (kind === 'windows' || kind === 'apple') {
    const k = kind === 'windows' ? 'windows-hello' as const : 'apple-keychain' as const
    if (secret.length !== 32) { forgetUnlock({ kind: k, alias } as any); throw new Error(`${biometryName} answered without a key`) }
    return { kind: k, alias, synced: false, secret }
  }
  if (secret.length !== 32 || !r?.iv || !r?.ct) { forgetUnlock({ kind: 'android-keystore', alias } as any); throw new Error('the keystore answered without a key') }
  return { kind: 'android-keystore', alias, wiv: String(r.iv), wct: String(r.ct), synced: false, secret }
}

/** The slot's secret, after the platform verified the person. */
export async function unlockWith(slot: UnlockSlot, text: PromptText): Promise<{ secret: Uint8Array; synced: boolean | null }> {
  if (slot.kind === 'webauthn-prf') return unlockPasskey(slot)
  const inv = tauriInvoke()
  if (!inv) throw new Error('not the app')
  let r: any
  const sealed = slot.kind === 'android-keystore' ? { iv: slot.wiv, ct: slot.wct } : {}
  try { r = await inv('plugin:onchato-bio|unlock', { alias: slot.alias, ...sealed, ...hostText(text) }) } catch (e) { throw mapHost(e) }
  const secret = unb64(String(r?.secret ?? ''))
  if (secret.length !== 32) throw new UnlockKeyGone()
  return { secret, synced: false }
}

/**
 * The slot is being dropped: delete what stands behind it where we can. A
 * keystore entry, a Hello credential or a Keychain item goes; a passkey stays in the person's password manager
 * (the page cannot delete one), which the UI says.
 */
export function forgetUnlock(slot: UnlockSlot | null) {
  if (!slot || slot.kind === 'webauthn-prf') return
  const inv = tauriInvoke()
  if (inv) void inv('plugin:onchato-bio|remove', { alias: slot.alias }).catch(() => {})
}
