/**
 * onchato relay — libp2p 2.2.1 GossipSub + circuit-relay-v2 3.1.0.
 *
 * The single rendezvous/transport node (bs1.onchato.com). Transport-only: it
 * forwards encrypted GossipSub frames and grants circuit-relay reservations —
 * it never sees plaintext or keys. Both v5 and v6 clients use it unchanged.
 *
 *   node relay.mjs --key-file /var/lib/onchato/relay/node.key --port 9001 [--host bs1.onchato.com] [--peers <ma>...]
 *   node relay.mjs --pass <text> ...               (key = SHA-256 of the text: local tests only)
 *   node relay.mjs ... --allow-peers <file>       (only listed PeerIds and the siblings get in: allowlist.mjs)
 *                  [--max-topics 250] [--idle-ttl 120]
 *                  [--stats 15] [--stats-json <path>] [--quiet-msgs]
 *                  [--stats-redis redis://127.0.0.1:6379] [--stats-node bs1]
 *                  [--stats-ttl-days 30]
 *                  [--siblings <peerid,...>] [--local-topics-only]
 *   --siblings     — peer ids of the OTHER relays. Needed because behind nginx
 *                    every client looks like 127.0.0.1 and bs1 dials nobody, so
 *                    a sibling cannot be told from a client by address or by
 *                    direction. Ids from --peers are added automatically.
 *   --local-topics-only
 *                  — carry a topic only while one of OUR OWN clients wants it,
 *                    instead of every topic any relay mentions. Without it each
 *                    node carries the whole network and the network can only be
 *                    as big as its smallest node (topics.mjs). OFF by default.
 *   --stats <min>  — one summary line per window instead of guessing from a
 *                    trace: live topics (+added -evicted, REFUSED), messages,
 *                    bytes, distinct publishers, connections, CPU, RSS, heap
 *                    and the worst event-loop stall. Off without the flag.
 *   --quiet-msgs   — drop the line-per-message (~51k a day on bs1). Only with
 *                    --stats, or the log stops saying anything about traffic.
 *   DUMP=<dir> node relay.mjs ...   — debug/audit: every observable action to JSONL
 *                                  (dump.mjs). NEVER on production.
 *
 * WARNING: the key file IS the relay's PeerId, which clients carry in their node
 *    list and check on connect. Never replace it on a published node (bs1:
 *    12D3KooWLr4b...Joa2K); a copy of each node's key is kept off the nodes.
 *    --pass derives the key from a text anyone can guess: local tests only.
 */

import { createLibp2p } from 'libp2p'
import { webSockets } from '@libp2p/websockets'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { identify } from '@libp2p/identify'
import { gossipsub } from '@chainsafe/libp2p-gossipsub'
import { createPeerScoreParams } from '@chainsafe/libp2p-gossipsub/score'
import { peerIdFromPrivateKey } from '@libp2p/peer-id'
import { multiaddr } from '@multiformats/multiaddr'
import { createHash } from 'crypto'
import { createDump } from './dump.mjs'
import { startStats } from './stats.mjs'
import { siblingSet, shouldJoin, evictable, staleSiblings, dupOnlySiblings, overlapReset, mayRedial } from './topics.mjs'
import { LOAD_TOPIC, ANNOUNCE_MS, loadPercent, encodeLoad, makeLoadCache } from './load.mjs'
import { makeQuota, DEFAULT_PER_PEER } from './quota.mjs'
import { leafAnnouncements } from './leaf.mjs'
import { MAX_FRAME_BYTES, MAX_RPC_BYTES, oversize, frameValidator, loadValidator } from './limits.mjs'
import { pipe } from 'it-pipe'
import * as lp from 'it-length-prefixed'
import { pushable } from 'it-pushable'
import { PROTOCOL as PICK_PROTOCOL, T as PICK_T, decodeFrame as decodePickFrame, encodeDeliver, encodeRefused, encodePicked, encodeAck, makePicks } from './pick.mjs'
import { redisSink } from './redis.mjs'
import { loadOrCreateSeed, privateKeyFromSeed } from './nodekey.mjs'
import { watchAllowlist, refuse } from './allowlist.mjs'
import { makeMetrics, metricsHandler, SAMPLE_MS, readCommit, commitFromEnv } from './metrics.mjs'
import { createServer as createHttpServer, Server as HttpServer } from 'http'
import { appendFile } from 'fs'

const args = process.argv.slice(2)
const get = (flag, def) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : def }
const getPeers = () => {
  const peers = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--peers' && args[i + 1]) {
      for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j++) {
        peers.push(args[j])
      }
    }
  }
  return peers
}

const PASS  = get('--pass', 'default-relay-pass')
// A random key of the node's own (nodekey.mjs), for every real node (bs1-bs3
// since 2027-01-01). Wins over --pass.
const KEY_FILE = get('--key-file', null)
const PORT  = parseInt(get('--port', '9001'))
// The address PORT listens on. Only nginx reaches it, over loopback, so that is
// the default (since 2026-10-09): ufw closing 9001 used to be the only thing
// between the world and a plain-WS door around every limit nginx enforces, and
// now it is the second. The inter-relay mesh is NOT on this port (--v6-port).
// `--bind 0.0.0.0` restores the old listen for a setup without a local proxy.
const BIND  = get('--bind', '127.0.0.1')
const HOST  = get('--host', null)   // e.g. onchato.com — used to print the production WSS multiaddr
const PEERS = getPeers()
// Which peers are the OTHER RELAYS, and whether their subscriptions count.
// See topics.mjs for why this is configured rather than guessed — behind nginx
// every client looks like 127.0.0.1, and bs1 dials nobody, so neither address
// nor direction can tell a sibling from a client.
const SIBLINGS = siblingSet(get('--siblings', '').split(',').filter(Boolean), PEERS)
// A network whose profile says policy.access "allowlist" (allowlist.mjs): only
// the PeerIds on this list, and the siblings, get past the Noise handshake. OFF
// without the flag - the public network and open networks never set it.
const ALLOW_FILE = get('--allow-peers', null)
let relayRef = null
let refusedSince = 0
const ALLOW = ALLOW_FILE ? watchAllowlist(ALLOW_FILE, {
  onChange: (ids) => {
    // Taken off the list: out now, not at its next reconnect.
    for (const c of relayRef?.getConnections() ?? []) {
      if (refuse(c.remotePeer, ids, SIBLINGS)) { console.log(`[allowlist] ${c.remotePeer.toString().slice(-8)} is off the list - closing`); c.close().catch(() => {}) }
    }
  },
}) : null
if (ALLOW) setInterval(() => { if (refusedSince) { console.log(`[allowlist] refused ${refusedSince} connection(s) from devices not on the list in the last minute`); refusedSince = 0 } }, 60_000).unref()
// OFF by default: the code goes out inert and is turned on one node at a time.
const LOCAL_TOPICS = process.argv.includes('--local-topics-only')
// Say how full this node is, on the mesh, for clients choosing where to dial
// (load.mjs explains why it is not a file over HTTP). OFF by default, like
// everything else that changes behaviour.
const ANNOUNCE_LOAD = process.argv.includes('--announce-load')
/** How often this node announces its load (tests shorten it). */
const LOAD_EVERY_MS = parseInt(get('--load-every', String(ANNOUNCE_MS / 1000))) * 1000
/** A connected sibling silent this long has a dead stream to us (3.5 rounds). */
const MESH_SILENCE_MS = parseInt(get('--mesh-silence', String(Math.round(3.5 * LOAD_EVERY_MS / 1000)))) * 1000
// How many topics ONE peer may make this node carry. Without it the only limit
// was global, so a single socket could claim all of --max-topics and every real
// room after that was refused SILENTLY (quota.mjs).
const PER_PEER = parseInt(get('--max-topics-per-peer', String(DEFAULT_PER_PEER)))
const quota = makeQuota(PER_PEER)
// Tell a client only about the topics it holds; tell a sibling relay everything.
// Without it every connection is sent the node's whole topic list (leaf.mjs).
// OFF by default; deployed inert, then turned on one node at a time.
const LEAF_ANNOUNCE = process.argv.includes('--leaf-announce')
// `/onchato/pick/1`: a client names a topic and is handed what arrives on it,
// without being a GossipSub peer for it (pick.mjs). OFF by default.
const PICK = process.argv.includes('--pick')
const picks = makePicks()
// The last load announcement of every node, replayed to a client the moment it
// picks LOAD_TOPIC -- it chooses its node in its first seconds (load.mjs).
const loadCache = makeLoadCache()
// Optional IPv6 listen port for inter-relay peering over a provider's private
// network (where public IPv4 between VMs is blocked but IPv6 routes). Kept on a
// SEPARATE port from PORT so the IPv4 nginx path (0.0.0.0:PORT) is untouched and
// binds cleanly regardless of the host's bindv6only setting (`::` + 0.0.0.0 on the
// SAME port collides when bindv6only=0). Only the dialed node (bs1) needs it.
// --v6-host pins the listen to ONE address (e.g. bs1's public IPv6) so the peer
// port is not also exposed over IPv4-mapped `::`; default `::` = any IPv6.
const V6PORT = get('--v6-port', null)
const V6HOST = get('--v6-host', '::')
// Topic budget. Both are operational knobs, not protocol: raise MAX_TOPICS on a
// busier node, shorten IDLE_TTL only if you are sure it stays well above the
// clients' ~15 s Announce heartbeat (below it, live rooms would be evicted).
const MAX_TOPICS = parseInt(get('--max-topics', '250'))
// Live numbers for a dashboard (metrics.mjs), on 127.0.0.1 ONLY -- reached over
// SSH, never exposed: they are metadata. Off unless a port is given.
const METRICS_PORT = parseInt(get('--metrics-port', '0')) || 0
const IDLE_TTL = parseInt(get('--idle-ttl', '120')) * 1000
// Connection ceiling, a flag so stress tests raise it from ExecStart instead of
// editing this file (a local edit conflicts on every git pull). Default sized for
// 512 clients + inter-relay headroom; a load test passes e.g. --max-connections 50000.
const MAX_CONNS = parseInt(get('--max-connections', '520'))
// Periodic counters instead of a line per frame (see stats.mjs). `--stats 15`
// prints one summary every fifteen minutes; without the flag none of it runs.
// `--quiet-msgs` drops the per-message line, which is ~51k lines a day on bs1 —
// only sensible WITH stats on, or the log stops saying anything at all.
const STATS_MIN = parseFloat(get('--stats', '0')) || 0
const STATS_JSON = get('--stats-json', null)
// Same snapshot, into a hash per (node, window) — see redis.mjs. The URL is
// 127.0.0.1 whether Redis runs on this box or arrives down a tunnel, so this
// flag does not care which of those was chosen.
const STATS_REDIS = get('--stats-redis', null)
const STATS_NODE = get('--stats-node', null)
const STATS_TTL_D = parseFloat(get('--stats-ttl-days', '30'))
const QUIET_MSGS = args.includes('--quiet-msgs')
// DUMP=<dir> -> full JSONL trace of everything the relay observes (see dump.mjs).
// Null when unset — every use below is `dump?.<call>`, so production runs no dump
// code at all. Created BEFORE the node: its X-Real-IP capture wraps
// http.createServer, which libp2p calls when it opens the WebSocket listener.
const dump = createDump(process.env.DUMP)

const keyed   = KEY_FILE ? loadOrCreateSeed(KEY_FILE) : null
const seed    = keyed ? keyed.seed : createHash('sha256').update(PASS).digest()
const privKey = privateKeyFromSeed(seed)   // not generateKeyPairFromSeed: Node 24.22 (nodekey.mjs)
const peerId  = peerIdFromPrivateKey(privKey)

console.log(keyed
  ? `\nKey file: ${KEY_FILE}${keyed.made ? ' (new)' : ''} -> PeerId: ${peerId.toString()}`
  : `\nPass: "${PASS}" -> PeerId: ${peerId.toString()}`)

// it-ws, under @libp2p/websockets, calls server.listen(port) and drops the host
// of the listen multiaddr, so `/ip4/127.0.0.1/...` alone still listened on every
// address (found 2026-10-09: the banner said 127.0.0.1, `ss` said *:9001). For
// the libp2p start only, a listen() given nothing but PORT gets BIND as well;
// every other call - the metrics server, the IPv6 mesh port - is untouched.
const plainListen = HttpServer.prototype.listen
HttpServer.prototype.listen = function (...args) {
  if (args[0] === PORT && (args.length === 1 || typeof args[1] === 'function')) return plainListen.call(this, PORT, BIND, ...args.slice(1))
  return plainListen.apply(this, args)
}
const relay = await createLibp2p({
  privateKey: privKey,
  // IPv4 on PORT for the nginx path (BIND, loopback by default: nginx->127.0.0.1:PORT).
  // Optionally ALSO listen on IPv6 on a SEPARATE V6PORT for inter-relay peering
  // over a provider's private network — never on PORT itself (`::` + 0.0.0.0 on
  // one port collides when bindv6only=0). nginx is NOT on this path: a peer dials
  // the raw ws port directly (/ip6/<addr>/tcp/<V6PORT>/ws), bypassing nginx/443.
  addresses: { listen: [`/ip4/${BIND}/tcp/${PORT}/ws`, ...(V6PORT ? [`/ip6/${V6HOST}/tcp/${V6PORT}/ws`] : [])] },
  // Keep any ws/wss multiaddr INCLUDING the `/http-path/%2Frelay/` form the
  // production nodes advertise (WSS via nginx). The default `all` filter rejects
  // http-path when DIALING, so `--peers /dns4/bs1.../wss/http-path/...` failed with
  // NoValidAddressesError — the relays never connected and the mesh never bridged.
  // Same fix as the client's net/peer.ts.
  transports: [webSockets({ filter: (addrs) => addrs.filter((ma) => /\/(wss?)(\/|$)/.test(ma.toString())) })],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  connectionGater: {
    denyDialMultiaddr: () => false,
    ...(ALLOW ? { denyInboundEncryptedConnection: (peerId) => { const r = refuse(peerId, ALLOW.ids, SIBLINGS); if (r) refusedSince++; return r } } : {}),
  },
  connectionManager: {
    maxConnections: MAX_CONNS,  // default 520 (512 clients + inter-relay headroom); --max-connections for load tests

    // Behind nginx, EVERY client arrives from 127.0.0.1 — so any limit libp2p
    // applies "per host" is really a limit on the whole network. Its defaults
    // are 5 new inbound connections per second per host and 10 in flight at
    // once, which measured out as exactly that: dialing sequentially, 8 of 8
    // clients connect; dialing 8 at once, 3 are refused mid-Noise handshake
    // ("EncryptionFailedError: unexpected end of input" on the client, and no
    // trace at all on the relay). A deploy, or any blip that makes a few dozen
    // clients re-dial together, would have run straight into it.
    //
    // This is the same trap as the GossipSub IP-colocation score (see below):
    // a reverse proxy makes per-IP defences meaningless, and leaving them on
    // punishes the whole userbase for looking like one machine. Rate limiting
    // belongs in nginx, where the real client address is known —
    // `limit_conn`/`limit_req` on the /relay location (see relay/README).
    inboundConnectionThreshold: 500,
    maxIncomingPendingConnections: 128
  },
  services: {
    identify: identify(),
    relay: circuitRelayServer({ reservations: { maxReservations: 256 } }),
    pubsub: gossipsub({
      allowPublishToZeroTopicPeers: true,
      emitSelf: false,
      floodPublish: true,
      D: 8, Dlo: 6, Dhi: 12, Dout: 0,
      // One inbound RPC (limits.mjs). The per-MESSAGE bound is the topic
      // validator installed on every subscribe below; `maxMessageSize` was
      // never an option of this library and enforced nothing.
      maxInboundDataLength: MAX_RPC_BYTES,
      historyLength: 2,       // keep last 2 windows (~2 min) instead of default 5
      historyGossip: 1,       // advertise only last window in gossip announcements
      // WARNING: Turn OFF the IP-colocation penalty. GossipSub's default punishes
      // peers sharing an IP (-5 per peer above 10, squared) because in a public
      // blockchain mesh that pattern means a sybil. Here it means a household,
      // an office or a VPN — normal users. Worse: a peer whose score is not
      // POSITIVE keeps its stats AND its IP for retainScore (1 h) after
      // disconnecting, and our clients sit at exactly 0 (no per-topic score
      // params), so an IP accumulates slots as people come and go. Past ~14
      // clients per hour behind one address the next arrival is graylisted:
      // the relay still accepts the connection and the meshsub streams, then
      // silently ignores its RPCs — subscriptions included. The room simply
      // never forms, with nothing in the log to say why.
      scoreParams: createPeerScoreParams({ IPColocationFactorWeight: 0 })
    })
  }
})
HttpServer.prototype.listen = plainListen

// Soft topic cap. MAX_TOPICS bounds CONCURRENT topics (a DoS guard); abandoned
// topics are EVICTED, so the cap counts LIVE rooms, not every room ever seen.
// Liveness = activity on the topic: clients publish an Announce heartbeat every
// ~15 s, so any room with a live subscriber is refreshed continuously. When all
// clients leave or die the heartbeats stop and the topic is evicted after
// IDLE_TTL — so we never evict a room someone is actually in (no silent kill).
//
// Sizing: a room is one topic and (today) two clients, so the ceiling that
// binds first is maxConnections (520) — 250 topics leaves headroom rather than
// turning "the node is busy" into "new rooms silently do not work".
// Sweep often enough that IDLE_TTL means what it says: with the production
// 120 s TTL a topic goes at 120–150 s, and a short TTL (tests, a busy node)
// does not silently wait a full 30 s sweep.
const SWEEP_MS = Math.max(2_000, Math.min(30_000, Math.floor(IDLE_TTL / 2)))
const lastSeen = new Map() // topic -> last activity (ms); drives eviction

// Counters, if asked for. `null` otherwise, and every use below is `stats?.`,
// so an unflagged relay runs none of this. The gauges are read at the instant
// the line is written, so "topics now" and "messages since" belong together.
const statsNode = STATS_NODE ?? (HOST ? HOST.split('.')[0] : 'relay')
const metrics = METRICS_PORT ? makeMetrics() : null
const stats = STATS_MIN > 0
  ? startStats({
      windowMin: STATS_MIN,
      jsonPath: STATS_JSON,
      fs: STATS_JSON ? { appendFile } : null,
      sink: STATS_REDIS
        ? redisSink({
            url: STATS_REDIS,
            node: statsNode,
            windowMs: STATS_MIN * 60_000,
            ttlSec: Math.round(STATS_TTL_D * 86_400),
          })
        : null,
      gauges: () => ({
        topics: relay.services.pubsub.getTopics().length,
        conns: relay.getConnections().length,
      }),
    })
  : null

if (PICK) {
  await relay.handle(PICK_PROTOCOL, ({ stream, connection }) => {
    const peer = connection.remotePeer.toString()
    const out = pushable()
    const send = (bytes) => { try { out.push(bytes) } catch {} }
    // Everything this stream ever picked goes with it when it closes.
    const bye = () => {
      for (const t of picks.forget(peer, send)) quota.release(peer, t)
      try { out.end() } catch {}
    }
    void pipe(out, (src) => lp.encode(src), stream.sink).catch(() => {}).finally(bye)
    void pipe(stream.source, (src) => lp.decode(src), async (src) => {
      for await (const chunk of src) {
        const f = decodePickFrame(chunk.subarray())
        if (!f) continue
        if (f.type === PICK_T.DROP) { if (picks.drop(peer, f.topic, send)) quota.release(peer, f.topic); continue }
        if (f.type === PICK_T.PUSH) {
          // Nobody but a relay speaks on the load topic, and a PUSH would go out
          // under THIS node's id - a sibling's - past every other node's check.
          if (f.topic === LOAD_TOPIC) {
            console.log(`[!load] PUSH on the load topic by ${peer.slice(0, 12)}... refused`)
            send(encodeAck(f.topic, 0))
            continue
          }
          // The frame bound (limits.mjs), said rather than silently dropped
          // on the far side: an ACK of 0 is the truth - it reached nobody.
          if (oversize(f.data)) {
            console.log(`[!frame] PUSH of ${f.data.length} B by ${peer.slice(0, 12)}... on "${f.topic.slice(0, 16)}..." refused (> ${MAX_FRAME_BYTES})`)
            stats?.counters.topic('refuse'); metrics?.topic('refuse')
            send(encodeAck(f.topic, 0))
            continue
          }
          // Publish on the client's behalf, bytes untouched (the sender is
          // inside the origin envelope, never read here), then hand the same
          // bytes to this node's own pick-holders of the topic -- our own
          // publish does not come back to us as a `message` event. The ACK
          // carries the reach, which is what a client's isolation detector
          // reads off `publish()` when it has its own GossipSub.
          let reach = 0
          try {
            const r = await relay.services.pubsub.publish(f.topic, f.data)
            reach += r?.recipients?.length ?? 0
          } catch (e) {
            if (!QUIET_MSGS) console.log(`[push] publish on "${f.topic.slice(0, 16)}..." failed: ${e?.message ?? e}`)
          }
          const frame = encodeDeliver(peer, f.topic, f.data)
          for (const sink of picks.sinksFor(f.topic, peer)) { sink(frame); reach++ }
          lastSeen.set(f.topic, Date.now())
          // Our own publish never comes back as a `message` event, so count it
          // here or a light client's traffic vanishes from the stats line.
          stats?.counters.msg(peer, f.data.length)
          metrics?.msg(f.data.length)
          stats?.counters.push()
          metrics?.push()
          send(encodeAck(f.topic, reach))
          continue
        }
        if (f.type !== PICK_T.PICK) continue
        // Same policy as a GossipSub subscription: per-peer quota, then the
        // global cap -- but the answer is SAID, which a subscription never gets.
        const already = relay.services.pubsub.getTopics().includes(f.topic)
        if (!quota.claim(peer, f.topic) || (!already && relay.services.pubsub.getTopics().length >= MAX_TOPICS)) {
          quota.release(peer, f.topic)
          stats?.counters.topic('refuse'); metrics?.topic('refuse')
          console.log(`[!topic] PICK by ${peer.slice(0, 12)}... REFUSED "${f.topic.slice(0, 16)}..."`)
          send(encodeRefused(f.topic))
          continue
        }
        if (!already) {
          relay.services.pubsub.subscribe(f.topic)
          relay.services.pubsub.topicValidators.set(f.topic, frameValidator)
          stats?.counters.topic('add'); metrics?.topic('add')
          console.log(`[+topic] "${f.topic.slice(0, 16)}..." (pick)`)
        }
        lastSeen.set(f.topic, Date.now())
        picks.add(peer, f.topic, send)
        // Said outright: a light client has no subscription announcement to
        // learn from that the relay is now in its topic.
        send(encodePicked(f.topic))
        // The load topic: hand over what every node last said, now, rather than
        // leave the client waiting up to 30 s for the next round.
        if (f.topic === LOAD_TOPIC) for (const e of loadCache.snapshot()) send(encodeDeliver(e.from, LOAD_TOPIC, e.data))
      }
    }).catch(() => {}).finally(bye)
  })
}

if (LEAF_ANNOUNCE) {
  // Throws if the pinned library no longer has the shape this relies on:
  // better a relay that will not start than one that runs unpatched and looks
  // fine. Installed before the first connection can arrive.
  leafAnnouncements(relay.services.pubsub, { siblings: SIBLINGS, log: (m) => { if (!QUIET_MSGS) console.log('[leaf]', m) } })
}

relay.services.pubsub.addEventListener('subscription-change', (evt) => {
  for (const { topic, subscribe } of evt.detail.subscriptions) {
    // A sibling relay mentioning a topic is not a reason to carry it; one of
    // our own clients asking for it is. Off by default (see LOCAL_TOPICS).
    if (subscribe && !shouldJoin(evt.detail.peerId, { siblings: SIBLINGS, localOnly: LOCAL_TOPICS })) continue

    const asker = evt.detail.peerId.toString()
    if (!subscribe) quota.release(asker, topic)
    // Siblings are exempt: their subscriptions are the network's, which no
    // per-peer number could sensibly bound — and with --local-topics-only they
    // never reach this line anyway.
    if (subscribe && !SIBLINGS.has(asker) && !quota.claim(asker, topic)) {
      // Counted as a refusal, so it reaches the same alarm as the global cap.
      // Loud, because from the client's side this is indistinguishable from the
      // room simply being empty.
      stats?.counters.topic('refuse'); metrics?.topic('refuse')
      console.log(`[!topic] PEER ${asker.slice(0, 12)}... at its limit of ${PER_PEER} — REFUSING "${topic.slice(0, 16)}..."`)
      dump?.event('topic.refuse', { topic, peer: asker, perPeerLimit: PER_PEER })
      continue
    }

    if (subscribe && !relay.services.pubsub.getTopics().includes(topic)) {
      if (relay.services.pubsub.getTopics().length >= MAX_TOPICS) {
        // The client gets no error for this — it just never sees anyone in the
        // room. Loud in the log, because it looks like "the app is broken".
        stats?.counters.topic('refuse'); metrics?.topic('refuse')
        console.log(`[!topic] LIMIT ${MAX_TOPICS} reached — REFUSING "${topic.slice(0, 16)}..." (raise --max-topics)`)
        dump?.event('topic.refuse', { topic, peer: evt.detail.peerId.toString(), limit: MAX_TOPICS })
        continue
      }
      relay.services.pubsub.subscribe(topic)
      relay.services.pubsub.topicValidators.set(topic, frameValidator)
      lastSeen.set(topic, Date.now())
      stats?.counters.topic('add'); metrics?.topic('add')
      console.log(`[+topic] "${topic.slice(0, 16)}..."`)
      dump?.event('topic.add', { topic, peer: evt.detail.peerId.toString() })
    }
  }
})

relay.services.pubsub.addEventListener('message', (evt) => {
  lastSeen.set(evt.detail.topic, Date.now())
  if (evt.detail.topic === LOAD_TOPIC) loadCache.put(evt.detail.from.toString(), evt.detail.data)
  if (PICK) {
    // GossipSub already de-duplicated this by message id; each pick-holder gets
    // it once. The publisher is passed on -- sessions are keyed by it.
    const sinks = picks.sinksFor(evt.detail.topic, evt.detail.from.toString())
    if (sinks.length) {
      const frame = encodeDeliver(evt.detail.from.toString(), evt.detail.topic, evt.detail.data)
      for (const sink of sinks) sink(frame)
    }
  } // heartbeat announces count -> live rooms stay
  // Metadata only. The payload is ciphertext (and with EH-2 it is binary, so
  // decoding it printed garbage anyway) — logging it just parked user metadata
  // in journald for no operational benefit.
  const from = evt.detail.from.toString().slice(0, 12)
  stats?.counters.msg(from, evt.detail.data.length)
  metrics?.msg(evt.detail.data.length)
  if (!QUIET_MSGS) console.log(`[msg:${evt.detail.topic.slice(0, 12)}...] ${from}... ${evt.detail.data.length} B`)
})

// evict abandoned topics: no activity (not even a heartbeat) for IDLE_TTL -> all
// clients gone -> free the slot so the cap counts live rooms, not historical ones.
setInterval(() => {
  const now = Date.now()
  for (const topic of relay.services.pubsub.getTopics()) {
    if (evictable({ now, lastSeen: lastSeen.get(topic), holders: picks.holders(topic), ttlMs: IDLE_TTL })) {
      relay.services.pubsub.unsubscribe(topic)
      relay.services.pubsub.topicValidators.delete(topic)
      lastSeen.delete(topic)
      stats?.counters.topic('evict'); metrics?.topic('evict')
      console.log(`[-topic] evicted "${topic.slice(0, 16)}..." (idle > ${IDLE_TTL / 1000}s)`)
      dump?.event('topic.evict', { topic, idle_s: IDLE_TTL / 1000 })
    }
  }
}, SWEEP_MS)

relay.addEventListener('peer:connect', (evt) => { stats?.counters.conn(1); console.log('[+]', evt.detail.toString().slice(0, 16) + '...') })
// A peer that leaves takes its topic claims with it, or a reconnecting client
// would stay locked out by its own previous session.
relay.addEventListener('peer:disconnect', (evt) => { quota.forget(evt.detail.toString()) })

// ---- mesh: a reconnect over a still-open connection (topics.mjs overlapReset) ----
// The instant the mesh fault of 2026-09-29 is born: close EVERY connection to
// that sibling so the re-dial (ensure(), every 10 s, on whichever side has it
// in --peers) builds fresh streams - seconds, instead of the watchdog's 105 s.
if (SIBLINGS.size && !process.argv.includes('--no-overlap-reset')) {
  const lastOverlapReset = new Map()
  relay.addEventListener('connection:open', (evt) => {
    const conn = evt.detail
    const id = conn.remotePeer.toString()
    if (!SIBLINGS.has(id)) return
    const now = Date.now()
    const others = relay.getConnections().filter((c) => c.remotePeer.toString() === id && c.id !== conn.id)
    if (!overlapReset({ now, openedAt: others.map((c) => c.timeline?.open ?? now), lastReset: lastOverlapReset.get(id) ?? 0 })) return
    lastOverlapReset.set(id, now)
    console.log(`[mesh] sibling ${id.slice(0, 16)}... reconnected over a still-open connection — resetting all ${others.length + 1} to start clean`)
    for (const c of relay.getConnections()) if (c.remotePeer.toString() === id) void c.close().catch(() => c.abort?.(new Error('mesh overlap')))
  })
}
relay.addEventListener('peer:disconnect', (evt) => { stats?.counters.conn(-1); console.log('[-]', evt.detail.toString().slice(0, 16) + '...') })
// connections, subscriptions, every frame, reservations, start/stop -> JSONL
dump?.attach(relay, { flags: args })

// Keep the inter-relay links UP. A one-shot dial is a lottery — it can time out
// ("operation was aborted") or the link can drop later, and with no re-dial the
// mesh silently never forms. So dial each peer, then re-check every 10 s and
// re-dial whenever we are not connected to it.
// When a sibling link is lost, only one side re-dials at once (topics.mjs mayRedial).
const siblingLostAt = new Map()
relay.addEventListener('peer:disconnect', (evt) => { const id = evt.detail.toString(); if (SIBLINGS.has(id)) siblingLostAt.set(id, Date.now()) })
relay.addEventListener('peer:connect', (evt) => { siblingLostAt.delete(evt.detail.toString()) })

// Every connection to a sibling, opened and closed, with direction and age:
// the mesh faults are about WHICH connection a stream sits on, and the
// [+]/[-] lines above only show the first one in and the last one out.
const meshConnLine = (what, c) => {
  const id = c.remotePeer.toString()
  if (!SIBLINGS.has(id)) return
  const age = c.timeline?.open ? Math.round((Date.now() - c.timeline.open) / 1000) : '?'
  const n = relay.getConnections().filter((x) => x.remotePeer.toString() === id).length
  console.log(`[mesh-conn] ${what} ${id.slice(0, 16)}... ${c.direction} ${c.remoteAddr?.toString()} conn=${c.id} age=${age}s open-now=${n}`)
}
relay.addEventListener('connection:open', (evt) => meshConnLine('open', evt.detail))
relay.addEventListener('connection:close', (evt) => meshConnLine('close', evt.detail))

if (PEERS.length > 0) {
  console.log(`\nŁączę z ${PEERS.length} innymi relay (keep-alive z ponawianiem)...`)
  const selfId = relay.peerId.toString()
  for (const addr of PEERS) {
    const ma = multiaddr(addr)
    const pid = ma.getPeerId()
    const ensure = async () => {
      if (pid && relay.getConnections().some((c) => c.remotePeer.toString() === pid)) return
      if (pid && !mayRedial({ selfId, peerId: pid, now: Date.now(), lostAt: siblingLostAt.get(pid) })) return
      try { await relay.dial(ma); console.log(`  [ok] ${addr.slice(0, 60)}`) }
      catch (e) { console.log(`  [fail] ${addr.slice(0, 50)}... (${e.message}) — ponawiam`) }
    }
    await ensure()
    setInterval(() => { void ensure() }, 10_000)
  }
}

console.log(`\n[ok] Relay uruchomiony na porcie ${PORT} (${BIND})`)
relayRef = relay
console.log(ALLOW ? `Dostep: TYLKO urzadzenia z listy (${ALLOW.ids.size}) ${ALLOW_FILE} + ${SIBLINGS.size} przekaznik(ow)` : 'Dostep: otwarty (bez --allow-peers)')
// Print the topic budget: it is the setting that decides whether a room forms
// at all, and after a deploy it is the one line that proves which build is up.
console.log(`Tematy: limit ${MAX_TOPICS} równoczesnych, eviction po ${IDLE_TTL / 1000}s ciszy (sweep ${SWEEP_MS / 1000}s)`)
console.log(`Połączenia: limit ${MAX_CONNS}`)

// ---- how full this node is, on the mesh ------------------------------------
// Subscribed ALWAYS, announced only when asked. Listening costs one topic and
// is what lets the announcement cross the mesh at all: a relay that is not in
// this topic's mesh would not forward it, and the other nodes' readings would
// stop at their own clients. Subscribed DIRECTLY rather than through the
// subscription-change handler, so `--local-topics-only` does not apply to it —
// this one is the relay's own business, not a client's.
relay.services.pubsub.subscribe(LOAD_TOPIC)
relay.services.pubsub.topicValidators.set(LOAD_TOPIC, loadValidator(SIBLINGS, relay.peerId.toString()))
if (ANNOUNCE_LOAD) {
  const say = () => {
    try {
      const pct = loadPercent({
        conns: relay.getConnections().length, maxConns: MAX_CONNS,
        topics: relay.services.pubsub.getTopics().length, maxTopics: MAX_TOPICS,
      })
      // Fire and forget, like the statistics sink: a relay must never fall over
      // for the sake of telling anybody how busy it is.
      const mine = encodeLoad(statsNode, pct)
      loadCache.put(relay.peerId.toString(), mine)
      void relay.services.pubsub.publish(LOAD_TOPIC, mine).catch(() => {})
      // Our own publish never comes back to us as a `message`, so the light
      // clients that picked LOAD_TOPIC HERE would hear every node but this one
      // -- the one they are on, the one whose overload matters most to them.
      if (PICK) {
        const frame = encodeDeliver(relay.peerId.toString(), LOAD_TOPIC, mine)
        for (const sink of picks.sinksFor(LOAD_TOPIC)) sink(frame)
      }
    } catch {}
  }
  setInterval(say, LOAD_EVERY_MS).unref?.()
  setTimeout(say, Math.min(5_000, LOAD_EVERY_MS)).unref?.() // one early reading, once the node has settled
  console.log(`Obciążenie: ogłaszam co ${LOAD_EVERY_MS / 1000}s jako "${statsNode}" (temat ${LOAD_TOPIC.slice(0, 12)}...)`)

  // ---- mesh watchdog (topics.mjs staleSiblings) -----------------------------
  // On only where every relay announces, which is what makes silence evidence.
  const lastHeard = new Map() // sibling id -> when anything last arrived FROM it
  const connectedAt = new Map()
  const lastReset = new Map()
  relay.services.pubsub.addEventListener('gossipsub:message', (evt) => {
    const id = evt.detail.propagationSource?.toString()
    if (id && SIBLINGS.has(id)) lastHeard.set(id, Date.now())
  })
  // The event above names only the FIRST copy of a message. A copy that lost
  // the race to the third relay still came over THIS link and proves it alive
  // (topics.mjs dupOnlySiblings). GossipSub has no event for it; the score's
  // duplicate hook is the one place every late copy passes, with its sender.
  const lastDup = new Map()
  const score = relay.services.pubsub.score
  if (typeof score?.duplicateMessage === 'function') {
    const orig = score.duplicateMessage.bind(score)
    score.duplicateMessage = (from, ...rest) => {
      if (SIBLINGS.has(from)) lastDup.set(from, Date.now())
      return orig(from, ...rest)
    }
  } else console.log('[mesh] GossipSub has no duplicate hook - the watchdog counts first copies only')
  const dupSaved = new Set() // logged once per episode, not every 10 s
  relay.addEventListener('peer:connect', (evt) => {
    const id = evt.detail.toString()
    if (SIBLINGS.has(id)) { connectedAt.set(id, Date.now()); lastHeard.delete(id) }
  })
  setInterval(() => {
    const now = Date.now()
    const connected = [...new Set(relay.getConnections().map((c) => c.remotePeer.toString()))].filter((id) => SIBLINGS.has(id))
    const w = { now, connected, lastHeard, connectedAt, maxSilenceMs: MESH_SILENCE_MS, lastDup }
    const saved = dupOnlySiblings(w)
    for (const id of saved) if (!dupSaved.has(id)) {
      dupSaved.add(id)
      console.log(`[mesh] sibling ${id.slice(0, 16)}... only duplicates for ${Math.round(MESH_SILENCE_MS / 1000)}s - another relay wins the race, the link is alive, no reset`)
    }
    for (const id of dupSaved) if (!saved.includes(id)) dupSaved.delete(id)
    for (const id of staleSiblings(w)) {
      if (now - (lastReset.get(id) ?? 0) < 2 * MESH_SILENCE_MS) continue
      lastReset.set(id, now)
      console.log(`[mesh] nothing from sibling ${id.slice(0, 16)}... for ${Math.round(MESH_SILENCE_MS / 1000)}s while connected — resetting the connection`)
      for (const c of relay.getConnections()) if (c.remotePeer.toString() === id) void c.close().catch(() => c.abort?.(new Error('mesh watchdog')))
    }
  }, Math.min(10_000, MESH_SILENCE_MS / 3)).unref?.()
  console.log(`Siatka: strażnik — reset połączenia z przekaźnikiem milczącym ${MESH_SILENCE_MS / 1000}s`)
} else {
  console.log('Obciążenie: nasłuchuję, nie ogłaszam (--announce-load je włącza)')
}

if (metrics) {
  // The build this process runs, once: a dashboard showing three nodes should
  // say when one of them is behind.
  // No .git in the Docker image (node/Dockerfile): it carries the commit as GIT_COMMIT.
  const commit = readCommit(new URL('..', import.meta.url).pathname.replace(/\/$/, '')) ?? commitFromEnv(process.env.GIT_COMMIT)
  let due = Date.now() + 1_000
  setInterval(() => { const late = Date.now() - due; due = Date.now() + 1_000; if (late > 0) metrics.lag(late) }, 1_000).unref?.()
  setInterval(() => metrics.sample(), SAMPLE_MS).unref?.()
  const read = () => {
    const conns = relay.getConnections()
    const mesh = conns.filter((c) => SIBLINGS.has(c.remotePeer.toString())).length
    const topics = relay.services.pubsub.getTopics().length
    return metrics.snapshot({
      node: statsNode, commit,
      pct: loadPercent({ conns: conns.length, maxConns: MAX_CONNS, topics, maxTopics: MAX_TOPICS }),
      conns: conns.length, conns_mesh: mesh, conns_clients: conns.length - mesh, max_conns: MAX_CONNS,
      topics, max_topics: MAX_TOPICS,
      picked_topics: PICK ? picks.topics().length : null,
    })
  }
  createHttpServer(metricsHandler(read)).listen(METRICS_PORT, '127.0.0.1', () => {
    console.log(`Metryki: http://127.0.0.1:${METRICS_PORT}/metrics (tylko lokalnie; dashboard przez SSH)`)
  }).on('error', (e) => console.log(`Metryki: nie wstaly na 127.0.0.1:${METRICS_PORT}: ${e?.message ?? e}`))
}
// Loud on purpose: this line's ABSENCE from the journal is what proves a node
// ran without the dump. Nothing is printed when DUMP is unset.
// Said out loud because it decides what this node carries, and the difference
// is invisible from outside until the message counts diverge.
console.log(PICK
  ? `Pick: wlaczony (${PICK_PROTOCOL}) — klient moze wskazac temat zamiast subskrybowac`
  : 'Pick: wylaczony (--pick wlacza)')
console.log(LEAF_ANNOUNCE
  ? 'Ogłoszenia: klientom TYLKO ich tematy, przekaźnikom wszystko (--leaf-announce)'
  : 'Ogłoszenia: wszystkim wszystko (tryb dotychczasowy; --leaf-announce zmienia)')
console.log(LOCAL_TOPICS
  ? `Tematy: TYLKO od wlasnych klientow (--local-topics-only), ${SIBLINGS.size} przekaznikow rozpoznanych`
  : `Tematy: od kazdego peera (tryb dotychczasowy), ${SIBLINGS.size} przekaznikow rozpoznanych`)

if (stats) {
  console.log(`Statystyki: co ${STATS_MIN} min jedna linia [stats ${STATS_MIN}m]`
    + `${STATS_JSON ? ` + JSONL -> ${STATS_JSON}` : ''}`
    + `${STATS_REDIS ? ` + redis ${STATS_REDIS} jako "${statsNode}" (st:${statsNode}:<okno>, TTL ${STATS_TTL_D} dni)` : ''}`
    + `${QUIET_MSGS ? '; log per wiadomość WYŁĄCZONY' : ''}`)
} else if (QUIET_MSGS) {
  // Quiet without counters means a log that says nothing about traffic at all,
  // which is worse than either choice made on purpose.
  console.log('UWAGA: --quiet-msgs bez --stats — ruch nie będzie widoczny w logu w ŻADNEJ postaci')
}
if (dump) console.log(`DUMP ON -> ${dump.dir}  (events-*.jsonl + payload-*.jsonl, pełne peer id, IP z X-Real-IP — NIE na produkcji)`)
if (HOST) {
  console.log(`Adres produkcyjny (WSS przez nginx):`)
  console.log(`   /dns4/${HOST}/tcp/443/wss/http-path/%2Frelay/p2p/${peerId.toString()}`)
}
console.log(`Adres lokalny (WS bezpośredni):`)
console.log(`   /ip4/127.0.0.1/tcp/${PORT}/ws/p2p/${peerId.toString()}`)
if (V6PORT) {
  console.log(`Adres IPv6 dla peerów (--peers na drugim relay, wstaw ten host IPv6):`)
  console.log(`   /ip6/<ten-host-ipv6>/tcp/${V6PORT}/ws/p2p/${peerId.toString()}`)
}
console.log('')
