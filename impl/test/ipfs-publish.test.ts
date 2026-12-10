/**
 * The release's verification chain on IPFS (scripts/lib/ipfs-publish.mjs,
 * step 6 of scripts/approve-web.mjs), against a fake Kubo RPC and gateway that
 * keep what they are given: the files land flat in <dir> as <tag>-<name>, a
 * file of one block gets exactly the CID the manifest names (or nothing lands
 * at all), and what the gateway gives back must be what was published. The
 * fake refuses files/mkdir as the real node's RPC routes do, and can demand
 * basic auth as the management route does.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { cidV1Raw } from '../lib/cid.ts'
// @ts-ignore - a plain .mjs of scripts/, no types
import { publishRelease, releaseReadme, localCids } from '../../scripts/lib/ipfs-publish.mjs'

const enc = new TextEncoder()

/** A Kubo that understands the six calls the publisher makes. */
async function fakeKubo(opts: { corrupt?: string, auth?: string } = {}) {
  const blocks = new Map<string, Uint8Array>()
  const mfs = new Map<string, string>() // file path -> cid
  const dirs = new Set<string>(['/', '/onchato_official']) // the operator made the folder
  const calls: string[] = []
  const dirHash = (d: string) => 'Qm' + createHash('sha256').update(d + JSON.stringify([...mfs].filter(([p]) => p.startsWith(d + '/')).sort())).digest('hex').slice(0, 44)
  const snapshots = new Map<string, string>() // dir hash -> dir path
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks)
    const args = u.searchParams.getAll('arg')
    const send = (code: number, o: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)) }
    if (u.pathname.startsWith('/ipfs/')) {
      const [, , h, ...rest] = u.pathname.split('/')
      const d = snapshots.get(h)
      const cid = d && mfs.get(`${d}/${decodeURIComponent(rest.join('/'))}`)
      if (!cid) { res.writeHead(404); res.end(); return }
      let b = Buffer.from(blocks.get(cid)!)
      if (opts.corrupt && rest.join('/') === opts.corrupt) b = Buffer.concat([b, Buffer.from('x')])
      res.writeHead(200); res.end(b); return
    }
    const call = u.pathname.replace('/api/v0/', '')
    calls.push(call)
    if (req.method !== 'POST') return send(405, { Message: 'POST only' })
    if (opts.auth && req.headers.authorization !== 'Basic ' + Buffer.from(opts.auth).toString('base64')) return send(401, { Message: 'unauthorized' })
    if (call === 'add') {
      assert.equal(u.searchParams.get('cid-version'), '1')
      assert.equal(u.searchParams.get('raw-leaves'), 'true')
      assert.equal(u.searchParams.get('pin'), 'true')
      const boundary = '--' + /boundary=(.+)$/.exec(req.headers['content-type']!)![1]
      const start = body.indexOf('\r\n\r\n') + 4
      const end = body.lastIndexOf('\r\n' + boundary)
      const bytes = new Uint8Array(body.subarray(start, end))
      const cid = await cidV1Raw(bytes)
      blocks.set(cid, bytes)
      return send(200, { Name: 'f', Hash: cid, Size: String(bytes.length) })
    }
    if (call === 'files/mkdir') return send(403, { Message: 'Request forbidden by administrative rules.' })
    if (call === 'files/rm') { mfs.delete(args[0]); return send(200, {}) }
    if (call === 'files/cp') {
      const cid = args[0].replace('/ipfs/', '')
      if (!blocks.has(cid)) return send(500, { Message: 'block not found' })
      if (mfs.has(args[1])) return send(500, { Message: 'directory already has entry by that name' })
      mfs.set(args[1], cid); return send(200, {})
    }
    if (call === 'files/stat') {
      const p = args[0]
      if (mfs.has(p)) return send(200, { Hash: mfs.get(p) })
      if (!dirs.has(p)) return send(500, { Message: 'file does not exist' })
      const h = dirHash(p); snapshots.set(h, p); return send(200, { Hash: h })
    }
    send(404, { Message: 'unknown call' })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const url = `http://127.0.0.1:${(srv.address() as any).port}`
  return { url, mfs, calls, close: () => new Promise<void>((r) => srv.close(() => r())) }
}

async function chain() {
  const html = enc.encode('<!doctype html><script src="app.abc.bundle.js" integrity="sha384-x"></script>')
  const nodes = enc.encode('{"nodes":[]}\n')
  const files = {
    'manifest.json': enc.encode('{"v":1}\n'),
    'manifest.sig': enc.encode('c2ln\n'),
    'index.html': html,
    'app.abc.bundle.js': new Uint8Array(300_000).fill(7), // more than one block
    'nodes.json': nodes,
  }
  return { files, expect: { 'index.html': await cidV1Raw(html), 'nodes.json': await cidV1Raw(nodes) } }
}

test('the chain lands flat in <dir> as <tag>-<name> with the CIDs the manifest names, a README, and reads back', async () => {
  const k = await fakeKubo({ auth: 'admin:s3cret' })
  try {
    const { files, expect } = await chain()
    const auth = { user: 'admin', pass: 's3cret' }
    const out = await publishRelease({
      rpc: k.url, gateway: k.url, dir: '/onchato_official/', tag: 'v0.8.20', files, expect, auth,
      readme: (entries: any[]) => releaseReadme({ tag: 'v0.8.20', version: '0.8.20', commit: 'abc1234', entries, notes: 'Notes here.' }),
    })
    assert.equal(out.folder, '/onchato_official')
    assert.deepEqual(out.entries.map((e: any) => e.name).sort(), ['v0.8.20-README.md', 'v0.8.20-app.abc.bundle.js', 'v0.8.20-index.html', 'v0.8.20-manifest.json', 'v0.8.20-manifest.sig', 'v0.8.20-nodes.json'])
    assert.equal(k.mfs.get('/onchato_official/v0.8.20-index.html'), expect['index.html'])
    assert.equal(k.mfs.get('/onchato_official/v0.8.20-nodes.json'), expect['nodes.json'])
    assert.ok(out.root.startsWith('Qm'))
    assert.ok(!k.calls.includes('files/mkdir'), 'the node refuses files/mkdir - it must never be asked')
    // Run again: the version's files are replaced, not refused; another version sits beside it.
    await publishRelease({ rpc: k.url, gateway: k.url, dir: '/onchato_official', tag: 'v0.8.20', files, expect, auth })
    await publishRelease({ rpc: k.url, gateway: k.url, dir: '/onchato_official', tag: 'v0.8.21', files, expect, auth })
    assert.equal(k.mfs.get('/onchato_official/v0.8.20-index.html'), expect['index.html'])
    assert.equal(k.mfs.get('/onchato_official/v0.8.21-index.html'), expect['index.html'])
  } finally { await k.close() }
})

test('without the login the management route refuses, and nothing is added', async () => {
  const k = await fakeKubo({ auth: 'admin:s3cret' })
  try {
    const { files, expect } = await chain()
    await assert.rejects(publishRelease({ rpc: k.url, dir: '/onchato_official', tag: 'v0.8.20', files, expect }), /HTTP 401/)
    await assert.rejects(publishRelease({ rpc: k.url, dir: '/onchato_official', tag: 'v0.8.20', files, expect, auth: { user: 'admin', pass: 'wrong' } }), /HTTP 401/)
    assert.ok(!k.calls.includes('add'), 'the folder is checked before anything is added')
  } finally { await k.close() }
})

test('a folder the operator has not made stops it before anything is added', async () => {
  const k = await fakeKubo()
  try {
    const { files, expect } = await chain()
    await assert.rejects(publishRelease({ rpc: k.url, dir: '/nowhere', tag: 'v0.8.20', files, expect }), /\/nowhere is not on the node - create it there first/)
    assert.ok(!k.calls.includes('add'))
  } finally { await k.close() }
})

test('a file that does not get the CID the manifest names stops it before anything lands in MFS', async () => {
  const k = await fakeKubo()
  try {
    const { files, expect } = await chain()
    await assert.rejects(
      publishRelease({ rpc: k.url, dir: '/onchato_official', tag: 'v0.8.20', files, expect: { ...expect, 'nodes.json': 'bafkreiwrong' } }),
      /nodes\.json was added as .* the manifest names bafkreiwrong/)
    assert.equal(k.mfs.size, 0)
    assert.ok(!k.calls.includes('files/cp'))
  } finally { await k.close() }
})

test('a gateway that gives back other bytes fails the publication', async () => {
  const k = await fakeKubo({ corrupt: 'v0.8.20-nodes.json' })
  try {
    const { files, expect } = await chain()
    await assert.rejects(publishRelease({ rpc: k.url, gateway: k.url, dir: '/onchato_official', tag: 'v0.8.20', files, expect }), /gateway does not give back v0\.8\.20-nodes\.json/)
  } finally { await k.close() }
})

test('the folder must be an MFS path and the tag a release tag', async () => {
  await assert.rejects(publishRelease({ rpc: 'http://127.0.0.1:1', dir: 'onchato_official', tag: 'v0.8.20', files: {} }), /MFS path/)
  await assert.rejects(publishRelease({ rpc: 'http://127.0.0.1:1', dir: '/onchato_official', tag: '../x', files: {} }), /not a release tag/)
})

test('the README names every file with its published name and CID, the bundle, and the release notes', async () => {
  const r = releaseReadme({ tag: 'v0.8.20', version: '0.8.20', commit: 'abc1234', network: 'onchato',
    entries: [{ name: 'index.html', cid: 'bafkreia', what: 'the page' }, { name: 'app.f00.bundle.js', cid: 'bafybeib', what: 'the script' }], notes: 'Hello notes' })
  assert.match(r, /\| `v0\.8\.20-index\.html` \| `bafkreia` \| the page \|/)
  assert.match(r, /loads one script, `app\.f00\.bundle\.js` \(here `v0\.8\.20-app\.f00\.bundle\.js`\)/)
  assert.match(r, /save\s+the two in one folder as `manifest\.json` and `manifest\.sig`/)
  assert.match(r, /## Release notes\n\nHello notes/)
  assert.doesNotMatch(releaseReadme({ tag: 'v0.8.20', version: '0.8.20', commit: 'a', entries: [], notes: '' }), /Release notes/)
})

test('a dry run states the CIDs of single-block files only', async () => {
  const { files, expect } = await chain()
  const l = await localCids(files)
  assert.equal(l['index.html'], expect['index.html'])
  assert.equal(l['app.abc.bundle.js'], undefined)
})

test('approve-web publishes after the approval, and --publish-only exists for a retry', () => {
  const src = readFileSync(new URL('../../scripts/approve-web.mjs', import.meta.url), 'utf8')
  const approved = src.indexOf('approved for ${hostName}.')
  const publish = src.indexOf('await publish(live.manifest, liveRaw, liveSig)')
  assert.ok(approved > 0 && publish > approved, 'step 6 must run after the manifest is live')
  assert.match(src, /const PUBLISH_ONLY = has\('--publish-only'\)/)
  assert.match(src, /only the approved tag can be published/)
})
