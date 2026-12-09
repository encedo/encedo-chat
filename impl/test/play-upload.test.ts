/**
 * scripts/play-upload.mjs against a stand-in for Google's token and Play APIs.
 * Pinned: the JWT verifies under the service account's key, an upload ends in
 * a commit on the INTERNAL track (never production), --check leaves nothing
 * behind, and a failed upload deletes its edit.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, createVerify } from 'node:crypto'
// @ts-ignore - a plain .mjs script
import { assertion, token, client, check, upload, PACKAGE } from '../../scripts/play-upload.mjs'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const SA = { client_email: 'play-upload@x.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), token_uri: 'https://oauth2.test/token' }

function fakeApi(opts: { failBundle?: boolean } = {}) {
  const calls: { method: string; url: string; body?: any }[] = []
  const fetchFn = async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET'
    calls.push({ method, url, body: typeof init.body === 'string' ? init.body : init.body ? '<bytes>' : undefined })
    const ok = (j: any) => ({ ok: true, status: 200, json: async () => j, text: async () => JSON.stringify(j) })
    if (url.startsWith('https://oauth2.test')) return ok({ access_token: 'T' })
    if (method === 'POST' && url.endsWith('/edits')) return ok({ id: 'E1' })
    if (url.includes('/bundles')) return opts.failBundle ? { ok: false, status: 403, text: async () => 'denied', json: async () => ({}) } : ok({ versionCode: 8017 })
    if (method === 'GET' && url.includes('/tracks/internal')) return ok({ releases: [{ versionCodes: ['8016'] }] })
    return ok({})
  }
  return { calls, fetchFn }
}

test('the assertion is a JWT the service account key signed, for the Play scope', () => {
  const [h, c, s] = assertion(SA, 1000).split('.')
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString())
  assert.equal(claims.iss, SA.client_email)
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/androidpublisher')
  assert.equal(claims.exp - claims.iat, 3600)
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url')), 'signature verifies')
  assert.ok(!createVerify('RSA-SHA256').update(`${h}.x${c}`).verify(publicKey, Buffer.from(s, 'base64url')), 'and a changed claim does not')
})

test('an upload lands on the internal track and is committed - never production', async () => {
  const { calls, fetchFn } = fakeApi()
  const c = client(await token(SA, fetchFn), fetchFn)
  const r = await upload(c, Buffer.from('aab'), { name: '0.8.17', notes: 'notes' })
  assert.equal(r.versionCode, 8017)
  const put = calls.find((x) => x.method === 'PUT')!
  assert.match(put.url, new RegExp(`/applications/${PACKAGE}/edits/E1/tracks/internal$`))
  const rel = JSON.parse(put.body).releases[0]
  assert.deepEqual(rel.versionCodes, ['8017'])
  assert.equal(rel.status, 'completed')
  assert.ok(calls.some((x) => x.url.endsWith('/edits/E1:commit')), 'committed')
  assert.ok(!calls.some((x) => /tracks\/(production|beta|alpha)/.test(x.url)), 'no other track is touched')
})

test('a failed upload deletes its edit and says what failed', async () => {
  const { calls, fetchFn } = fakeApi({ failBundle: true })
  const c = client('T', fetchFn)
  await assert.rejects(upload(c, Buffer.from('aab')), /upload the bundle: HTTP 403/)
  assert.ok(calls.some((x) => x.method === 'DELETE' && x.url.endsWith('/edits/E1')), 'the half-made edit is gone')
  assert.ok(!calls.some((x) => x.url.endsWith(':commit')))
})

test('--check reads the internal track and leaves nothing behind', async () => {
  const { calls, fetchFn } = fakeApi()
  const r = await check(client('T', fetchFn))
  assert.deepEqual(r.internal, ['8016'])
  assert.ok(calls.some((x) => x.method === 'DELETE' && x.url.endsWith('/edits/E1')), 'the edit is deleted')
  assert.ok(!calls.some((x) => x.url.includes('/bundles') || x.url.endsWith(':commit')), 'nothing uploaded or committed')
})

test('the release job: tag only, behind the release environment, both scripts, nothing else holds the key', async () => {
  const { readFileSync } = await import('node:fs')
  const wf = readFileSync(new URL('../../.github/workflows/desktop.yml', import.meta.url), 'utf8')
  // The job alone: up to the next job key, not to the end of the file - a job
  // added after it is not this job (ios-testflight, with its own actions).
  const from = wf.indexOf('\n  play-internal:')
  const body = wf.indexOf('\n', from + 1)
  const next = wf.slice(body).search(/\n {2}[A-Za-z0-9_-]+:\n/)
  const job = next < 0 ? wf.slice(from) : wf.slice(from, body + next + 1)
  assert.ok(job.length > 100, 'the job exists')
  assert.match(job, /\n {4}environment: release\n/, 'the upload key sits behind the reviewer gate')
  assert.match(job, /if: startsWith\(github\.ref, 'refs\/tags\/v'\)/, 'only a release tag uploads')
  assert.match(job, /scripts\/play-keystore\.sh sign/)
  assert.match(job, /node scripts\/play-upload\.mjs --aab/)
  assert.ok(!/uses: (?!actions\/)/.test(job), 'no third-party action ever sees the service account key')
  assert.equal((wf.match(/secrets\.PLAY_SERVICE_ACCOUNT_JSON/g) ?? []).length, 1, 'one step, one job holds it')
})
