/**
 * peerid-rotation-test.ts - a node changes its PeerId under clients that know both.
 *
 *   node net/peerid-rotation-test.ts            (VERBOSE=1 prints the sessions' own log)
 *
 * bs1-bs3 derive their key from the host name (relay/nodekey.mjs says why that
 * has to end), and a node's PeerId is part of every address a client dials. The
 * plan for moving them to random keys never cuts anybody off: first ship a node
 * list carrying, for every host, the OLD address and the NEW one beside it
 * (failover only), then switch the nodes. This harness proves the three things
 * that plan stands on, against one local relay on one port:
 *
 *   1. before the switch: a list [old, new] connects through the old address;
 *   2. the switch: the relay restarts on its new key, and the SAME running
 *      sessions find it again through the new address and carry messages;
 *   3. a fresh client with the list [old, new] starts on the new address, and
 *      one with [old] alone does NOT connect - libp2p checks the PeerId in the
 *      address, which is the whole reason the new entry has to ship first.
 *
 * Case 3's refusal is the proof that this harness can fail: were the PeerId in
 * the address not checked, [old] alone would connect and the run says FAIL.
 * Both transports run (light and GossipSub), because the app uses both.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { startSession, type Identity } from '../lib/core.ts'
import { generateX25519 } from '../lib/x25519.ts'
import { b64 } from '../lib/wc.ts'

const RELAY_DIR = resolve(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'relay'))
const PORT = 9993
const V = !!process.env.VERBOSE
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const dir = mkdtempSync(join(tmpdir(), 'ec-rot-'))
const KEY = join(dir, 'node.key')
let relay: ChildProcess | null = null

function startRelay(keyArgs: string[]): Promise<string> {
  return new Promise((ok, fail) => {
    const p = spawn('node', ['relay.mjs', ...keyArgs, '--port', String(PORT), '--pick', '--quiet-msgs'], { cwd: RELAY_DIR })
    relay = p
    let out = ''
    const t = setTimeout(() => fail(new Error(`the relay did not start:\n${out.slice(-800)}`)), 20_000)
    const read = (d: Buffer) => {
      out += d
      const m = out.match(/PeerId: (12D3\w+)/)
      if (m && out.includes('Relay uruchomiony')) { clearTimeout(t); ok(m[1]) }
    }
    p.stdout!.on('data', read); p.stderr!.on('data', read)
  })
}
async function stopRelay() {
  const p = relay; relay = null
  if (!p || p.exitCode !== null) return
  await new Promise<void>((r) => { p.once('exit', () => r()); p.kill() })
}
const addr = (id: string) => `/ip4/127.0.0.1/tcp/${PORT}/ws/p2p/${id}`
async function softId(handle: string) {
  const k = await generateX25519()
  return { id: { handle, pub: b64(k.pub), ecdh: async (peer: string) => k.dh(Uint8Array.from(atob(peer), (c) => c.charCodeAt(0))) } as any as Identity, pub: b64(k.pub) }
}
const until = async (cond: () => boolean, ms: number) => {
  const t0 = Date.now()
  while (!cond()) { if (Date.now() - t0 > ms) return false; await sleep(100) }
  return true
}

/** Two sessions (light + GossipSub) on `relays`, seeing each other, one message each way. */
async function pair(tag: string, relays: string[], params: any) {
  const a = await softId(`a-${tag}`), b = await softId(`b-${tag}`)
  const via: Record<string, string> = {}
  const A = await startSession(a.id, { relays, transport: 'light', params, onLog: (s: string) => V && console.log(`   [A ${tag}] ${s}`), onRelay: (r: string) => { via.A = r } } as any)
  const B = await startSession(b.id, { relays, transport: 'libp2p', params, onLog: (s: string) => V && console.log(`   [B ${tag}] ${s}`), onRelay: (r: string) => { via.B = r } } as any)
  let seenA = false, seenB = false
  const gotA: string[] = [], gotB: string[] = []
  let convB: any = null
  await A.watchContacts([{ pub: b.pub, name: 'b' } as any], { onOnline: () => { seenA = true }, onOffline: () => {} })
  await B.watchContacts([{ pub: a.pub, name: 'a' } as any], {
    onOnline: () => { seenB = true }, onOffline: () => {},
    onWantsConversation: async (p: any) => { if (!convB) convB = await B.open(p, { params, onMessage: (_f: string, m: any) => gotB.push(m.body) } as any) },
  })
  if (!await until(() => seenA && seenB, 45_000)) throw new Error(`${tag}: presence did not cross (light: ${seenA}, gossip: ${seenB})`)
  const convA = await A.open({ pub: b.pub, name: 'b' } as any, { params, onMessage: (_f: string, m: any) => gotA.push(m.body) } as any)
  const exchange = async (label: string) => {
    convA.sendText(`${label}-light`)
    if (!await until(() => gotB.includes(`${label}-light`), 60_000)) throw new Error(`${tag}/${label}: light -> GossipSub not delivered`)
    convB.sendText(`${label}-gossip`)
    if (!await until(() => gotA.includes(`${label}-gossip`), 60_000)) throw new Error(`${tag}/${label}: GossipSub -> light not delivered`)
  }
  await exchange('m1')
  return { A, B, via, exchange, close: async () => { await convA.leave(); await convB?.leave(); await A.close?.(); await B.close?.() } }
}

let ok = false
try {
  // The new key first, only to learn its PeerId: it is what ships in the list
  // before the node ever runs on it.
  const NEW = await startRelay(['--key-file', KEY]); await stopRelay()
  const OLD = await startRelay(['--pass', 'bs-rotation-test.onchato.com'])
  if (OLD === NEW) throw new Error('old and new PeerId are the same')
  console.log(`old ${OLD.slice(0, 16)}...  new ${NEW.slice(0, 16)}...`)
  const params = { networkId: 'rotation-test', dateUTC: new Date().toISOString().slice(0, 10) }
  const LIST = [addr(OLD), addr(NEW)]

  // 1. before the switch
  const P = await pair('before', LIST, params)
  console.log('  [ok] 1. before the switch: [old, new] talks through the old address')

  // 2. the switch, under the running sessions
  await stopRelay()
  const t0 = Date.now()
  const again = await startRelay(['--key-file', KEY])
  if (again !== NEW) throw new Error(`the key file gave another PeerId: ${again}`)
  if (!await until(() => P.via.A === addr(NEW) && P.via.B === addr(NEW), 90_000)) throw new Error(`running sessions did not move to the new address (light: ${P.via.A ?? 'no failover'}, gossip: ${P.via.B ?? 'no failover'})`)
  console.log(`  [ok] 2. running sessions failed over to the new PeerId in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  await P.exchange('m2')
  console.log('  [ok]    and carry messages both ways after it')
  await P.close()

  // 3. fresh clients after the switch
  const t1 = Date.now()
  const Q = await pair('after', LIST, params)
  if (Q.via.A !== addr(NEW) || Q.via.B !== addr(NEW)) throw new Error(`fresh sessions did not report the new address: ${JSON.stringify(Q.via)}`)
  console.log(`  [ok] 3. a fresh [old, new] client starts on the new PeerId (pair up + first message in ${((Date.now() - t1) / 1000).toFixed(1)} s)`)
  await Q.close()
  const c = await softId('old-only')
  let refused = false
  try { const S = await startSession(c.id, { relays: [addr(OLD)], transport: 'light', params } as any); await S.close?.() }
  catch { refused = true }
  if (!refused) throw new Error('a client knowing only the OLD PeerId connected - the PeerId in the address is not checked')
  console.log('  [ok]    a client knowing only the old PeerId is refused')
  ok = true
} catch (e: any) {
  console.log(`[fail] ${e?.message ?? e}`)
} finally {
  await stopRelay()
  rmSync(dir, { recursive: true, force: true })
  console.log(ok ? 'PASS - a node can change its PeerId under clients that know both' : 'FAIL')
  process.exit(ok ? 0 : 1)
}
