// onchato ring broker - "Someone is ringing", forwarded and forgotten (SPEC 7.6).
//
// The app cannot push to a phone by itself: FCM authenticates with the Firebase
// project's service account, and one baked into an app is everybody's. So the
// credential sits here, and this service does nothing else:
//
//   POST /ring  { cap, note }          (base64)
//     -> open `cap` with the broker key  -> the phone's FCM token and expiry
//     -> refuse it expired, or too soon   (one per token per 120 s, a daily cap)
//     -> hand `note` to FCM for that token
//
// It never learns who rings or who is rung: `cap` is the phone's token sealed
// to OUR key by the phone itself, and `note` is sealed to a key only the phone
// and the caller hold. Rate state lives in memory, keyed by a hash of the token,
// and nothing is written to disk. nginx in front does TLS, CORS, the body cap,
// a per-IP limit, keeps no access log for /ring and passes no client address.
//
// Answers: 202 sent, 400 malformed, 403 unopenable or expired, 410 the token is
// gone (a revocation on the phone), 429 too soon, 502 FCM failed.
//
//   node ring.mjs --keygen             # a broker key: private to RING_KEY, public to network.json
//   RING_KEY=/etc/onchato-ring/broker.key FCM_SA=/etc/onchato-ring/fcm.json node ring.mjs
//
// Zero dependencies beyond the repo: the seal is impl/lib/ring.ts, imported,
// not re-typed, so the broker and the app cannot drift apart.

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { openCap, CAP_LEN, NOTE_LEN, RING_GAP_MS } from '../../impl/lib/ring.ts'
import { x25519FromPriv } from '../../impl/lib/x25519.ts'

/** Rings per token per UTC day, whatever the spacing. */
export const DAILY_CAP = 60
const MAX_BODY = 2048

const send = (res, code, obj) => {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
  })
  res.end(body)
}

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0
  req.on('data', (c) => {
    size += c.length
    if (size > MAX_BODY) { req.pause(); reject(new Error('too large')); return }
    chunks.push(c)
  })
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  req.on('error', reject)
})

const unb64 = (s) => (typeof s === 'string' && /^[A-Za-z0-9+/_-]*={0,2}$/.test(s) ? new Uint8Array(Buffer.from(s, 'base64')) : null)

/**
 * The broker as a request handler, so the test can drive it with a stub FCM.
 * `key` is the broker's X25519 key (a `Dh`), `push(token, noteB64)` resolves to
 * 'sent' | 'gone' | 'error'.
 */
export function ringHandler({ key, push, now = () => Date.now(), log = console.log }) {
  // tokenHash -> { last, day, count }. The token itself is never kept.
  const seen = new Map()
  let sweptAt = 0
  const sweep = (t) => {
    if (t - sweptAt < 3_600_000) return
    sweptAt = t
    const today = Math.floor(t / 86_400_000)
    for (const [k, v] of seen) if (v.day !== today && t - v.last > RING_GAP_MS) seen.delete(k)
  }

  return async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '86400',
      })
      res.end(); return
    }
    if (req.method !== 'POST' || req.url !== '/ring') { send(res, 404, { ok: false }); return }
    let body
    try { body = await readBody(req) } catch {
      res.setHeader('connection', 'close')
      send(res, 413, { ok: false }); req.destroy(); return
    }
    let j
    try { j = JSON.parse(body) } catch { send(res, 400, { ok: false, error: 'json' }); return }
    const cap = unb64(j?.cap), note = unb64(j?.note)
    if (!cap || !note || cap.length !== CAP_LEN || note.length !== NOTE_LEN) { send(res, 400, { ok: false, error: 'shape' }); return }

    const opened = await openCap(key, cap)
    const t = now()
    if (!opened) { send(res, 403, { ok: false, error: 'cap' }); return }
    if (opened.exp * 1000 <= t) { send(res, 403, { ok: false, error: 'expired' }); return }

    sweep(t)
    const h = createHash('sha256').update(opened.token).digest('base64url')
    const today = Math.floor(t / 86_400_000)
    const r = seen.get(h) ?? { last: 0, day: today, count: 0 }
    if (r.day !== today) { r.day = today; r.count = 0 }
    if (t - r.last < RING_GAP_MS) { send(res, 429, { ok: false, error: 'soon', retryMs: RING_GAP_MS - (t - r.last) }); return }
    if (r.count >= DAILY_CAP) { send(res, 429, { ok: false, error: 'daily' }); return }
    r.last = t; r.count++
    seen.set(h, r)

    const out = await push(opened.token, Buffer.from(note).toString('base64'))
    // Counts only: no token, no address, nothing that names a phone.
    if (out === 'sent') { log('[ok] ring'); send(res, 202, { ok: true }); return }
    if (out === 'gone') { log('[ok] ring: token gone'); send(res, 410, { ok: false, error: 'gone' }); return }
    // FCM failed: the ring did not happen, so it must not use up the caller's turn.
    r.last = 0; r.count--
    send(res, 502, { ok: false, error: 'fcm' })
  }
}

async function main() {
  if (process.argv.includes('--keygen')) {
    const priv = globalThis.crypto.getRandomValues(new Uint8Array(32))
    const k = await x25519FromPriv(priv)
    console.log(`private (to the RING_KEY file, 0600): ${Buffer.from(priv).toString('base64')}`)
    console.log(`public  (network.json ring.pub):      ${Buffer.from(k.pub).toString('base64')}`)
    return
  }
  const PORT = Number(process.env.PORT ?? 9203)
  const HOST = process.env.HOST ?? '127.0.0.1'
  const keyFile = process.env.RING_KEY, saFile = process.env.FCM_SA
  if (!keyFile || !saFile) { console.error('RING_KEY and FCM_SA are required'); process.exit(2) }
  const priv = new Uint8Array(Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64'))
  if (priv.length !== 32) { console.error('RING_KEY: not a 32-byte base64 key'); process.exit(2) }
  const key = await x25519FromPriv(priv)
  priv.fill(0)
  const { fcmSender } = await import('./fcm.mjs')
  const fcm = fcmSender(saFile)
  createServer(ringHandler({ key, push: fcm.send })).listen(PORT, HOST, () => {
    console.log(`onchato ring on http://${HOST}:${PORT}/ring, FCM project ${fcm.projectId}, broker key ${Buffer.from(key.pub).toString('base64')}`)
  })
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
