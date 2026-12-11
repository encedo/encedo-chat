#!/usr/bin/env node
/**
 * approve-web.mjs - the final approval of a web release: build the tag here,
 * check that three CIDs agree, sign the manifest that names it with the root
 * key in the YubiKey, put it on the host, and check what the host now serves.
 *
 *   node scripts/approve-web.mjs --host <name> <tag>     PIN + touch, the rest is automatic
 *   node scripts/approve-web.mjs <tag>                   lists the hosts and asks
 *   ... --dry-run                                        every check, no signature, no upload
 *   ... --publish-only                                   step 6 alone, for a tag already approved
 *
 * A tag publishes a web build that works and is not yet verifiable; this makes
 * it verifiable (docs/REPRODUCIBLE.md, ARCHITECTURE.md Distribution). Nothing
 * is signed unless all of these hold:
 *   1. a clean build of the tag HERE gives a CID;
 *   2. CI's build of the same tag gave the same CID (reproducible-<tag>.md on
 *      the GitHub release - two builds CI already compared);
 *   3. the host serves that CID (waits up to --wait minutes for the deploy);
 *   4. the host's current manifest verifies under the host's root key, and the
 *      new one changes nothing but the web entry, version, commit and dates -
 *      a node list or an updater key is never changed from here
 *      (release-manifest.mjs is for that);
 *   5. the key in the token is the host's root key (the fresh signature is
 *      verified against it before anything is uploaded).
 * Then, 6, the verification chain goes to the operator's IPFS node, one folder
 * per version (scripts/lib/ipfs-publish.mjs: README, manifest + signature,
 * index.html, its bundle, nodes.json, CI's reproducibility report). The
 * approval stands if this step fails; `--publish-only <tag>` repeats it
 * without a signature, for the tag the live manifest names.
 *
 * Which host means which manifest, key and upload path is the operator's, not
 * the repository's: ~/.config/onchato-ops/hosts/<name>.json
 *   {
 *     "web":      "https://app.onchato.com/",
 *     "manifest": "https://onchato.com/release/manifest.json",
 *     "upload":   "bs1.onchato.com:/var/lib/onchato/release/",
 *     "root_pub": "<base64 Ed25519 public key>",
 *     "slot":     "9c",
 *     "ipfs":     { "rpc": "https://webui.ipfs.encedo.com", "dir": "/onchato_official",
 *                   "gateway": "https://ipfs.encedo.com" }
 *   }
 * Without "ipfs" step 6 is skipped and says so. Step 6 needs the node's files/*
 * calls, which `rpc.ipfs.encedo.com` refuses by design (add and cat only), so
 * "rpc" is the management route: its IP list (run this from one of those
 * addresses) and HTTP basic auth. The login and password are never stored:
 * IPFS_RPC_USER / IPFS_RPC_PASS from the environment, otherwise asked for here
 * (the password is not echoed).
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { cidV1Raw } from '../impl/lib/cid.ts'
import { verifyManifest } from '../impl/lib/manifest.ts'
import { signFileYubikey, yubikeyPreflight } from './yubikey-sign.mjs'
import { readSecret } from './lib/signer.mjs'
import { publishRelease, releaseReadme, localCids, sha384 } from './lib/ipfs-publish.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOSTS = join(homedir(), '.config', 'onchato-ops', 'hosts')
const args = process.argv.slice(2)
const has = (n) => args.includes(n)
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d }
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--host', '--wait', '--days', '--module', '--ci-cid'].includes(args[i - 1])))
const DRY = has('--dry-run')
const PUBLISH_ONLY = has('--publish-only')

const step = (m) => console.log(`\n== ${m}`)
const ok = (m) => console.log(`[ok]   ${m}`)
const fail = (m) => { console.error(`[fail] ${m}`); cleanup(); process.exit(1) }
const run = (cmd, argv, o = {}) => execFileSync(cmd, argv, { encoding: 'utf8', ...o }).trim()

let worktree = null
function cleanup() {
  if (!worktree) return
  try { run('git', ['worktree', 'remove', '--force', worktree], { cwd: ROOT, stdio: 'ignore' }) } catch {}
  try { rmSync(worktree, { recursive: true, force: true }) } catch {}
  worktree = null
}
process.on('SIGINT', () => { cleanup(); process.exit(130) })

const htmlChain = async (bytes) => {
  const m = new TextDecoder().decode(bytes).match(/src="(app\.[a-f0-9]+\.bundle\.js)"[^>]*integrity="(sha384-[^"]+)"/)
  if (!m) fail('index.html carries no SRI on its bundle - the chain is incomplete')
  return { cid: await cidV1Raw(bytes), bundle: m[1], sri: m[2] }
}

// ---- the host -----------------------------------------------------------------
let hostName = opt('--host')
const hostsKnown = existsSync(HOSTS) ? readdirSync(HOSTS).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : []
if (!hostName) {
  if (!hostsKnown.length) fail(`no host configured - create ${HOSTS}/<name>.json (see the header of this script)`)
  console.log('hosts:'); hostsKnown.forEach((h, i) => console.log(`  ${i + 1}) ${h}`))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const a = (await rl.question('which host? ')).trim(); rl.close()
  hostName = hostsKnown[Number(a) - 1] ?? a
}
const hostFile = join(HOSTS, `${hostName}.json`)
if (!existsSync(hostFile)) fail(`unknown host "${hostName}" - no ${hostFile}`)
const host = JSON.parse(readFileSync(hostFile, 'utf8'))
for (const k of ['web', 'manifest', 'upload', 'root_pub']) if (!host[k]) fail(`${hostFile} has no "${k}"`)
const tag = positional[0]
if (!tag) fail('usage: approve-web.mjs [--host <name>] <tag> [--dry-run] [--wait <min>] [--days <n>]')
console.log(PUBLISH_ONLY
  ? `publishing ${tag} of ${hostName} to IPFS (no signature)${DRY ? ' - DRY RUN, nothing is published' : ''}`
  : `approving ${tag} for ${hostName} (${host.web})${DRY ? ' - DRY RUN, nothing is signed or uploaded' : ''}`)

if (!DRY && !PUBLISH_ONLY) {
  const missing = yubikeyPreflight(opt('--module'))
  if (missing.length) fail(`cannot sign on this machine, missing: ${missing.join(', ')}`)
}

// ---- 1. a clean build of the tag here -----------------------------------------
step('1/6 build the tag here, in a worktree of its own')
run('git', ['fetch', '--quiet', '--tags', 'origin'], { cwd: ROOT })
let commit
try { commit = run('git', ['rev-list', '-n', '1', tag], { cwd: ROOT }) } catch { fail(`no tag ${tag}`) }
worktree = mkdtempSync(join(tmpdir(), `approve-${tag}-`))
rmSync(worktree, { recursive: true, force: true })
run('git', ['worktree', 'add', '--detach', '--quiet', worktree, commit], { cwd: ROOT })
run('git', ['submodule', 'update', '--init', '--recursive', '--quiet'], { cwd: worktree })
for (const [cmd, argv] of [['npm', ['ci', '--no-audit', '--no-fund']], ['npm', ['run', 'web:build']]]) {
  // A clean environment for the build: EC_ALLOW_KEYS must be what the deploy
  // and CI use (unset), or the CID differs and step 2 fails for a wrong reason.
  const env = { ...process.env }; delete env.EC_ALLOW_KEYS
  const r = spawnSync(cmd, argv, { cwd: join(worktree, 'impl'), env, stdio: ['ignore', 'ignore', 'inherit'] })
  if (r.status !== 0) fail(`${cmd} ${argv.join(' ')} failed in the worktree`)
}
const builtHtml = new Uint8Array(readFileSync(join(worktree, 'impl', 'web', 'dist', 'index.html')))
const built = await htmlChain(builtHtml)
const version = JSON.parse(readFileSync(join(worktree, 'impl', 'package.json'), 'utf8')).version
ok(`${tag} (${commit.slice(0, 8)}, v${version}) builds to ${built.cid}`)

// ---- 2. CI built the same -----------------------------------------------------
step('2/6 CI built the same')
let ciCid = opt('--ci-cid')
let ciReport = null
if (!ciCid) {
  let md = null
  try { md = run('gh', ['release', 'download', tag, '--repo', 'encedo/encedo-chat', '--pattern', `reproducible-${tag}.md`, '--output', '-'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }) } catch {}
  if (!md) {
    try { const r = await fetch(`https://github.com/encedo/encedo-chat/releases/download/${tag}/reproducible-${tag}.md`); if (r.ok) md = await r.text() } catch {}
  }
  if (!md) fail(`no reproducible-${tag}.md on the release (gh not signed in and the release not public?) - pass --ci-cid <cid> after reading it by hand`)
  ciReport = md
  ciCid = md.match(/GitHub runner[^|]*\|\s*`([a-z0-9]+)`/)?.[1]
  if (!ciCid) fail(`reproducible-${tag}.md names no runner CID`)
}
if (ciCid !== built.cid) fail(`CI built ${ciCid}, this machine built ${built.cid} - the builds differ; nothing is signed`)
ok(`CI built ${ciCid} too`)

// ---- 6. the verification chain on IPFS ----------------------------------------
/** The files of the chain, read from the worktree; the manifest pair is passed in. */
function chainFiles(manifestRaw, manifestSig) {
  const dist = join(worktree, 'impl', 'web', 'dist')
  const bundle = new Uint8Array(readFileSync(join(dist, built.bundle)))
  if (sha384(bundle) !== built.sri) fail(`${built.bundle} does not match the SRI hash index.html carries`)
  const files = {
    'manifest.json': manifestRaw,
    'manifest.sig': new TextEncoder().encode(manifestSig.trim() + '\n'),
    'index.html': builtHtml,
    [built.bundle]: bundle,
    'nodes.json': new Uint8Array(readFileSync(join(worktree, 'infra', 'nodes.json'))),
  }
  if (ciReport) files[`reproducible-${tag}.md`] = new TextEncoder().encode(ciReport)
  return files
}
const DESCRIBE = {
  'manifest.json': 'the release manifest',
  'manifest.sig': 'its Ed25519 signature by the root key',
  'index.html': 'the page; its CID is the manifest\'s web.cid',
  'nodes.json': 'the node list; its CID is the manifest\'s nodes.cid',
  [`reproducible-${tag}.md`]: 'CI\'s report: two builds of the tag, one CID',
}
async function releaseNotes() {
  try { return run('gh', ['release', 'view', tag, '--repo', 'encedo/encedo-chat', '--json', 'body', '--jq', '.body'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }) } catch {}
  try { const r = await fetch(`https://api.github.com/repos/encedo/encedo-chat/releases/tags/${tag}`); if (r.ok) return (await r.json()).body ?? '' } catch {}
  return ''
}
/**
 * The management route's login: the environment, else the terminal. Never stored.
 *
 * The password goes through `readSecret` (raw mode, nothing echoed, its prompt
 * visible). It used to be a second readline question with `_writeToOutput`
 * stubbed out, which Node 24 no longer calls: readline cleared the line it
 * printed "IPFS password:" on, so the run looked hung after the login - and
 * whatever was typed WAS echoed (2026-12-11, v0.8.23's approval).
 */
async function ipfsAuth() {
  const user = process.env.IPFS_RPC_USER, pass = process.env.IPFS_RPC_PASS
  if (user && pass) return { user, pass }
  if (!process.stdin.isTTY) return null
  let u = user
  if (!u) {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try { u = (await rl.question('  IPFS login: ')).trim() } finally { rl.close() }
  }
  const p = pass || await readSecret('  IPFS password: ')
  return u && p ? { user: u, pass: p } : null
}

/** Step 6; returns false when it could not be done (the caller decides what that means). */
async function publish(manifest, manifestRaw, manifestSig) {
  step('6/6 the verification chain on IPFS')
  const cfg = host.ipfs
  if (!cfg?.rpc || !cfg?.dir) { console.log(`  skipped: ${hostFile} has no "ipfs" { rpc, dir }`); return true }
  const files = chainFiles(manifestRaw, manifestSig)
  const expect = { 'index.html': manifest.web.cid, 'nodes.json': manifest.nodes.cid }
  if (DRY) {
    const local = await localCids(files)
    for (const [n, c] of Object.entries(expect)) if (local[n] !== c) fail(`${n} is ${local[n]} here, the manifest names ${c}`)
    for (const n of Object.keys(files)) console.log(`  would add ${n}${local[n] ? ' ' + local[n] : ''}`)
    console.log(`  to ${cfg.rpc}, into ${cfg.dir}/${tag}/ with a README.md`)
    return true
  }
  const notes = await releaseNotes()
  const auth = await ipfsAuth()
  if (!auth) console.log('  no IPFS login (IPFS_RPC_USER / IPFS_RPC_PASS, or a terminal to ask in) - trying without')
  try {
    const out = await publishRelease({
      rpc: cfg.rpc, gateway: cfg.gateway, dir: cfg.dir, tag, files, expect, auth,
      describe: { ...DESCRIBE, [built.bundle]: 'the one script index.html loads, bound by its SRI hash' },
      readme: (entries) => releaseReadme({ tag, version, commit, network: hostName, entries, notes }),
      log: (m) => console.log(`  ${m}`),
    })
    ok(`${out.folder} = ${out.version}`)
    ok(`${cfg.dir} is now ${out.root}`)
    return true
  } catch (e) {
    console.error(`[fail] IPFS: ${e.message}`)
    return false
  }
}

if (PUBLISH_ONLY) {
  const getRaw = async (u) => { const r = await fetch(u, { cache: 'no-store' }); if (!r.ok) fail(`${u} -> HTTP ${r.status}`); return new Uint8Array(await r.arrayBuffer()) }
  const raw = await getRaw(host.manifest)
  const sig = new TextDecoder().decode(await getRaw(host.manifest.replace(/\.json$/, '.sig'))).trim()
  const live = verifyManifest(raw, sig, host.root_pub, Date.now())
  if (!live.ok) fail(`the live manifest does not verify under ${hostName}'s root key (${live.why})`)
  if (live.manifest.web?.cid !== built.cid) fail(`the live manifest names ${live.manifest.web?.cid}, ${tag} builds to ${built.cid} - only the approved tag can be published; approve it first`)
  ok(`the live manifest is ${tag}'s, signed by the root key`)
  const done = await publish(live.manifest, raw, sig)
  cleanup()
  if (!done) process.exit(1)
  console.log(DRY ? `\nDRY RUN: nothing published.` : `\n${tag} published.`)
  process.exit(0)
}

// ---- 3. the host serves it ----------------------------------------------------
step('3/6 the host serves it')
const waitMs = Number(opt('--wait', '20')) * 60_000
const t0 = Date.now()
let served = null
for (;;) {
  try { const r = await fetch(host.web, { cache: 'no-store' }); if (r.ok) served = await cidV1Raw(new Uint8Array(await r.arrayBuffer())) } catch {}
  if (served === built.cid) break
  if (Date.now() - t0 > waitMs) fail(`after ${Math.round((Date.now() - t0) / 60_000)} min ${host.web} serves ${served ?? 'nothing'}, not ${built.cid}`)
  console.log(`  serves ${served ?? 'nothing'} - waiting for the deploy...`)
  await new Promise((r) => setTimeout(r, 30_000))
}
ok(`${host.web} serves ${served}`)

// ---- 4. the new manifest ------------------------------------------------------
step('4/6 the manifest')
const getBytes = async (u) => { const r = await fetch(u, { cache: 'no-store' }); if (!r.ok) fail(`${u} -> HTTP ${r.status}`); return new Uint8Array(await r.arrayBuffer()) }
const curRaw = await getBytes(host.manifest)
const curSig = new TextDecoder().decode(await getBytes(host.manifest.replace(/\.json$/, '.sig'))).trim()
const cur = verifyManifest(curRaw, curSig, host.root_pub, Date.now())
let current
if (cur.ok) current = cur.manifest
else if (cur.why === 'expired') { current = JSON.parse(new TextDecoder().decode(curRaw)); console.log('  the current manifest has expired - renewing it here') }
else fail(`the host's current manifest does not verify under its root key (${cur.why})`)
// Nothing but the web entry moves from here: the node list and the updater key
// at the tag must be what the host already signs.
const tagNodes = await cidV1Raw(new Uint8Array(readFileSync(join(worktree, 'infra', 'nodes.json'))))
const tagUpdater = JSON.parse(readFileSync(join(worktree, 'impl', 'src-tauri', 'tauri.conf.json'), 'utf8')).plugins?.updater?.pubkey ?? ''
if (tagNodes !== current.nodes.cid) fail(`the tag's node list (${tagNodes}) is not the signed one (${current.nodes.cid}) - change it with release-manifest.mjs, not here`)
if (tagUpdater !== current.ci.updater_pubkey) fail('the tag trusts another updater key than the signed manifest names - change it with release-manifest.mjs, not here')
const repoRoot = readFileSync(join(worktree, 'infra', 'root.pub'), 'utf8').trim()
if (repoRoot !== host.root_pub.trim()) console.log(`  WARNING: ${hostName}'s root_pub is not the infra/root.pub this tag's clients carry`)
const days = Number(opt('--days', '120'))
const made = Date.now()
const next = { ...current, version, commit: commit.slice(0, 7), made, expires: made + days * 86_400_000, web: built }
const out = mkdtempSync(join(tmpdir(), `approve-out-${tag}-`))
const raw = new TextEncoder().encode(JSON.stringify(next, null, 2) + '\n')
writeFileSync(join(out, 'manifest.json'), raw)
ok(`manifest v${version} (${next.commit}): web ${built.cid}, nodes ${next.nodes.cid} unchanged, valid ${days} days`)

if (DRY) {
  await publish(next, raw, '(not signed in a dry run)')
  console.log(`\nDRY RUN: manifest written to ${out}/manifest.json, not signed, not uploaded.`); cleanup(); process.exit(0)
}

// ---- 5. sign, check, upload, check again --------------------------------------
step('5/6 sign (PIN, then touch the key), upload, check')
let sig
try { sig = signFileYubikey(join(out, 'manifest.json'), { slot: host.slot ?? '9c', module: opt('--module') }) }
catch (e) { fail(`${e.message}\n       The build is done and the manifest is ready; run this again with the key in to sign - nothing was uploaded.`) }
const mine = verifyManifest(raw, sig, host.root_pub, Date.now())
if (!mine.ok) fail(`the fresh signature does not verify under ${hostName}'s root key (${mine.why}) - wrong token or wrong slot; nothing was uploaded`)
writeFileSync(join(out, 'manifest.sig'), sig + '\n')
ok('signed, and the signature verifies under the host root key')

const [sshHost, dir] = host.upload.split(':')
// Upload beside the live files, then rename: no reader ever gets half a file.
run('scp', ['-q', join(out, 'manifest.json'), `${sshHost}:${dir}/manifest.json.new`])
run('scp', ['-q', join(out, 'manifest.sig'), `${sshHost}:${dir}/manifest.sig.new`])
run('ssh', [sshHost, `mv ${dir}/manifest.json.new ${dir}/manifest.json && mv ${dir}/manifest.sig.new ${dir}/manifest.sig`])
ok(`uploaded to ${host.upload}`)

const liveRaw = await getBytes(host.manifest)
const liveSig = new TextDecoder().decode(await getBytes(host.manifest.replace(/\.json$/, '.sig'))).trim()
const live = verifyManifest(liveRaw, liveSig, host.root_pub, Date.now())
if (!live.ok) fail(`the manifest the host now serves does not verify (${live.why})`)
if (live.manifest.web?.cid !== served) fail(`the live manifest names ${live.manifest.web?.cid}, the host serves ${served}`)
ok(`${host.manifest} verifies and names ${served}, which ${host.web} serves`)
console.log(`\n${tag} approved for ${hostName}.`)
const published = await publish(live.manifest, liveRaw, liveSig)
cleanup()
if (!published) {
  console.error(`\n${tag} IS approved; only the IPFS copy failed. Repeat it with:\n  node scripts/approve-web.mjs --host ${hostName} --publish-only ${tag}`)
  process.exit(1)
}
