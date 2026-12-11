import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseNetworkProfile, sigUrl } from '../lib/network.ts'

const shipped = JSON.parse(readFileSync(new URL('../../infra/network.json', import.meta.url), 'utf8'))

test('the shipped profile parses, and says what the clients used to hard-code', () => {
  // These are the values the app and the CLI carried as constants before the
  // profile existed. A change here moves every client's store, manifest,
  // feedback and invite links - make it on purpose, never by accident.
  const p = parseNetworkProfile(shipped)
  assert.equal(p.networkId, 'main')
  assert.deepEqual(p.app, { origin: 'https://app.onchato.com', path: '/' })
  assert.deepEqual(p.legacyApp, [{ origin: 'https://onchato.com', path: '/chat' }])
  assert.deepEqual(p.stores, ['https://onchato.com'])
  assert.deepEqual(p.manifestUrls, ['https://onchato.com/release/manifest.json'])
  assert.equal(sigUrl(p.manifestUrls[0]), 'https://onchato.com/release/manifest.sig')
  assert.equal(p.feedback, 'https://onchato.com/feedback')
  assert.equal(p.home, 'https://onchato.com/')
})

test('origins come back without a trailing slash, and legacyApp may be absent', () => {
  const p = parseNetworkProfile({ ...shipped, stores: ['https://files.example.org/'], legacyApp: undefined })
  assert.deepEqual(p.stores, ['https://files.example.org'])
  assert.deepEqual(p.legacyApp, [])
})

test('http is accepted only on loopback, for a developer\'s own store', () => {
  assert.deepEqual(parseNetworkProfile({ ...shipped, stores: ['http://127.0.0.1:9202'] }).stores, ['http://127.0.0.1:9202'])
  assert.throws(() => parseNetworkProfile({ ...shipped, stores: ['http://files.example.org'] }), /must be https/)
})

test('a profile that would point a client at half a network is refused, with the reason', () => {
  const bad: [string, unknown, RegExp][] = [
    ['not an object', null, /not an object/],
    ['unknown version', { ...shipped, v: 2 }, /unknown version/],
    ['no networkId', { ...shipped, networkId: '' }, /networkId/],
    ['networkId with a space', { ...shipped, networkId: 'my net' }, /networkId/],
    ['no operator', { ...shipped, operator: '  ' }, /operator/],
    ['app with a path in the origin', { ...shipped, app: { origin: 'https://a.example/x', path: '/' } }, /bare origin/],
    ['app path without a slash', { ...shipped, app: { origin: 'https://a.example', path: 'x' } }, /path must start/],
    ['no stores', { ...shipped, stores: [] }, /stores is empty/],
    ['a store with a path', { ...shipped, stores: ['https://a.example/f'] }, /bare origin/],
    ['a store with credentials', { ...shipped, stores: ['https://u:p@a.example'] }, /credentials/],
    ['too many stores', { ...shipped, stores: Array.from({ length: 9 }, (_, i) => `https://s${i}.example`) }, /more than 8/],
    ['a manifest that is not .json', { ...shipped, manifestUrls: ['https://a.example/manifest'] }, /\.json/],
    ['a feedback URL with a query', { ...shipped, feedback: 'https://a.example/fb?to=x' }, /query or fragment/],
    ['no home', { ...shipped, home: undefined }, /home is missing/],
  ]
  for (const [name, raw, why] of bad) assert.throws(() => parseNetworkProfile(raw), why, name)
})

const RING = {
  url: 'https://onchato.com/ring',
  pub: 'A'.repeat(43) + '=',
  fcm: { projectId: 'onchato', apiKey: 'AIzaXYZ', senderId: '1234', androidAppId: '1:1234:android:ab', iosAppId: '1:1234:ios:cd' },
}

test('the shipped network can ring an iPhone: its profile carries the iOS Firebase key', () => {
  // Without it the iOS plugin refuses enable (plugins/onchato-ring/ios).
  assert.match(parseNetworkProfile(shipped).ring?.fcm.iosApiKey ?? '', /^AIza[A-Za-z0-9_-]{35}$/)
})

test('the ring is optional: absent means no bell; present it is checked whole', () => {
  assert.equal(parseNetworkProfile({ ...shipped, ring: undefined }).ring, undefined)
  const p = parseNetworkProfile({ ...shipped, ring: RING })
  assert.equal(p.ring?.url, 'https://onchato.com/ring')
  assert.equal(p.ring?.fcm.androidAppId, '1:1234:android:ab')
  assert.throws(() => parseNetworkProfile({ ...shipped, ring: { ...RING, pub: 'short' } }), /ring.pub/)
  assert.throws(() => parseNetworkProfile({ ...shipped, ring: { ...RING, url: 'http://onchato.com/ring' } }), /must be https/)
  assert.throws(() => parseNetworkProfile({ ...shipped, ring: { ...RING, fcm: { ...RING.fcm, apiKey: '' } } }), /ring.fcm.apiKey/)
  assert.throws(() => parseNetworkProfile({ ...shipped, ring: { url: RING.url, pub: RING.pub } }), /ring.fcm/)
  // The iOS key is optional (no key: an iPhone cannot turn the ring on), checked when present.
  assert.equal(p.ring?.fcm.iosApiKey, undefined)
  assert.equal(parseNetworkProfile({ ...shipped, ring: { ...RING, fcm: { ...RING.fcm, iosApiKey: 'AIzaIOS' } } }).ring?.fcm.iosApiKey, 'AIzaIOS')
  assert.throws(() => parseNetworkProfile({ ...shipped, ring: { ...RING, fcm: { ...RING.fcm, iosApiKey: '' } } }), /ring.fcm.iosApiKey/)
  assert.throws(() => parseNetworkProfile({ ...shipped, ring: { ...RING, fcm: { ...RING.fcm, iosApiKey: 'a b' } } }), /ring.fcm.iosApiKey/)
})
