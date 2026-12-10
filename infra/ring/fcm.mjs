// fcm.mjs - the one call the ring broker makes: FCM HTTP v1 `messages:send`.
//
// Authenticated with the Firebase project's service account: a JWT signed with
// its RSA key (RS256) is traded at Google's token endpoint for an access token,
// kept until a minute before it expires. Zero dependencies - node:crypto signs,
// fetch posts - like the rest of infra/.
//
// One message serves both platforms, because the broker does not know (and is
// not told) which one a token belongs to: FCM applies the `android` block to an
// Android token and the `apns` block to an iOS one.
//
// - Android: a DATA message at high priority. The app's own service opens the
//   note and posts "Someone is ringing" itself (WAKE-PLAN.md, Platforms).
// - iOS: an ALERT whose text is a localisation key the app ships
//   (`ring.title` / `ring.body`), so no words of ours travel; the note rides as
//   a custom key. Not `content-available`: a silent push is throttled and is not
//   delivered at all to an app the person swiped away.

import { createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'

const b64url = (b) => Buffer.from(b).toString('base64url')

/** The FCM message for one ring. Exported for the test, which pins its shape. */
export function ringMessage(token, noteB64) {
  return {
    message: {
      token,
      data: { n: noteB64 },
      android: { priority: 'high', ttl: '120s' },
      apns: {
        headers: { 'apns-priority': '10', 'apns-push-type': 'alert', 'apns-expiration': '0' },
        payload: { aps: { alert: { 'title-loc-key': 'ring.title', 'loc-key': 'ring.body' }, sound: 'default' } },
      },
    },
  }
}

/**
 * A sender bound to one service account file. `send(token, noteB64)` resolves
 * to 'sent', 'gone' (the token is dead - deleted, uninstalled: a revocation,
 * see SPEC 7.6) or 'error'. Never throws.
 */
export function fcmSender(serviceAccountPath, { fetchImpl = fetch, now = () => Date.now(), log = console.log } = {}) {
  const sa = JSON.parse(readFileSync(serviceAccountPath, 'utf8'))
  if (!sa.client_email || !sa.private_key || !sa.project_id) throw new Error('fcm: not a service account file')
  const sendUrl = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`
  let access = null // { token, until }

  async function accessToken() {
    if (access && now() < access.until) return access.token
    const iat = Math.floor(now() / 1000)
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const claim = b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }))
    const sig = createSign('RSA-SHA256').update(`${head}.${claim}`).sign(sa.private_key, 'base64url')
    const r = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }),
    })
    if (!r.ok) throw new Error(`token endpoint ${r.status}`)
    const j = await r.json()
    access = { token: j.access_token, until: now() + (Number(j.expires_in ?? 3600) - 60) * 1000 }
    return access.token
  }

  return {
    projectId: sa.project_id,
    async send(token, noteB64) {
      try {
        const r = await fetchImpl(sendUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${await accessToken()}` },
          body: JSON.stringify(ringMessage(token, noteB64)),
        })
        if (r.ok) return 'sent'
        const j = await r.json().catch(() => ({}))
        const code = j?.error?.details?.find?.((d) => d?.errorCode)?.errorCode ?? j?.error?.status
        // UNREGISTERED: the app deleted the token or was uninstalled. A token
        // FCM calls invalid will never work either. Both mean "gone".
        if (r.status === 404 || code === 'UNREGISTERED' || code === 'INVALID_ARGUMENT') return 'gone'
        if (r.status === 401) access = null // a revoked access token: fetch a new one next time
        log(`[fail] fcm ${r.status} ${code ?? ''}`)
        return 'error'
      } catch (e) {
        log(`[fail] fcm: ${e?.message ?? e}`)
        return 'error'
      }
    },
  }
}
