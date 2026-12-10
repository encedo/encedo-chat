/**
 * The ring broker (infra/ring/, SPEC.md 7.6), driven over real HTTP with a stub
 * FCM. What it must never do is the whole test: ring for a capability that is
 * not sealed to it or has expired, ring the same phone twice inside the gap,
 * or spend somebody's turn on a push that did not happen.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ringHandler, DAILY_CAP } from '../../infra/ring/ring.mjs'
import { fcmSender, ringMessage } from '../../infra/ring/fcm.mjs'
import { sealCap, sealNote, newRingKey, RING_GAP_MS } from '../lib/ring.ts'
import { generateX25519 } from '../lib/x25519.ts'

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64')

async function broker(push: (token: string, note: string) => Promise<string>) {
  const key = await generateX25519()
  let t = 1_765_000_000_000
  const pushed: string[] = []
  const srv = createServer(ringHandler({
    key, now: () => t, log: () => {},
    push: async (token: string, note: string) => { pushed.push(token); return push(token, note) },
  }))
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const url = `http://127.0.0.1:${(srv.address() as any).port}/ring`
  const post = async (body: unknown) => (await fetch(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })).status
  const ring = async (token: string, opts: { exp?: number; to?: Uint8Array } = {}) => {
    const cap = await sealCap(opts.to ?? key.pub, token, opts.exp ?? Math.floor(t / 1000) + 3600)
    return post({ cap: b64(cap), note: b64(await sealNote(newRingKey(), t)) })
  }
  return { key, srv, post, ring, pushed, advance: (ms: number) => { t += ms }, now: () => t }
}

test('a sealed, live capability rings: the broker opens the token and hands it to FCM', async (t) => {
  const b = await broker(async () => 'sent')
  t.after(() => b.srv.close())
  assert.equal(await b.ring('phone-1'), 202)
  assert.deepEqual(b.pushed, ['phone-1'])
})

test('a capability sealed to another broker, or expired, rings nobody', async (t) => {
  const b = await broker(async () => 'sent')
  t.after(() => b.srv.close())
  const other = await generateX25519()
  assert.equal(await b.ring('phone-1', { to: other.pub }), 403)
  assert.equal(await b.ring('phone-1', { exp: Math.floor(b.now() / 1000) }), 403)
  assert.deepEqual(b.pushed, [])
})

test('one ring per phone per gap, counted per token not per capability', async (t) => {
  const b = await broker(async () => 'sent')
  t.after(() => b.srv.close())
  assert.equal(await b.ring('phone-1'), 202)
  // A second contact's capability for the same phone: different bytes, same token.
  assert.equal(await b.ring('phone-1'), 429)
  assert.equal(await b.ring('phone-2'), 202, 'another phone is not held up')
  b.advance(RING_GAP_MS)
  assert.equal(await b.ring('phone-1'), 202)
})

test('the daily cap holds however the rings are spaced', async (t) => {
  const b = await broker(async () => 'sent')
  t.after(() => b.srv.close())
  // Start of a UTC day, so the loop does not cross midnight.
  b.advance(86_400_000 - (b.now() % 86_400_000))
  for (let i = 0; i < DAILY_CAP; i++) { assert.equal(await b.ring('phone-1'), 202, `ring ${i}`); b.advance(RING_GAP_MS) }
  assert.equal(await b.ring('phone-1'), 429)
})

test('a dead token is reported as gone; a failed push does not use up the turn', async (t) => {
  let answer = 'gone'
  const b = await broker(async () => answer)
  t.after(() => b.srv.close())
  assert.equal(await b.ring('phone-1'), 410)
  b.advance(RING_GAP_MS)
  answer = 'error'
  assert.equal(await b.ring('phone-2'), 502)
  answer = 'sent'
  assert.equal(await b.ring('phone-2'), 202, 'FCM failed, so the caller may try again at once')
})

test('malformed requests are refused before anything is opened', async (t) => {
  const b = await broker(async () => 'sent')
  t.after(() => b.srv.close())
  assert.equal(await b.post('not json'), 400)
  assert.equal(await b.post({ cap: 'AAAA', note: 'AAAA' }), 400)
  assert.equal(await b.post({ cap: '!!!', note: '???' }), 400)
  assert.equal(await b.post('x'.repeat(5000)), 413)
  assert.deepEqual(b.pushed, [])
})

test('the FCM message: a high-priority data message for Android, a localised alert for iOS, no words of ours', () => {
  const m = ringMessage('tok', 'bm90ZQ==').message as any
  assert.equal(m.token, 'tok')
  assert.deepEqual(m.data, { n: 'bm90ZQ==' })
  assert.equal(m.android.priority, 'high')
  assert.equal(m.apns.headers['apns-push-type'], 'alert')
  assert.deepEqual(m.apns.payload.aps.alert, { 'title-loc-key': 'ring.title', 'loc-key': 'ring.body' })
  assert.equal(m.notification, undefined, 'a top-level notification would turn the Android data message into a system banner')
  assert.equal(m.apns.payload.aps['content-available'], undefined)
})

test('the FCM sender trades a signed JWT for an access token once, and maps a dead token to gone', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ring-sa-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const sa = join(dir, 'sa.json')
  writeFileSync(sa, JSON.stringify({ project_id: 'proj', client_email: 'x@proj.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }))
  const calls: string[] = []
  let sendStatus = 200
  const fetchImpl = async (url: string, init: any) => {
    calls.push(url)
    if (url.includes('oauth2')) {
      assert.match(String(init.body), /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/)
      return new Response(JSON.stringify({ access_token: 'AT', expires_in: 3600 }))
    }
    assert.equal(init.headers.authorization, 'Bearer AT')
    assert.match(url, /\/v1\/projects\/proj\/messages:send$/)
    return sendStatus === 200 ? new Response('{}') : new Response(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 })
  }
  const s = fcmSender(sa, { fetchImpl: fetchImpl as any, log: () => {} })
  assert.equal(await s.send('tok', 'n'), 'sent')
  assert.equal(await s.send('tok', 'n'), 'sent')
  assert.equal(calls.filter((u) => u.includes('oauth2')).length, 1, 'the access token is reused')
  sendStatus = 404
  assert.equal(await s.send('tok', 'n'), 'gone')
})
