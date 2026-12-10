/**
 * ipfs-publish.mjs - put a release's verification chain on the operator's IPFS
 * node, flat in one folder of the node's MFS, every name prefixed with the tag:
 *
 *   <dir>/<tag>-README.md              what this is and how to check it
 *   <dir>/<tag>-manifest.json, .sig    the release manifest the root key signed
 *   <dir>/<tag>-index.html             CID == manifest web.cid
 *   <dir>/<tag>-app.<hash>.bundle.js   the one script it loads, bound by SRI
 *   <dir>/<tag>-nodes.json             CID == manifest nodes.cid
 *   <dir>/<tag>-reproducible.md        CI's report: two builds, one CID
 *
 * Flat, not a folder per version: the node's RPC does not let us make folders
 * (the operator's call, 2026-12-10), so nothing here calls files/mkdir and
 * <dir> must exist already.
 *
 * Every file is added the way infra/README.md adds the node list (CIDv1, raw
 * leaves) and pinned, so a file of up to one block has exactly the CID the
 * manifest names - and the publication stops if it does not. Then it is copied
 * into MFS (a pin keeps it even if the folder is removed by hand) and read
 * back through the public gateway, by the folder's new CID.
 *
 * Talks to the Kubo RPC with plain fetch (scripts/ has no node_modules). It
 * needs files/* - `rpc.ipfs.encedo.com` refuses those by design (add and cat
 * only), so `rpc` is the management route, `webui.ipfs.encedo.com`: a
 * narrower IP list plus HTTP basic auth, `auth` = { user, pass }, never stored. Re-running replaces that version's files and
 * leaves every other version's alone.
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

/** The name a file of `tag` is published under: flat, prefixed with the tag. */
export const publishedName = (tag, name) => `${tag}-${name}`

/**
 * The README of a version. `entries` carry the chain's own names (index.html,
 * not v0.8.20-index.html); the text shows the published ones. `notes` is the
 * GitHub release's text, when it could be read; the file list is always there.
 */
export function releaseReadme({ tag, version, commit, network, entries, notes, made = new Date() }) {
  const p = (n) => publishedName(tag, n)
  const rows = entries.map((e) => `| \`${p(e.name)}\` | \`${e.cid}\` | ${e.what} |`).join('\n')
  const bundle = entries.find((e) => e.name.startsWith('app.'))?.name ?? 'app.<hash>.bundle.js'
  return `# onchato ${tag}

Version ${version}, commit \`${commit}\`, published ${made.toISOString().slice(0, 10)}${network ? ` for ${network}` : ''}.

The files named \`${tag}-...\` in this folder are the verification chain of the
web release: the manifest the operator signed with the root key
(\`infra/root.pub\` in the repository, the same key every client carries), and
the files it names. Every version sits beside the others, prefixed with its tag.

| file | CID | what |
|---|---|---|
${rows}

## Checking it

1. \`${p('manifest.sig')}\` is an Ed25519 signature over the exact bytes of
   \`${p('manifest.json')}\` by the root key. To check it with
   \`node scripts/release-manifest.mjs --verify <dir>\` from the repository, save
   the two in one folder as \`manifest.json\` and \`manifest.sig\`.
2. The manifest names \`web.cid\` - the CID of \`${p('index.html')}\` above - and
   \`nodes.cid\`, the CID of \`${p('nodes.json')}\`. Each is a CIDv1 of the raw
   bytes: \`ipfs add --cid-version=1 --raw-leaves --only-hash -q <file>\`
   recomputes it; the name does not enter the CID.
3. \`index.html\` loads one script, \`${bundle}\` (here \`${p(bundle)}\`), with an
   SRI hash; the script carries the encryption module inside it, so the CID of
   \`index.html\` covers everything a browser executes on the app's origin.
4. The build is reproducible (docs/REPRODUCIBLE.md): the tag built anywhere
   gives the same \`index.html\`. \`${p('reproducible.md')}\` is CI's record of
   two builds agreeing.
${notes ? `\n## Release notes\n\n${notes.trim()}\n` : ''}`
}

/**
 * Publish. `files` maps a name to its bytes; `expect` maps a name to the CID
 * it must get (index.html, nodes.json). Returns { folder, root, entries }, the
 * entries under their published names.
 */
export async function publishRelease({ rpc, gateway, dir, tag, files, expect = {}, describe = {}, readme, auth, fetchImpl = fetch, log = () => {} }) {
  const headers = auth ? { authorization: 'Basic ' + Buffer.from(`${auth.user}:${auth.pass}`).toString('base64') } : {}
  const call = (path, params, body) => rpcCall(rpc, path, params, body, fetchImpl, headers)
  if (!/^\/[^/]/.test(dir)) throw new Error(`the folder must be an MFS path, like /onchato_official (got "${dir}")`)
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`not a release tag: ${tag}`)
  const folder = dir.replace(/\/+$/, '')
  const stat = async (p) => JSON.parse(await call('files/stat', [['arg', p]])).Hash
  // The folder is the operator's to make; we cannot (no files/mkdir). Ask before adding anything.
  try { await stat(folder) } catch (e) { throw new Error(`${folder} is not on the node - create it there first (${e.message})`) }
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
  for (const e of entries) {
    const path = `${folder}/${publishedName(tag, e.name)}`
    try { await call('files/rm', [['arg', path], ['force', 'true']]) } catch {}
    await call('files/cp', [['arg', `/ipfs/${e.cid}`], ['arg', path]])
  }
  const out = { folder, root: await stat(folder), entries: entries.map(({ name, cid }) => ({ name: publishedName(tag, name), cid })) }
  if (gateway) {
    for (const e of entries) {
      const r = await fetchImpl(`${gateway.replace(/\/+$/, '')}/ipfs/${out.root}/${encodeURIComponent(publishedName(tag, e.name))}`, { cache: 'no-store' })
      const got = r.ok ? new Uint8Array(await r.arrayBuffer()) : null
      if (!got || sha384(got) !== sha384(e.bytes)) throw new Error(`the gateway does not give back ${publishedName(tag, e.name)} as published (HTTP ${r.status})`)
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
