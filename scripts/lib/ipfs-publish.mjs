/**
 * ipfs-publish.mjs - put a release's verification chain on the operator's IPFS
 * node, one folder per version, under one folder in the node's MFS:
 *
 *   <dir>/<tag>/README.md              what this is and how to check it
 *   <dir>/<tag>/manifest.json, .sig    the release manifest the root key signed
 *   <dir>/<tag>/index.html             CID == manifest web.cid
 *   <dir>/<tag>/app.<hash>.bundle.js   the one script it loads, bound by SRI
 *   <dir>/<tag>/nodes.json             CID == manifest nodes.cid
 *   <dir>/<tag>/reproducible-<tag>.md  CI's report: two builds, one CID
 *
 * Every file is added the way infra/README.md adds the node list (CIDv1, raw
 * leaves) and pinned, so a file of up to one block has exactly the CID the
 * manifest names - and the publication stops if it does not. Then it is copied
 * into MFS (a pin keeps it even if the folder is removed by hand) and read
 * back through the public gateway.
 *
 * Talks to the Kubo RPC with plain fetch (scripts/ has no node_modules). It
 * needs files/* - `rpc.ipfs.encedo.com` refuses those by design (add and cat
 * only), so `rpc` is the management route, `webui.ipfs.encedo.com`: a
 * narrower IP list plus HTTP basic auth, `auth` = { user, pass }, never stored.
 * Re-running replaces the version's files.
 *
 * Code is ASCII (the repo's rule).
 */
import { createHash } from 'node:crypto'
import { cidV1Raw } from '../../impl/lib/cid.ts'

const enc = new TextEncoder()

/** One Kubo RPC call; throws with the node's own message. */
async function rpcCall(rpc, path, params = [], body, fetchImpl = fetch, headers = {}) {
  const q = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  const url = `${rpc.replace(/\/+$/, '')}/api/v0/${path}${q ? '?' + q : ''}`
  const r = await fetchImpl(url, { method: 'POST', body, headers })
  const text = await r.text()
  if (!r.ok) {
    let msg = text
    try { msg = JSON.parse(text).Message ?? text } catch {}
    throw new Error(`${path}: HTTP ${r.status} ${String(msg).trim().slice(0, 200)}`)
  }
  return text
}

async function add(call, name, bytes) {
  const form = new FormData()
  form.append('file', new Blob([bytes]), name)
  const text = await call('add', [['cid-version', '1'], ['raw-leaves', 'true'], ['pin', 'true'], ['quieter', 'true']], form)
  // One JSON object per line; the last names the file.
  const last = text.trim().split('\n').pop()
  const hash = JSON.parse(last).Hash
  if (!hash) throw new Error(`add ${name}: no CID in the answer`)
  return hash
}

const sha384 = (b) => 'sha384-' + createHash('sha384').update(b).digest('base64')

/**
 * The README of a version folder. `notes` is the GitHub release's text, when
 * it could be read; the file list is always there.
 */
export function releaseReadme({ tag, version, commit, network, entries, notes, made = new Date() }) {
  const rows = entries.map((e) => `| \`${e.name}\` | \`${e.cid}\` | ${e.what} |`).join('\n')
  return `# onchato ${tag}

Version ${version}, commit \`${commit}\`, published ${made.toISOString().slice(0, 10)}${network ? ` for ${network}` : ''}.

This folder is the verification chain of the web release: the manifest the
operator signed with the root key (\`infra/root.pub\` in the repository, the
same key every client carries), and the files it names.

| file | CID | what |
|---|---|---|
${rows}

## Checking it

1. \`manifest.sig\` is an Ed25519 signature over the exact bytes of
   \`manifest.json\` by the root key; \`node scripts/release-manifest.mjs --verify <dir>\`
   in the repository checks it.
2. \`manifest.json\` names \`web.cid\` - the CID of \`index.html\` above - and
   \`nodes.cid\`, the CID of \`nodes.json\`. Each is a CIDv1 of the raw bytes:
   \`ipfs add --cid-version=1 --raw-leaves --only-hash -q <file>\` recomputes it.
3. \`index.html\` loads one script, \`${entries.find((e) => e.name.startsWith('app.'))?.name ?? 'app.<hash>.bundle.js'}\`, with an SRI
   hash; the script carries the encryption module inside it, so the CID of
   \`index.html\` covers everything a browser executes on the app's origin.
4. The build is reproducible (docs/REPRODUCIBLE.md): the tag built anywhere
   gives the same \`index.html\`. \`reproducible-${tag}.md\` is CI's record of two
   builds agreeing.
${notes ? `\n## Release notes\n\n${notes.trim()}\n` : ''}`
}

/**
 * Publish. `files` maps a name to its bytes; `expect` maps a name to the CID
 * it must get (index.html, nodes.json). Returns { folder, root, entries }.
 */
export async function publishRelease({ rpc, gateway, dir, tag, files, expect = {}, describe = {}, readme, auth, fetchImpl = fetch, log = () => {} }) {
  if (!/^\/[^/]/.test(dir)) throw new Error(`the folder must be an MFS path, like /onchato_official (got "${dir}")`)
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`not a release tag: ${tag}`)
  const folder = `${dir.replace(/\/+$/, '')}/${tag}`
  const headers = auth ? { authorization: 'Basic ' + Buffer.from(`${auth.user}:${auth.pass}`).toString('base64') } : {}
  const call = (path, params, body) => rpcCall(rpc, path, params, body, fetchImpl, headers)
  const stat = async (p) => JSON.parse(await call('files/stat', [['arg', p]])).Hash
  // The route and the login, proven before anything is added: files/* is what
  // the public RPC route refuses, and what a wrong password is refused first.
  await stat('/')
  const entries = []
  for (const [name, bytes] of Object.entries(files)) {
    const cid = await add(call, name, bytes)
    if (expect[name] && expect[name] !== cid) throw new Error(`${name} was added as ${cid}, the manifest names ${expect[name]} - nothing was put in ${folder}`)
    entries.push({ name, cid, bytes, what: describe[name] ?? '' })
    log(`added ${name} ${cid}`)
  }
  if (readme) {
    const bytes = enc.encode(readme(entries))
    entries.unshift({ name: 'README.md', cid: await add(call, 'README.md', bytes), bytes, what: 'this file' })
  }
  await call('files/mkdir', [['arg', folder], ['parents', 'true']])
  for (const e of entries) {
    const path = `${folder}/${e.name}`
    try { await call('files/rm', [['arg', path], ['force', 'true']]) } catch {}
    await call('files/cp', [['arg', `/ipfs/${e.cid}`], ['arg', path]])
  }
  const out = { folder, version: await stat(folder), root: await stat(dir), entries: entries.map(({ name, cid }) => ({ name, cid })) }
  if (gateway) {
    for (const e of entries) {
      const r = await fetchImpl(`${gateway.replace(/\/+$/, '')}/ipfs/${out.version}/${encodeURIComponent(e.name)}`, { cache: 'no-store' })
      const got = r.ok ? new Uint8Array(await r.arrayBuffer()) : null
      if (!got || sha384(got) !== sha384(e.bytes)) throw new Error(`the gateway does not give back ${e.name} as published (HTTP ${r.status})`)
    }
    log(`read back through ${gateway}`)
  }
  return out
}

/** The CIDs a dry run can state without the node: raw files of one block. */
export async function localCids(files) {
  const out = {}
  for (const [name, bytes] of Object.entries(files)) if (bytes.length <= 262144) out[name] = await cidV1Raw(bytes)
  return out
}

export { sha384 }
