/**
 * attest.test.ts - SPEC.md 7.7: the contact's answer to "is your key in a HEM?"
 * and what A concludes from it.
 *
 * A fake device signs the tokens here exactly as firmware 1.3 does
 * (`config/attestation`: ES256 by the device key, the key block, the ECDH-MAC
 * PoP over A's ephemeral key) under a test PKI shaped like Encedo's
 * (fixtures/attest-pki, `make.sh`). The real Encedo CAs are checked by their
 * fingerprints, and once against a token of the test PKI: the compiled-in root
 * must refuse it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, webcrypto as wc } from 'node:crypto'
import {
  makeAsk, checkAnswer, attested, AttestPace, ATTEST_AUD, emptyAttestBook, loadAttestBook, saveAttestBook,
  type AttestAsk,
} from '../lib/attest.ts'
import { ENCEDO_CAS, ENCEDO_CA_SHA256, DEVICE_CA_CN } from '../lib/encedo-pki.ts'
import { decodeEnvelope, encodeEnvelope, envAttestReq, envAttestRes } from '../lib/envelope.ts'
import { hemKid } from '../lib/descr.ts'
import { b64, unb64 } from '../lib/wc.ts'

const subtle = wc.subtle
const PKI = JSON.parse(readFileSync(new URL('./fixtures/attest-pki/pki.json', import.meta.url), 'utf8'))
/** The app's pool shape: root + the two device CAs; the signer branch is not in it. */
const POOL = [PKI.cas.root, PKI.cas.custody, PKI.cas.epa]

const te = new TextEncoder()
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length } return o }
const canon = (b: Uint8Array) => cat(new Uint8Array([b.length >> 8, b.length & 0xff]), b)
const pemDer = (p: string) => new Uint8Array(Buffer.from(p.replace(/-----[^-]+-----|\s/g, ''), 'base64'))
const derSha = async (pem: string) => Buffer.from(await subtle.digest('SHA-256', pemDer(pem))).toString('hex')
/** The device CAs of the test PKI, by the SHA-256 of their DER (what the SDK pins). */
const DEVICE_CAS = [await derSha(PKI.cas.custody), await derSha(PKI.cas.epa)]
const TEST = { cas: POOL, rootSha256: PKI.rootSha256, deviceCaSha256: DEVICE_CAS }

/** B's identity key: an X25519 pair, as the HEM holds it. */
async function identity() {
  const k = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']) as CryptoKeyPair
  const pub = new Uint8Array(await subtle.exportKey('raw', k.publicKey))
  return { priv: k.privateKey, pub, pubB64: b64(pub) }
}

/** The device key of the fixture PKI. */
const devKey = await subtle.importKey('pkcs8', pemDer(PKI.device.pkcs8), { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])
const devJwk = await subtle.exportKey('jwk', devKey) as JsonWebKey
const devPoint = cat(new Uint8Array([4]), Buffer.from(devJwk.x!, 'base64url'), Buffer.from(devJwk.y!, 'base64url'))

interface Fake {
  assurance?: string
  derived?: boolean
  privatekey?: boolean
  /** the key the device says it attests (default: the identity) */
  keyPub?: Uint8Array
  tamperMac?: boolean
  aud?: string
}

/** What firmware 1.3 returns for `config/attestation` with kid + ECDH PoP. */
async function deviceAnswer(ask: AttestAsk, id: { priv: CryptoKey; pub: Uint8Array }, f: Fake = {}): Promise<string> {
  const nonce = unb64(ask.nonce), eph = unb64(ask.eph)
  const aud = f.aud ?? ATTEST_AUD
  const keyPub = f.keyPub ?? id.pub
  // PoP: ss = X25519(IK, eph); mac = HMAC(HKDF(ss, nonce, info), info | nonce | eph)
  const ephKey = await subtle.importKey('raw', eph, { name: 'X25519' }, false, [])
  const ss = new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: ephKey }, id.priv, 256))
  const info = cat(canon(te.encode('encedo-attest-pop:v1:ecdh')), canon(te.encode(aud)), canon(keyPub))
  const ikm = await subtle.importKey('raw', ss, 'HKDF', false, ['deriveBits'])
  const mk = new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: nonce, info }, ikm, 256))
  const hk = await subtle.importKey('raw', mk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await subtle.sign('HMAC', hk, cat(info, canon(nonce), canon(eph))))
  if (f.tamperMac) mac[0] ^= 1
  const iat = Math.floor(Date.now() / 1000)
  const header = { alg: 'ES256', typ: 'encedo-attest+jwt', kid: createHash('sha1').update(devPoint).digest('hex'),
    jwk: { kty: 'EC', crv: 'P-256', x: devJwk.x, y: devJwk.y } }
  const body = {
    iss: 'https://attest.encedo.com', aud, iat, exp: iat + 300, nonce: b64(nonce), jti: wc.randomUUID(),
    device: { hwv: 'PPA rev 2.2', fwv: 'Encedo nGINE FW v1.3.1', blv: 'Encedo Secure Bootloader v2.0.2', assurance: f.assurance ?? 'hard', cc_mode: 0, policy: [] },
    auth: { v: 1, iat: iat - 30, age: 30, mth: 'pwd', tts: true },
    key: { kid: await hemKid(keyPub), type: 'CURVE25519', modes: ['ECDH'], pubkey: { primary: b64(keyPub) },
      properties: { privatekey: f.privatekey ?? true, derived: f.derived ?? false }, created: iat - 99, updated: iat - 99 },
    pop: { mac: b64(mac) },
  }
  const signing = `${b64u(te.encode(JSON.stringify(header)))}.${b64u(te.encode(JSON.stringify(body)))}`
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, devKey, te.encode(signing)))
  return `${signing}.${b64u(sig)}`
}

test('the compiled-in Encedo CAs are the ones the SDK pins', async () => {
  const sdk = readFileSync(new URL('../../hem-sdk-js/hem-sdk.js', import.meta.url), 'utf8')
  const root = /ENCEDO_ROOT_SHA256 = '([0-9a-f]{64})'/.exec(sdk)?.[1]
  assert.equal(ENCEDO_CA_SHA256.root, root, 'the root fingerprint must be the SDK\'s')
  for (const [name, pem] of Object.entries(ENCEDO_CAS)) {
    assert.equal(createHash('sha256').update(pemDer(pem)).digest('hex'), (ENCEDO_CA_SHA256 as any)[name], `${name}: bytes and fingerprint disagree`)
  }
  // The device CAs as the newer SDK pins them (ENCEDO_DEVICE_CA_SHA256).
  assert.equal(ENCEDO_CA_SHA256.custody, '1f1751e757c04ed3e8a897f8793bef6ae41e707c5e0d5545df9ecd9c1dec5c67')
  assert.equal(ENCEDO_CA_SHA256.epaCustody, 'fa6b1688b86e6e6e3bdff8efec29de3d77eb8bdd11237c723f16e1ad85f5591e')
  assert.match(ENCEDO_CAS.custody, /-----BEGIN CERTIFICATE-----/)
  assert.deepEqual(DEVICE_CA_CN, { hard: 'Encedo Custody CA', soft: 'Encedo EPA Custody CA' })
})

test('a question carries a fresh 32-byte nonce and ephemeral key, and decodes as attest-req', async () => {
  const id = await identity()
  const a = await makeAsk(id.pubB64), b = await makeAsk(id.pubB64)
  assert.equal(unb64(a.nonce).length, 32)
  assert.equal(unb64(a.eph).length, 32)
  assert.notEqual(a.nonce, b.nonce)
  assert.notEqual(a.eph, b.eph)
  assert.equal(a.state.kid, await hemKid(id.pub), 'the question names the key A holds for B')
  const env = decodeEnvelope(encodeEnvelope(envAttestReq(1, a.nonce, a.eph))) as any
  assert.deepEqual([env.t, env.nonce, env.eph], ['attest-req', a.nonce, a.eph])
})

test('the decoder drops a malformed question or answer', () => {
  const enc = (o: any) => decodeEnvelope(te.encode(JSON.stringify({ v: 1, id: 'x', ts: 1, seq: 1, ...o })))
  const ok32 = 'A'.repeat(43) + '='
  assert.ok(enc({ t: 'attest-req', nonce: ok32, eph: ok32 }))
  assert.equal(enc({ t: 'attest-req', nonce: 'AAAA', eph: ok32 }), null, 'a short nonce')
  assert.equal(enc({ t: 'attest-req', nonce: ok32 }), null, 'no ephemeral key')
  assert.ok(enc({ t: 'attest-res', ref: 'r1', kind: 'soft' }))
  assert.ok(enc({ t: 'attest-res', ref: 'r1', kind: 'hem', jwt: 'a.b.c', crt: 'AAAA' }))
  assert.ok(enc({ t: 'attest-res', ref: 'r1', kind: 'hem', jwt: 'a.b.c' }), 'a device without a certificate')
  assert.equal(enc({ t: 'attest-res', ref: 'r1', kind: 'soft', jwt: 'a.b.c' }), null, 'soft carries no token')
  assert.equal(enc({ t: 'attest-res', ref: 'r1', kind: 'hem' }), null, 'hem without a token')
  assert.equal(enc({ t: 'attest-res', ref: 'r1', kind: 'hem', jwt: 'not a jwt' }), null)
  assert.equal(enc({ t: 'attest-res', ref: 'r1', kind: 'hem', jwt: 'a.b.' + 'c'.repeat(9000) }), null, 'over the bound')
  assert.equal(enc({ t: 'attest-res', ref: '', kind: 'soft' }), null, 'no reference')
  assert.equal(enc({ t: 'attest-res', ref: 'r1', kind: 'maybe' }), null)
  const res = decodeEnvelope(encodeEnvelope(envAttestRes(2, 'q', { kind: 'hem', jwt: 'a.b.c', crt: 'QUJD' }))) as any
  assert.deepEqual([res.ref, res.kind, res.jwt, res.crt], ['q', 'hem', 'a.b.c', 'QUJD'])
})

test('a genuine hardware answer is hard, names the device and the sign-in', async () => {
  const id = await identity()
  const ask = await makeAsk(id.pubB64)
  const jwt = await deviceAnswer(ask, id)
  const r = await checkAnswer({ kind: 'hem', jwt, crt: PKI.certs.custody }, ask, id.pubB64, TEST)
  assert.equal(r.level, 'hard', r.why)
  assert.equal(r.skid, createHash('sha1').update(devPoint).digest('hex'))
  assert.equal(r.mth, 'pwd')
  assert.match(r.fwv!, /1\.3\.1/)
  assert.ok(attested(r, id.pubB64))
  assert.ok(!attested(r, (await identity()).pubB64), 'a mark belongs to the key it was made for')
})

test('an EPA answer whose certificate chains through the EPA CA is soft', async () => {
  const id = await identity()
  const ask = await makeAsk(id.pubB64)
  const jwt = await deviceAnswer(ask, id, { assurance: 'soft' })
  const r = await checkAnswer({ kind: 'hem', jwt, crt: PKI.certs.epa }, ask, id.pubB64, TEST)
  assert.equal(r.level, 'soft', r.why)
  assert.ok(attested(r, id.pubB64))
})

test('what does not prove the claim is failed, each for its own reason', async () => {
  const id = await identity()
  const other = await identity()
  const cases: Array<[string, (ask: AttestAsk) => Promise<any>, string, any?]> = [
    ['another key than the contact\'s', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id, { keyPub: other.pub }), crt: PKI.certs.custody }), 'failed'],
    ['a PoP that does not check out', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id, { tamperMac: true }), crt: PKI.certs.custody }), 'failed'],
    ['made for another verifier', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id, { aud: 'bank.example' }), crt: PKI.certs.custody }), 'failed'],
    ['a public key imported alone', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id, { privatekey: false }), crt: PKI.certs.custody }), 'failed'],
    ['claims hard, certificate from the EPA CA', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id), crt: PKI.certs.epa }), 'failed'],
    ['claims soft, certificate from the PPA CA', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id, { assurance: 'soft' }), crt: PKI.certs.custody }), 'failed'],
    ['a certificate of the signer branch (not in the pool)', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id), crt: PKI.certs.signer }), 'failed'],
    ['a certificate of the signer branch (in the pool)', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id), crt: PKI.certs.signer }), 'failed',
      { cas: [...POOL, PKI.cas.signer], rootSha256: PKI.rootSha256, deviceCaSha256: DEVICE_CAS }],
    ['a device certificate issued by the root itself', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id), crt: PKI.certs.root }), 'failed'],
    ['hard with no certificate at all', async (ask) => ({ kind: 'hem', jwt: await deviceAnswer(ask, id) }), 'failed'],
    ['a token that is not one', async () => ({ kind: 'hem', jwt: 'a.b.c' }), 'failed'],
  ]
  for (const [what, make, want, opts] of cases) {
    const ask = await makeAsk(id.pubB64)
    const r = await checkAnswer(await make(ask), ask, id.pubB64, opts ?? TEST)
    assert.equal(r.level, want, `${what}: got ${r.level} (${r.why})`)
    assert.ok(!attested(r, id.pubB64), what)
  }
  // An answer to ANOTHER question (its nonce and ephemeral key) does not answer this one.
  const ask1 = await makeAsk(id.pubB64), ask2 = await makeAsk(id.pubB64)
  const r = await checkAnswer({ kind: 'hem', jwt: await deviceAnswer(ask1, id), crt: PKI.certs.custody }, ask2, id.pubB64, TEST)
  assert.equal(r.level, 'failed')
  assert.match(r.why!, /nonce/)
})

test('the compiled-in root refuses a device of any other PKI', async () => {
  const id = await identity()
  const ask = await makeAsk(id.pubB64)
  const r = await checkAnswer({ kind: 'hem', jwt: await deviceAnswer(ask, id), crt: PKI.certs.custody }, ask, id.pubB64)
  assert.equal(r.level, 'failed')
  assert.match(r.why!, /chain:/)
})

test('in a HEM but put there from outside is imported; EPA without a chain is not confirmed; soft is software', async () => {
  const id = await identity()
  let ask = await makeAsk(id.pubB64)
  let r = await checkAnswer({ kind: 'hem', jwt: await deviceAnswer(ask, id, { derived: true }), crt: PKI.certs.custody }, ask, id.pubB64, TEST)
  assert.equal(r.level, 'imported', r.why)
  assert.ok(!attested(r, id.pubB64))
  ask = await makeAsk(id.pubB64)
  r = await checkAnswer({ kind: 'hem', jwt: await deviceAnswer(ask, id, { assurance: 'soft' }) }, ask, id.pubB64, TEST)
  assert.equal(r.level, 'epa-unverified', r.why)
  assert.ok(!attested(r, id.pubB64))
  ask = await makeAsk(id.pubB64)
  r = await checkAnswer({ kind: 'soft' }, ask, id.pubB64, TEST)
  assert.equal(r.level, 'software')
  assert.ok(!attested(r, id.pubB64))
})

test('one question per contact per hour; a question that never left gives the turn back', () => {
  const p = new AttestPace(3600_000)
  assert.equal(p.take('k', 0), true)
  assert.equal(p.take('k', 1000), false)
  assert.equal(p.take('other', 1000), true, 'per contact')
  assert.ok(p.wait('k', 1000) > 3_500_000)
  assert.equal(p.take('k', 3600_000), true)
  p.undo('k')
  assert.equal(p.take('k', 3600_001), true)
})

test('the results are sealed per identity and a foreign record is not read', async () => {
  const store = new Map<string, string>()
  const kv = { keys: () => [...store.keys()], get: (k: string) => store.get(k) ?? null, set: (k: string, v: string) => { store.set(k, v) } }
  const names = { kid: 'k1', fixed: { attest: 'ec-x-attest' } } as any
  const base = new Uint8Array(32).fill(7)
  const book = emptyAttestBook()
  book.results.P = { level: 'hard', at: 1, pub: 'P', skid: 'ab' }
  await saveAttestBook(kv, base, names, book)
  assert.ok(!store.get('ec-x-attest')!.includes('hard'), 'sealed, not plain')
  assert.deepEqual((await loadAttestBook(kv, base, names)).results.P.level, 'hard')
  assert.deepEqual(await loadAttestBook(kv, new Uint8Array(32).fill(8), names), emptyAttestBook(), 'another identity\'s key opens nothing')
  store.set('ec-x-attest', JSON.stringify(book))
  assert.deepEqual(await loadAttestBook(kv, base, names), emptyAttestBook(), 'a plain record in its place is ignored')
})

void hex

test('a device certificate from a CA outside the device CAs is refused (chain:not_device)', async () => {
  const id = await identity()
  const ask = await makeAsk(id.pubB64)
  // The EPA CA chains to the root and is in the pool, but not among the device CAs.
  const r = await checkAnswer({ kind: 'hem', jwt: await deviceAnswer(ask, id, { assurance: 'soft' }), crt: PKI.certs.epa }, ask, id.pubB64,
    { ...TEST, deviceCaSha256: [DEVICE_CAS[0]] })
  assert.equal(r.level, 'failed')
  assert.equal(r.why, 'chain:not_device')
})
