#!/usr/bin/env node
/**
 * play-upload.mjs - the Android App Bundle to Google Play's INTERNAL testing
 * track, and a check that the credentials for it work.
 *
 *   PLAY_SERVICE_ACCOUNT_JSON='{...}' node scripts/play-upload.mjs --check
 *   PLAY_SERVICE_ACCOUNT_JSON='{...}' node scripts/play-upload.mjs --aab app.aab [--notes "..."] [--name 0.8.17]
 *
 * Why our own and not a marketplace action: the service account key is a
 * credential to publish in our name, and the step that holds it should be
 * code we can read in one sitting - a JWT, four REST calls, nothing else.
 *
 * Internal track only, on purpose (the user's call, 2026-12-07): CI uploads,
 * a person promotes to production in Play Console. The service account is
 * granted "release to testing tracks" and nothing more, so even a bug here
 * cannot reach production.
 *
 * --check opens an edit, reads the internal track and DELETES the edit: proof
 * that the key is valid and the account may act on this app, with nothing sent.
 */
import { createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const PACKAGE = 'com.onchato.chat'
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'
const UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications'
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher'

const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

/** The signed assertion Google trades for an access token (RFC 7523, RS256). */
export function assertion(sa, now = Math.floor(Date.now() / 1000)) {
  for (const k of ['client_email', 'private_key']) if (!sa?.[k]) throw new Error(`the service account JSON has no ${k}`)
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }))
  const sig = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(sa.private_key)
  return `${head}.${claims}.${b64url(sig)}`
}

export async function token(sa, fetchFn = fetch) {
  const r = await fetchFn(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion(sa) }).toString(),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || !j.access_token) throw new Error(`token: HTTP ${r.status} ${j.error ?? ''} ${j.error_description ?? ''}`.trim())
  return j.access_token
}

/** A thin client: every call names what it was doing when it fails. */
export function client(tok, fetchFn = fetch, pkg = PACKAGE) {
  const call = async (what, url, init = {}) => {
    const r = await fetchFn(url, { ...init, headers: { authorization: `Bearer ${tok}`, ...(init.headers ?? {}) } })
    const text = await r.text()
    if (!r.ok) throw new Error(`${what}: HTTP ${r.status} ${text.slice(0, 300)}`)
    return text ? JSON.parse(text) : {}
  }
  const json = (body) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return {
    open: () => call('open an edit', `${API}/${pkg}/edits`, { method: 'POST', ...json({}) }),
    track: (id, t) => call(`read the ${t} track`, `${API}/${pkg}/edits/${id}/tracks/${t}`),
    bundle: (id, bytes) => call('upload the bundle', `${UPLOAD}/${pkg}/edits/${id}/bundles?uploadType=media`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes }),
    release: (id, t, rel) => call(`put the release on ${t}`, `${API}/${pkg}/edits/${id}/tracks/${t}`, { method: 'PUT', ...json({ track: t, releases: [rel] }) }),
    commit: (id) => call('commit the edit', `${API}/${pkg}/edits/${id}:commit`, { method: 'POST' }),
    drop: (id) => call('delete the edit', `${API}/${pkg}/edits/${id}`, { method: 'DELETE' }),
  }
}

export async function check(c) {
  const e = await c.open()
  try {
    const t = await c.track(e.id, 'internal').catch((err) => ({ releases: [], note: err.message }))
    const codes = (t.releases ?? []).flatMap((r) => r.versionCodes ?? [])
    return { ok: true, internal: codes, note: t.note }
  } finally { await c.drop(e.id).catch(() => {}) }
}

export async function upload(c, bytes, { name, notes } = {}) {
  const e = await c.open()
  try {
    const b = await c.bundle(e.id, bytes)
    const rel = { status: 'completed', versionCodes: [String(b.versionCode)] }
    if (name) rel.name = name
    if (notes) rel.releaseNotes = [{ language: 'en-US', text: notes.slice(0, 500) }]
    await c.release(e.id, 'internal', rel)
    await c.commit(e.id)
    return { versionCode: b.versionCode }
  } catch (err) {
    await c.drop(e.id).catch(() => {}) // a half-made edit would block the next one
    throw err
  }
}

// ---- command line ------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('play-upload.mjs')) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const fail = (m) => { console.error(`play-upload: ${m}`); process.exit(1) }
  let sa
  try { sa = JSON.parse(process.env.PLAY_SERVICE_ACCOUNT_JSON ?? '') } catch { fail('PLAY_SERVICE_ACCOUNT_JSON is missing or not JSON') }
  try {
    const c = client(await token(sa))
    if (process.argv.includes('--check')) {
      const r = await check(c)
      console.log(`ok: ${sa.client_email} may act on ${PACKAGE}; internal track has versionCode(s) ${r.internal.join(', ') || 'none'}${r.note ? ` (${r.note})` : ''}`)
    } else {
      const aab = arg('--aab') ?? fail('--aab <file> or --check')
      const r = await upload(c, readFileSync(aab), { name: arg('--name'), notes: arg('--notes') })
      console.log(`ok: versionCode ${r.versionCode} is on the internal track of ${PACKAGE}; promote it to production in Play Console`)
    }
  } catch (e) { fail(e.message) }
}
