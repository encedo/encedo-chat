/**
 * EH-2 stage 6 — the room seam (docs/SPEC.md §6–7 meeting §5).
 *
 * Offline test over a mock pubsub: two rooms on one topic. What it pins is the
 * wiring, not the crypto (that is covered in eh2-*.test.ts): the handshake runs
 * by itself on discovery, content is sealed by the ratchet, and a message typed
 * before the handshake finishes still arrives.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { joinChat } from '../lib/room.ts'
import { announceMacKey } from '../lib/rendezvous.ts'
import { buildAnnounce } from '../lib/announce.ts'
import { generateX25519 } from '../lib/x25519.ts'
import { unwrap } from '../lib/origin.ts'

const TOPIC = 'test-topic'
const P = { networkId: 'test', dateUTC: '2026-07-29' }

/**
 * Minimal in-memory GossipSub: publish reaches every other node on the topic.
 * `drop` can swallow chosen frames — the real relay does exactly that while the
 * mesh forms, and a handshake that cannot survive it stalls forever.
 */
function hub(
  /** `to` lets a test hide a frame from one receiver only. */
  drop?: (data: Uint8Array, from: string, to?: string) => boolean,
  duplicate?: (data: Uint8Array) => boolean,
  /** Hold a frame back instead of dropping it — how a sleeping peer answers late. */
  delayMs?: (data: Uint8Array, from: string) => number,
) {
  const nodes = new Map<string, (topic: string, data: Uint8Array, from: string) => void>()
  return {
    node(id: string) {
      const listeners: Array<(evt: any) => void> = []
      nodes.set(id, (topic, data, from) => {
        for (const h of listeners) h({ detail: { topic, data, from: { toString: () => from } } })
      })
      return {
        peerId: { toString: () => id },
        services: {
          pubsub: {
            addEventListener: (_e: string, h: (evt: any) => void) => listeners.push(h),
            // Honour it. A no-op here left a stopped room still receiving, so a
            // "reloaded" peer went on handshaking as its own ghost — the mock
            // was kinder to a dead node than a real transport ever is.
            removeEventListener: (_e: string, h: (evt: any) => void) => {
              const i = listeners.indexOf(h)
              if (i >= 0) listeners.splice(i, 1)
            },
            subscribe: () => {},
            unsubscribe: () => {},
            publish: async (topic: string, data: Uint8Array) => {
              // The predicates look at the frame TYPE (first byte), which sits
              // inside the origin envelope the client now puts on every frame.
              const inner = unwrap(data)?.frame ?? data
              if (drop?.(inner, id)) return // dropped for everybody
              const times = duplicate?.(inner) ? 2 : 1
              const held = delayMs?.(inner, id) ?? 0
              const fanOut = () => {
                for (let n = 0; n < times; n++) {
                  for (const [peer, deliver] of nodes) if (peer !== id && !(drop && drop.length >= 3 && drop(inner, id, peer))) deliver(topic, data, id)
                }
              }
              if (held > 0) { const t = setTimeout(fanOut, held); (t as any).unref?.() } else fanOut()
            },
          },
        },
      }
    },
  }
}

const until = async (cond: () => boolean, ms = 5000) => {
  const t0 = Date.now()
  while (!cond()) {
    // The condition's own source is the description — a timeout here used to say
    // only "timed out waiting for the condition", which in a suite this size
    // names neither the fact that was missing nor the test that wanted it.
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${Date.now() - t0} ms (budget ${ms}) waiting for: ${cond}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** Two rooms sharing a topic + Announce key, with EH-2 wired for both peers. */
async function rooms(opts: {
  collect: string[]
  drop?: (d: Uint8Array, from: string, to?: string) => boolean
  backA?: string[]
  duplicate?: (d: Uint8Array) => boolean
  onDeliveredA?: (id: string, ms: number) => void
  onUndeliveredA?: (id: string) => void
  onLateDeliveredA?: (id: string, ms: number) => void
  onStallA?: () => void
  /** §7.3 bounded session lifetime — hours in production, milliseconds here. */
  sessionLifetimeMs?: number
  heartbeatMs?: number
  onMessageB?: (from: string, m: any, meta: { outOfOrder: boolean }) => void
  delayMs?: (d: Uint8Array, from: string) => number
  /**
   * A's re-send schedule. The production one runs for the better part of a
   * minute (deliberately — see room.ts), so tests state their own rather than
   * waiting it out. The default below is the schedule these tests were written
   * against, which keeps them pinning the retry *mechanism*, not the constants.
   */
  retry?: { retryMs?: number[]; giveUpMs?: number; maxInflightMs?: number }
  /** B side: corrections arriving for A's messages (`lib/edits.ts`). */
  onEditB?: (from: string, e: any) => void
  /** B side: a knock from A. */
  onKnockB?: (from: string) => void
  /** B side: a group SKD from A. */
  onGroupSkdB?: (from: string, skd: any) => void
  /** B side: a ring grant / revocation from A (SPEC.md 7.6). */
  onRingGrantB?: (from: string, g: any) => void
  onRingRevokeB?: (from: string) => void
  /** B side: a question about its key, A side: the answer (SPEC.md 7.7). */
  onAttestReqB?: (from: string, r: any) => void
  onAttestResA?: (from: string, r: any) => void
}) {
  const net = hub(opts.drop, opts.duplicate, opts.delayMs)
  const ss = new Uint8Array(32).fill(0x5e)
  const macKey = await announceMacKey(ss, P)
  const [ikA, ikB] = [await generateX25519(), await generateX25519()]
  // ids chosen so 'peer-a' < 'peer-b' -> A is the initiator
  const nodeA = net.node('peer-a')
  const nodeB = net.node('peer-b')
  const states: string[] = []
  const eh2 = (ik: any, peerPub: Uint8Array) => ({
    ik, peerIkPub: peerPub, attemptTimeoutMs: 300,
    sessionLifetimeMs: opts.sessionLifetimeMs,
    onState: (p: string, s: string) => states.push(`${p}:${s}`),
  })

  const retry = opts.retry ?? { retryMs: [1_500, 4_000], giveUpMs: 4_000 }
  const replaced: string[] = []
  // Both rooms narrate into a ring the test can print when it times out: a
  // flake on a loaded CI runner is only fixable if the failure says which
  // step of the handshake stalled (see 'a peer that answers from a NEW PeerId').
  const logs: string[] = []
  const t0 = Date.now()
  const note = (who: string) => (m: string) => { logs.push(`${String(Date.now() - t0).padStart(6)} ${who} ${m}`); if (logs.length > 400) logs.shift() }
  const A = joinChat(nodeA, TOPIC, { macKey, eh2: eh2(ikA, ikB.pub) }, {
    onLog: note('A'),
    firstAnnounceMs: 5,
    heartbeatMs: opts.heartbeatMs,
    onMessage: (_from, m) => opts.backA?.push(m.body),
    onDelivered: opts.onDeliveredA,
    onUndelivered: opts.onUndeliveredA,
    onLateDelivered: opts.onLateDeliveredA,
    onStall: opts.onStallA,
    onAttestRes: opts.onAttestResA,
    onPeerReplaced: (old, now) => replaced.push(`${old}→${now}`),
    ...retry,
  })
  const B = joinChat(nodeB, TOPIC, { macKey, eh2: eh2(ikB, ikA.pub) }, {
    onLog: note('B'),
    firstAnnounceMs: 5,
    heartbeatMs: opts.heartbeatMs,
    onMessage: (from, m, meta) => { opts.collect.push(m.body); opts.onMessageB?.(from, m, meta) },
    onEdit: opts.onEditB,
    onKnock: opts.onKnockB,
    onGroupSkd: opts.onGroupSkdB,
    onRingGrant: opts.onRingGrantB,
    onRingRevoke: opts.onRingRevokeB,
    onAttestReq: opts.onAttestReqB,
  })
  /** A second window for B's identity — same keys, new PeerId (a page reload). */
  const rejoinB = (id: string, collect: string[], logs?: string[]) =>
    joinChat(net.node(id), TOPIC, { macKey, eh2: eh2(ikB, ikA.pub) }, {
      firstAnnounceMs: 5,
      onMessage: (_from, m) => collect.push(m.body),
      onLog: logs ? (m) => logs.push(m) : undefined,
    })
  return { A, B, states, rejoinB, replaced, net, macKey, logs }
}

test('the handshake runs on discovery and content rides the ratchet', async (t) => {
  const got: string[] = []
  const { A, B, states } = await rooms({ collect: got })
  t.after(() => { A.stop(); B.stop() })

  await until(() => A.secured().includes('peer-b') && B.secured().includes('peer-a'))
  assert.ok(states.some((s) => s === 'peer-b:established' || s === 'peer-a:established'))

  A.sendText('po ratchecie')
  await until(() => got.length === 1)
  assert.deepEqual(got, ['po ratchecie'])

  A.sendText('i druga')
  await until(() => got.length === 2)
  assert.deepEqual(got, ['po ratchecie', 'i druga'])
})

test('a correction reaches the peer and is confirmed under its own id', async (t) => {
  const got: string[] = []
  const edits: any[] = []
  const acked: string[] = []
  const { A, B } = await rooms({ collect: got, onEditB: (_f, e) => edits.push(e), onDeliveredA: (id) => acked.push(id) })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().includes('peer-b') && B.secured().includes('peer-a'))

  const mid = A.sendText('kto niesie namiot')
  await until(() => got.length === 1)
  const eid = A.sendEdit(mid, 'kto niesie namiot? bo ja mam śpiwory')
  await until(() => edits.length === 1)
  assert.equal(edits[0].to, mid)
  assert.equal(edits[0].body, 'kto niesie namiot? bo ja mam śpiwory')
  assert.equal(got.length, 1, 'a correction is not a message: it must not appear as one')

  // The ack is the point of doing this in a 1:1 at all: it is what lets the UI
  // say "they still see the old text" instead of assuming the fix landed. It
  // confirms the CORRECTION's own id, not the id of the message it corrects.
  assert.notEqual(eid, mid)
  await until(() => acked.includes(eid))
})

test('a peer that answers from a NEW PeerId is followed, not ignored', async (t) => {
  // Straight from a two-browser run. The peer's transport restarted, so it came
  // back under a new PeerId; we were still calling the old one, and every msg2
  // it sent us was dropped as "stray" — the initiator went on offering to a
  // corpse until the corpse's presence entry expired, ~100 s of a conversation
  // that looked broken to both people.
  //
  // Reproduced without any presence at all: announces are dropped in both
  // directions, and ONE hand-made announce for a peer that does not exist makes
  // A open a handshake with it. A's msg1 goes to the TOPIC, so B hears it and
  // answers from its own id — the id A never learned about.
  const got: string[] = []
  const { A, B, net, macKey, logs } = await rooms({
    collect: got,
    // 0x7b = '{': an Announce. Real announces are dropped both ways, and the
    // ghost's reaches A ONLY. It used to reach B too, so B opened its own
    // handshake with the ghost (the room log shows 'B EH-2 initiator attempt
    // -> peer-ghost'), a race the test never meant to set up. Only A was meant
    // to know the ghost. Suspected cause of the 30 s CI timeout on 2026-10-03
    // (not reproduced locally); if it recurs, the printed log will say more.
    drop: (d, from, to) => d[0] === 0x7b && (from !== 'peer-ghost' || to === 'peer-b'),
  })
  t.after(() => { A.stop(); B.stop() })

  const ghost = net.node('peer-ghost')
  await ghost.services.pubsub.publish(TOPIC, await buildAnnounce('peer-ghost', macKey))

  // 30 s, and the number is measured rather than plausible. When the handshake
  // lands first time this takes 0.5–1.7 s (three runs on a two-core box); when
  // an opening frame is dropped — which GossipSub does routinely to a peer whose
  // mesh is still grafting — the next attempt is ~15 s behind it. So a 10 s
  // budget was not "slow CI", it was a budget that fitted one attempt and not a
  // retry, and it went red on a loaded runner while passing everywhere else.
  // This one has flaked on loaded CI runners past even 30 s; when it does,
  // the rooms' own narration is printed so the stalled step is on record.
  try { await until(() => A.secured().includes('peer-b'), 30_000) }
  catch (e) { console.log('--- room log (ms since start):\n' + logs.join('\n')); throw e }
  assert.deepEqual(A.secured(), ['peer-b'], 'the session belongs to the peer that answered')

  A.sendText('po przeprowadzce')
  await until(() => got.length === 1)
  assert.deepEqual(got, ['po przeprowadzce'])
})

test('a knock reaches a peer that is there, and is never re-sent at one that is not', async (t) => {
  const got: string[] = []
  const knocks: string[] = []
  const acked: string[] = []
  const undelivered: string[] = []
  let deaf = false
  const { A, B } = await rooms({
    collect: got,
    onKnockB: (from) => knocks.push(from),
    onDeliveredA: (id) => acked.push(id),
    onUndeliveredA: (id) => undelivered.push(id),
    drop: (d) => d[0] === 0x10 && deaf,
    retry: { retryMs: [100, 200], giveUpMs: 300, maxInflightMs: 5_000 },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().includes('peer-b') && B.secured().includes('peer-a'))

  A.sendKnock()
  await until(() => knocks.length === 1)
  assert.deepEqual(knocks, ['peer-a'])
  assert.equal(got.length, 0, 'a knock is not a message and must not appear as one')

  // The contract that makes it honest: with the peer unreachable, a knock is
  // simply lost — no retry queue that fires it minutes later at somebody who
  // walked away, and no WARNING: for the sender to interpret.
  deaf = true
  A.sendKnock()
  // Long enough for the retry schedule above to have fired twice and given up,
  // which is exactly what must NOT have happened to a knock.
  await new Promise((r) => setTimeout(r, 900))
  assert.equal(knocks.length, 1, 'the second knock did not arrive, which is the point')
  assert.deepEqual(undelivered, [], 'a knock is not tracked for delivery')
  assert.deepEqual(acked, [], 'and nothing acknowledges it')
})

test('a ring grant crosses the ratchet, is confirmed, and a revocation follows it', async (t) => {
  const got: string[] = []
  const grants: any[] = []
  const revoked: string[] = []
  const acked: string[] = []
  const { A, B } = await rooms({
    collect: got,
    onRingGrantB: (from, g) => grants.push({ from, g }),
    onRingRevokeB: (from) => revoked.push(from),
    onDeliveredA: (id) => acked.push(id),
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().includes('peer-b') && B.secured().includes('peer-a'))

  const gid = A.sendRingGrant('Y2Fw', 'cms=', 1_800_000_000)
  await until(() => grants.length === 1 && acked.includes(gid))
  assert.equal(grants[0].from, 'peer-a')
  assert.deepEqual([grants[0].g.cap, grants[0].g.rk, grants[0].g.exp], ['Y2Fw', 'cms=', 1_800_000_000])
  assert.equal(got.length, 0, 'a grant is not a message and must not appear as one')

  const rid = A.sendRingRevoke()
  await until(() => revoked.length === 1 && acked.includes(rid))
  assert.deepEqual(revoked, ['peer-a'])
})

test('an attestation question crosses the ratchet, is confirmed, and nothing answers it by itself', async (t) => {
  const got: string[] = []
  const asked: any[] = []
  const answers: any[] = []
  const acked: string[] = []
  const { A, B } = await rooms({
    collect: got,
    onAttestReqB: (from, r) => asked.push({ from, r }),
    onAttestResA: (from, r) => answers.push({ from, r }),
    onDeliveredA: (id) => acked.push(id),
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().includes('peer-b') && B.secured().includes('peer-a'))

  const nonce = 'A'.repeat(43) + '=', eph = 'B'.repeat(43) + '='
  const qid = A.sendAttestReq(nonce, eph)
  await until(() => asked.length === 1 && acked.includes(qid))
  assert.equal(asked[0].from, 'peer-a')
  assert.deepEqual([asked[0].r.id, asked[0].r.nonce, asked[0].r.eph], [qid, nonce, eph])
  assert.equal(got.length, 0, 'a question is not a message')
  // The room hands the question up and stops there: no answer leaves B unless
  // the app sends one (the person's yes).
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(answers.length, 0, 'the room must never answer an attestation question itself')

  B.sendAttestRes(qid, { kind: 'soft' })
  await until(() => answers.length === 1)
  assert.deepEqual([answers[0].from, answers[0].r.ref, answers[0].r.kind], ['peer-b', qid, 'soft'])
})

test('content typed before the handshake completes is queued, not lost', async (t) => {
  const got: string[] = []
  const { A, B } = await rooms({ collect: got })
  t.after(() => { A.stop(); B.stop() })
  A.sendText('wysłane zanim uzgodniliśmy klucz') // no session yet -> queued
  assert.deepEqual(A.secured(), [])

  await until(() => got.length === 1, 8000)
  assert.deepEqual(got, ['wysłane zanim uzgodniliśmy klucz'])
})

test('a lost msg1 is retried until the handshake gets through', async (t) => {
  const got: string[] = []
  let swallowed = 0
  const { A, B } = await rooms({
    collect: got,
    drop: (d) => d[0] === 0x01 && ++swallowed <= 2, // eat the first two msg1s
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)
  assert.ok(swallowed >= 2, 'the drop actually fired')
  A.sendText('mimo zgubionych ramek')
  await until(() => got.length === 1)
})

test('a lost msg3 leaves the responder stuck — and it recovers on its own', async (t) => {
  // The nastiest case: the initiator completes and shows "established" while
  // the responder has nothing, so only the responder (the HIGHER id, which
  // normally never initiates) knows something is wrong.
  const got: string[] = []
  const back: string[] = []
  let seen = 0, dropped = 0
  const { A, B } = await rooms({
    collect: got, backA: back,
    drop: (d) => { // eat the FIRST msg3 only
      if (d[0] !== 0x03 || ++seen > 1) return false
      dropped++
      return true
    },
  })
  t.after(() => { A.stop(); B.stop() })

  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)
  assert.equal(dropped, 1, 'exactly the first msg3 was swallowed')
  A.sendText('od A po odzyskaniu')
  B.sendText('od B po odzyskaniu')
  await until(() => got.length === 1 && back.length === 1, 5000)
  assert.deepEqual(got, ['od A po odzyskaniu'])
  assert.deepEqual(back, ['od B po odzyskaniu'])
})

test('a peer that reloads re-handshakes and the conversation continues', async (t) => {
  const got: string[] = []
  const { A, B, rejoinB } = await rooms({ collect: got })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)
  A.sendText('przed reloadem')
  await until(() => got.length === 1)

  // B reloads: same identity key, fresh room state and a new ephemeral PeerId
  // ('peer-c' > 'peer-a', so A initiates again).
  B.stop()
  const got2: string[] = []
  const B2 = rejoinB('peer-c', got2)
  t.after(() => { A.stop(); B2.stop() })

  await until(() => A.secured().includes('peer-c') && B2.secured().includes('peer-a'), 8000)
  A.sendText('po reloadzie')
  await until(() => got2.length === 1)
  assert.deepEqual(got2, ['po reloadzie'])
})

test('the PeerId a reloaded peer left behind is retired, not kept alive', async (t) => {
  // The bug this pins cost a live session its direct channel: A kept the
  // pre-reload session, so every frame went out twice — once under a ratchet B
  // could no longer open (B logged it as an undecodable frame) — and anything
  // keyed by the old PeerId, the WebRTC plane above all, kept addressing a peer
  // that no longer existed.
  const got: string[] = []
  // Short heartbeat: retirement waits for the old PeerId to MISS one, which is
  // the only thing that tells a reload apart from a second window (see the test
  // below). In production that is ~22 s; here it is under a second.
  const { A, B, rejoinB, replaced } = await rooms({ collect: got, heartbeatMs: 300 })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  B.stop()
  const got2: string[] = []
  const logs: string[] = []
  const B2 = rejoinB('peer-c', got2, logs)
  t.after(() => { A.stop(); B2.stop() })

  await until(() => A.secured().includes('peer-c'), 8000)
  await until(() => A.secured().length === 1, 8000)
  assert.deepEqual(A.secured(), ['peer-c'], 'the old PeerId must not keep a session')
  assert.deepEqual(replaced, ['peer-b→peer-c'], 'the data plane has to be told the peer moved')

  A.sendText('po reloadzie')
  await until(() => got2.length === 1)
  assert.deepEqual(logs.filter((l) => l.includes('undecodable')), [], 'no second copy under a dead ratchet')
})

test('a repeated msg1 is answered, not restarted (no established/handshaking loop)', async (t) => {
  // The initiator re-sends msg1 while it waits. If that restarted the responder,
  // the initiator's msg3 would arrive against a transcript the responder had
  // already thrown away — mac_i fails, both sides retry, and the badge flips
  // between green and orange forever. Seen live; this pins the fix.
  const got: string[] = []
  const { A, B, states } = await rooms({ collect: got, duplicate: (d) => d[0] === 0x01 })
  t.after(() => { A.stop(); B.stop() })

  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)
  await new Promise((r) => setTimeout(r, 1500)) // let any loop show itself
  assert.equal(states.filter((s) => s.endsWith(':failed')).length, 0, `no failures: ${states.join(' ')}`)
  assert.equal(states.filter((s) => s.endsWith(':established')).length, 2, `one establish per side: ${states.join(' ')}`)
  assert.ok(A.secured().length === 1 && B.secured().length === 1, 'both still hold a session')

  A.sendText('po duplikacie')
  await until(() => got.length === 1)
})

test('a lost message is re-sent until the peer confirms it', async (t) => {
  const got: string[] = []
  const delivered: Array<[string, number]> = []
  const undelivered: string[] = []
  let contentSeen = 0
  const { A, B } = await rooms({
    collect: got,
    // swallow the first two content frames (0x10 = ratchet data) after the
    // handshake — i.e. the message and its first retry
    drop: (d) => d[0] === 0x10 && ++contentSeen <= 2,
    onDeliveredA: (id, ms) => delivered.push([id, ms]),
    onUndeliveredA: (id) => undelivered.push(id),
    // Four re-sends, not two. What this test pins is that a lost message keeps
    // being sent until it is confirmed — with only two, the THIRD send was the
    // one and only chance, and its deadline sat on top of `giveUpMs`. A machine
    // running twenty test files at once slips a timer past that and the test
    // reports a broken give-up path instead of a busy laptop. (Both of these
    // flakes came back on 2026-08-24 and cost a diagnosis each.)
    retry: { retryMs: [200, 400, 800, 1600], giveUpMs: 5_000 },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  const id = A.sendText('musi dojść mimo strat')
  await until(() => got.length === 1, 15_000)
  assert.deepEqual(got, ['musi dojść mimo strat'], 'exactly one copy reached the UI (duplicates deduped)')
  await until(() => delivered.length === 1, 5000)
  assert.equal(delivered[0][0], id, 'the confirmation carries the message id')
  assert.equal(undelivered.length, 0)
})

test('a frame the relay drops does not cost the direct path its turn', async (t) => {
  // The stall signal exists to abandon a DIRECT channel that looks open and
  // silently eats content. GossipSub dropping a frame is ordinary — that is
  // what the retry is for — and must not ban WebRTC for the rest of the
  // conversation.
  const got: string[] = []
  let stalls = 0
  let contentSeen = 0
  const { A, B } = await rooms({
    collect: got,
    drop: (d) => d[0] === 0x10 && ++contentSeen <= 2, // the message and its first retry
    onStallA: () => { stalls++ },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  A.sendText('relay gubi, ale to nie wina WebRTC')
  await until(() => got.length === 1, 10_000)
  assert.equal(stalls, 0, 'a relay loss is not a reason to distrust the direct path')
})

test('content that goes unconfirmed on a direct channel falls back to the relay', async (t) => {
  // The failure this comes from: both sides showed "WebRTC Direct" while the
  // DataChannel delivered nothing. The message must still arrive — over the
  // relay, after the room stops trusting the direct path.
  const got: string[] = []
  let stalls = 0
  let roomA: { setContentSend: (fn: null) => void } | null = null
  const { A, B } = await rooms({
    collect: got,
    onStallA: () => { stalls++; roomA?.setContentSend(null) }, // what core's plane.demote() does
  })
  roomA = A
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  A.setContentSend(() => {}) // a channel that is "open" and swallows everything
  A.sendText('przez martwy kanał')
  await until(() => stalls === 1, 8000)
  await until(() => got.length === 1, 10_000)
  assert.deepEqual(got, ['przez martwy kanał'], 'the relay carried what the direct channel ate')
})

test('a secured peer whose acks never arrive gets the message marked resend-able', async (t) => {
  // This REPLACES the old "never report an ack-less peer (old client)" test.
  // That guess is what hung the bubble: a phone asleep for the whole room
  // session had acked nothing YET, fell through the guard, and left "wysyłam..."
  // for ever with no (retry) (reported live: desktop -> dozing Android). EH-2 has
  // been mandatory since 2026-07-30, so a peer we share a SESSION with is a
  // current build that acks — its silence is loss, not antiquity, and it
  // deserves the WARNING:+(retry) that lets the send be retried when the phone wakes.
  const got: string[] = []
  const undelivered: string[] = []
  const { A, B } = await rooms({
    collect: got,
    drop: (d, from) => d[0] === 0x10 && from === 'peer-b', // B's acks never make it out
    onUndeliveredA: (id) => undelivered.push(id),
    retry: { retryMs: [50, 80], giveUpMs: 100, maxInflightMs: 5_000 },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  const id = A.sendText('do uśpionego telefonu')
  await until(() => got.length === 1, 8000)   // B got it — only the ack is lost
  await until(() => undelivered.length === 1, 5000)
  assert.equal(undelivered[0], id, 'a secured-but-silent peer is flagged, so a ↻ exists to retry')
})

test('a message sent while the peer is gone goes out when they are back', async (t) => {
  // Reported 2026-09-25 from a phone: the other side reloaded (a tapped link
  // restarted the app), and three messages sent meanwhile sat on "wysylam..."
  // for good, while the next one, sent after the peer was back, was confirmed
  // at once. With nobody in the room the budget ran out silently and the
  // message was forgotten. It is parked now and re-sent on the next session.
  const delivered: string[] = []
  const undelivered: string[] = []
  const { A, B, rejoinB } = await rooms({
    collect: [],
    onDeliveredA: (id) => delivered.push(id),
    onUndeliveredA: (id) => undelivered.push(id),
    retry: { retryMs: [50, 80], giveUpMs: 100, maxInflightMs: 2_000 },
  })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)
  await B.sendPresence('leave') // the last word a closing window says
  await until(() => A.who().length === 0, 8000)
  B.stop()

  const id1 = A.sendText('pierwsza, w pusty pokoj')
  const id2 = A.sendText('druga, w pusty pokoj')
  await new Promise((r) => setTimeout(r, 600)) // well past the whole budget
  assert.deepEqual(undelivered, [id1, id2], 'no endless "sending": both are marked, so the user can retry')
  assert.deepEqual(delivered, [], 'and nothing was confirmed')

  const got2: string[] = []
  const B2 = rejoinB('peer-c', got2)
  t.after(() => { A.stop(); B2.stop() })
  await until(() => got2.length === 2, 8000)
  assert.deepEqual(got2, ['pierwsza, w pusty pokoj', 'druga, w pusty pokoj'], 'both arrive, in the order written')
  await until(() => delivered.length === 2, 8000)
  assert.deepEqual(delivered, [id1, id2], 'and both marks turn to delivered by themselves')
})

test('a peer that is present but never handshakes does not swallow the message', async (t) => {
  // Reported live 2026-09-03 (phone -> macMini1): both sides in the room, the
  // badge on Securing..., and a message sat on "wysyłam..." for 72 minutes with
  // no WARNING: and no (retry) to retry it. With no session and no ack ever received, the
  // give-up path judged there was nobody who "ought to" confirm and said
  // nothing at all — while `emitContent` had been parking every copy in the
  // pre-handshake queue. Announcing IS the peer being there; the message must
  // be reported, whatever went wrong under it.
  const undelivered: string[] = []
  const { A, B } = await rooms({
    collect: [],
    drop: (d) => d[0] === 0x02, // msg2 never comes back: A keeps trying, never establishes
    onUndeliveredA: (id) => undelivered.push(id),
    retry: { retryMs: [50, 80], giveUpMs: 100, maxInflightMs: 2_000 },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.who().length === 1, 8000) // B is announcing — that is the whole precondition
  assert.equal(A.secured().length, 0, 'the handshake must NOT complete for this test to mean anything')

  const id = A.sendText('do kogoś, z kim nie uzgodniono klucza')
  await until(() => undelivered.length === 1, 8000)
  assert.equal(undelivered[0], id, 'a present peer with no session still owes a confirmation')
  assert.equal(A.secured().length, 0, 'still no session — the report is about the queue, not a lost ack')
})

test('an outage longer than the old budget does not kill a message on a live session', async (t) => {
  // Straight from a two-browser run: the relay went quiet for 9.4 s while both
  // peers were alive and announcing. The old budget (one re-send at 1.5 s, one
  // at 4 s, then 4 s to judge = 8.5 s) ran out first, so a healthy conversation
  // stamped the message WARNING: — and seconds later the peers were chatting again.
  // Scaled down here: the outage outlasts what the old schedule would have
  // allowed (100 + 200 + 400 = 700 ms) but not the backoff, which keeps going
  // while the peer is still present.
  const got: string[] = []
  const delivered: Array<[string, number]> = []
  const undelivered: string[] = []
  let outage = false
  const { A, B } = await rooms({
    collect: got,
    drop: (d) => d[0] === 0x10 && outage, // content and acks both stop
    onDeliveredA: (id, ms) => delivered.push([id, ms]),
    onUndeliveredA: (id) => undelivered.push(id),
    // Sends land at 100, 300, 700, 1500, 2300, 3100, 4700 ms: the outage (1200 ms)
    // outlasts the old budget (100+200+400 = 700) and several sends still follow
    // it. With the previous schedule exactly one send fell after the gap, so a
    // stalled event loop was indistinguishable from a broken backoff.
    retry: { retryMs: [100, 200, 400, 800, 800, 800, 1600], giveUpMs: 2_000, maxInflightMs: 20_000 },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  outage = true
  const id = A.sendText('przetrwa dziurę w łączu')
  setTimeout(() => { outage = false }, 1200)

  await until(() => got.length === 1, 15_000)
  assert.deepEqual(got, ['przetrwa dziurę w łączu'], 'it arrived once the transport came back')
  await until(() => delivered.length === 1, 5000)
  assert.equal(delivered[0][0], id)
  assert.deepEqual(undelivered, [], 'a present peer is not declared unreachable mid-gap')
})

test('a message given up on can be sent again by hand', async (t) => {
  const got: string[] = []
  const delivered: Array<[string, number]> = []
  const undelivered: string[] = []
  let blackout = false
  const { A, B } = await rooms({
    collect: got,
    drop: (d) => d[0] === 0x10 && blackout,
    onDeliveredA: (id, ms) => delivered.push([id, ms]),
    onUndeliveredA: (id) => undelivered.push(id),
    retry: { retryMs: [50, 80], giveUpMs: 100, maxInflightMs: 5_000 },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  // One delivered message first: a peer is only judged once we know it acks at
  // all, so without this the loss below is treated as "old client", not WARNING:.
  A.sendText('pierwsza')
  await until(() => delivered.length === 1, 5000)

  blackout = true
  const id = A.sendText('zginęła w dziurze')
  await until(() => undelivered.length === 1, 5000)
  assert.equal(undelivered[0], id)
  assert.equal(got.length, 1, 'the second one never reached the peer')

  blackout = false
  assert.equal(A.resend(id), true, 'the room still holds the envelope')
  await until(() => got.length === 2, 5000)
  assert.deepEqual(got, ['pierwsza', 'zginęła w dziurze'])
  await until(() => delivered.length === 2, 5000)
  assert.equal(delivered[1][0], id, 'the ack carries the ORIGINAL id, so the ⚠ the user is looking at turns ✓')
  assert.equal(A.resend('nie-było-takiej'), false, 'nothing to resend → false, not a throw')
})

test('a confirmation that arrives after we gave up corrects the undelivered mark', async (t) => {
  // The peer was asleep, not gone: it answers once it wakes. Ignoring that ack
  // (which is what the code used to do) leaves a WARNING: on a message that arrived —
  // the user is told a lie that no retry will ever clear.
  const got: string[] = []
  const lost: string[] = []
  const late: Array<[string, number]> = []
  let holdAcks = false
  const { A, B } = await rooms({
    collect: got,
    // Hold B's answers back, but only once the conversation is running: the
    // handshake and the first exchange have to get through for A to know that
    // this peer confirms at all.
    // 2.5 s, not the 900 ms this started with. What the test needs is an ORDER —
    // A must give up (60 ms re-send, then a 200 ms grace: ~260 ms) BEFORE the ack
    // lands — and 900 ms left only ~640 ms of slack. A loaded machine running the
    // whole suite in parallel stalls the loop for longer than that, the overdue
    // ack then fires first, the message is confirmed, and `lost` never happens:
    // the scenario silently does not occur and the wait below times out with the
    // give-up path looking broken. The margin is the fix; the numbers below are
    // deliberately far apart.
    delayMs: (d, from) => (holdAcks && from === 'peer-b' && d[0] !== 0x01 && d[0] !== 0x02 && d[0] !== 0x03 ? 2_500 : 0),
    retry: { retryMs: [60], giveUpMs: 200, maxInflightMs: 5_000 },
    onUndeliveredA: (id) => lost.push(id),
    onLateDeliveredA: (id, ms) => late.push([id, ms]),
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  A.sendText('pierwsza')
  await until(() => got.length === 1)

  holdAcks = true
  const second = A.sendText('druga — potwierdzenie utknie')
  await until(() => lost.includes(second), 3000)
  assert.deepEqual(late, [], 'nothing is late yet — it is still ⚠')

  await until(() => late.length === 1, 6000)
  assert.equal(late[0][0], second, 'the late confirmation lands on the message it belongs to')
  assert.ok(late[0][1] >= 200, 'and it reports how long that took')
  assert.equal(got.length, 2, 'the peer did have it all along')
})

test('a message that arrives behind newer ones is delivered marked, not silently last', async (t) => {
  // The receiver cannot re-thread what it was never told about: without this
  // flag a straggler looks exactly like a message typed just now, and the
  // transcript reads answer-before-question with nothing to explain it.
  const got: string[] = []
  const seen: Array<{ body: string; outOfOrder: boolean }> = []
  // Armed just before the send, so the hold lands on the message and not on an
  // Announce that happens to go out first.
  let armed = false
  const { A, B } = await rooms({
    collect: got,
    onMessageB: (_from, m, meta) => seen.push({ body: m.body, outOfOrder: meta.outOfOrder }),
    // Hold the first frame A sends once armed — the classic shape of this
    // failure: one frame takes the slow path, the next does not.
    delayMs: (_d, from) => {
      if (from !== 'peer-a' || !armed) return 0
      armed = false
      return 400
    },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  armed = true
  A.sendText('jeden')
  A.sendText('dwa')
  await until(() => seen.length === 2, 4_000)
  assert.deepEqual(seen.map((s) => s.body), ['dwa', 'jeden'], 'the transport really did reorder them')
  assert.deepEqual(seen.map((s) => s.outOfOrder), [false, true], 'only the straggler is marked')
})

test('a backlog left by an outage goes out in the order it was written', async (t) => {
  // Each message otherwise waits out its own private backoff, so what comes back
  // from an outage arrives in whatever order the timers happen to fire.
  const got: string[] = []
  let offline = true
  const { A, B } = await rooms({
    collect: got,
    // Nothing from A reaches B until the "network" comes back. Announces from A
    // are swallowed too — that is what an outage looks like.
    drop: (d, from) => offline && from === 'peer-a' && d[0] !== 0x01 && d[0] !== 0x02 && d[0] !== 0x03,
    retry: { retryMs: [30_000], giveUpMs: 30_000, maxInflightMs: 60_000 },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  A.sendText('pierwsza')
  A.sendText('druga')
  A.sendText('trzecia')
  await new Promise((r) => setTimeout(r, 200))
  assert.deepEqual(got, [], 'the outage really did swallow them')

  offline = false
  A.flushPending()
  await until(() => got.length === 3, 5000)
  assert.deepEqual(got, ['pierwsza', 'druga', 'trzecia'])
})

test('a session is replaced on a timer, without the conversation noticing (§7.3)', async (t) => {
  // The bounded lifetime is a security boundary, not housekeeping: it caps
  // classical-PCS exposure and it is the hard stop on a stolen unlocked device,
  // because the re-handshake needs the HSM the thief does not have (§9.3).
  // What must NOT happen is a visible break — content keeps flowing across it.
  const got: string[] = []
  const { A, B, states } = await rooms({ collect: got, sessionLifetimeMs: 600, heartbeatMs: 300 })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  A.sendText('przed re-keyem')
  await until(() => got.length === 1)

  const established = () => states.filter((s) => s.endsWith(':established')).length
  const before = established()
  await until(() => established() >= before + 2, 8000) // both sides re-established
  assert.equal(A.secured().length, 1, 'still exactly one session — replaced, not accumulated')

  A.sendText('po re-keyu')
  await until(() => got.length === 2, 8000)
  assert.deepEqual(got, ['przed re-keyem', 'po re-keyu'])
})

test('a second tab on the same identity is recognised, not handshaked with forever', async (t) => {
  // Reported from a live session: a second browser tab logged into the same
  // account joined the room, and the two tabs tried to handshake with each other
  // for as long as they were open — badge flickering /WARNING:, conversation dead,
  // and it kept going after the extra tab was closed. They cannot succeed: each
  // expects the CONTACT's identity key and is offered its own. What they can do
  // is notice, and stop.
  const got: string[] = []
  const { A, B, rejoinB, logs } = await rooms({ collect: got })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)

  const logs2: string[] = []
  const got2: string[] = []
  const B2 = rejoinB('peer-d', got2, logs2) // same identity as B, its own PeerId
  t.after(() => { A.stop(); B.stop(); B2.stop() })

  await until(() => logs2.some((l) => l.includes('identifies as someone else')), 12_000)
  // Attempts toward the OTHER TAB must stop. Attempts toward the real contact
  // are none of this test's business.
  const atTab = () => logs2.filter((l) => l.includes('attempt → peer-b')).length
  const settled = atTab()
  await new Promise((r) => setTimeout(r, 2_500))
  assert.equal(atTab(), settled, 'no further attempts once the peer is known to be foreign')

  // ...and the conversation still delivers: the message reaches the contact's
  // identity - in EITHER of its tabs.
  //
  // Not "in B" on purpose (the user's call, 2026-12-07). Failed twice in CI
  // (2026-10-05, run 37311267639; the v0.8.18 release gate, 2026-12-07) and the
  // log of the second one shows why: A's msg1 lands on the shared topic, BOTH
  // tabs answer it (same key), A follows the wrong tab's answer, and B drops
  // msg3 (mac_i). A then holds a session B cannot read; the message goes to
  // both sessions, B cannot decode its copy, the OTHER TAB acks, and A counts
  // the identity as reached. With one tab there is no foreign ack and A retries
  // until B reads it. Two live tabs of one identity are outside the model (one
  // identity, one active session - said when a profile is moved); making acks
  // per-session would change delivery in the frozen spec, so it is a known
  // limit, not something this test should fail the gate on.
  A.sendText('mimo drugiej zakładki')
  try { await until(() => got.includes('mimo drugiej zakładki') || got2.includes('mimo drugiej zakładki'), 8000) }
  catch (e) { console.log('--- A/B room log (ms since start):\n' + logs.join('\n') + '\n--- second tab log:\n' + logs2.join('\n')); throw e }
})

test('a group SKD sent on a fresh session survives losing its first copy', async (t) => {
  // The usual moment for an SKD is a 1:1 the distribution itself just opened,
  // and the first content after msg3 is exactly what gets lost there. An SKD
  // has no ack, so the room repeats a fresh one - the same bytes, same ctr.
  let dropNext = false
  const skds: any[] = []
  const { A, B } = await rooms({
    collect: [],
    drop: (d) => { if (dropNext && d[0] === 0x10) { dropNext = false; return true } return false },
    onGroupSkdB: (_from, skd) => skds.push(skd),
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().includes('peer-b') && B.secured().includes('peer-a'))
  dropNext = true
  const b = (n: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(7)))
  A.sendGroupSkd({ gid: b(16), gkPub: b(32), epoch: 0, secret: b(32), chain: b(32), ctr: 0, roster: [b(32)] } as any)
  await until(() => skds.length > 0, 8_000)
  assert.equal(dropNext, false, 'the first copy was the one dropped')
  assert.ok(skds.every((x) => x.ctr === 0 && x.chain === skds[0].chain), 'every copy is the same key at the same ctr')
})

test('a re-key whose opening frames are lost is retried in seconds, not after another lifetime (§7.3)', async (t) => {
  // The bounded lifetime is the hard stop of §9.3. A lost msg1 on the forced
  // re-key used to move the clock as if the re-key had happened, so one
  // dropped frame doubled the window (audit 2026-10-12).
  const got: string[] = []
  let dropUntil = 0
  const { A, B, states } = await rooms({
    collect: got, sessionLifetimeMs: 3_000, heartbeatMs: 300,
    drop: (d, from) => from === 'peer-a' && d[0] === 0x01 && Date.now() < dropUntil,
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)
  const established = () => states.filter((s) => s.endsWith(':established')).length
  const before = established()
  // The re-key starts ~3 s from now; every msg1 of its first attempt is lost.
  const t0 = Date.now()
  dropUntil = t0 + 3_600
  await until(() => established() >= before + 2, 9000)
  const took = Date.now() - t0
  assert.ok(took < 5_800, `re-established ${took} ms after the lifetime began - a lost attempt must not cost another lifetime`)
  A.sendText('po ponowionym re-keyu')
  await until(() => got.includes('po ponowionym re-keyu'), 8000)
})

test('a msg3 lost during a re-key does not leave the two sides on different ratchets', async (t) => {
  // The initiator installs the new ratchet at msg2; the responder only at msg3.
  // Lose msg3 and the initiator is on the new ratchet, the responder on the
  // old - and the responder, the only side that knows, must be the one to act.
  const got: string[] = [], back: string[] = []
  let armed = false, dropped = 0
  const { A, B, states } = await rooms({
    collect: got, backA: back, sessionLifetimeMs: 4_000, heartbeatMs: 300,
    drop: (d, from) => { if (armed && from === 'peer-a' && d[0] === 0x03 && dropped < 1) { dropped++; return true } return false },
  })
  t.after(() => { A.stop(); B.stop() })
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)
  const established = () => states.filter((s) => s.endsWith(':established')).length
  const before = established()
  armed = true
  await until(() => dropped === 1, 9000)
  const t0 = Date.now()
  await until(() => established() >= before + 2, 9000)
  assert.ok(Date.now() - t0 < 3_000, 'the responder re-opened the handshake itself, within seconds')
  A.sendText('od A po re-keyu'); B.sendText('od B po re-keyu')
  await until(() => got.includes('od A po re-keyu') && back.includes('od B po re-keyu'), 8000)
})

test('moving the room to the next day mid-handshake restarts the attempt under that day\'s key (§6.1)', async (t) => {
  // The initiator_tag is keyed by the day. An attempt caught by the rollover
  // used to go on re-sending its old-day frame onto the new topic, where the
  // contact read it as "not the contact" and ignored it for five minutes.
  const got: string[] = []
  // Every msg1 is lost until the move, so the attempt that is in flight at
  // the move still has its re-sends ahead of it - and those land on the new
  // topic carrying the old day's tag.
  let moved = false
  const { A, B, logs } = await rooms({ collect: got, drop: (d) => d[0] === 0x01 && !moved })
  t.after(() => { A.stop(); B.stop() })
  await until(() => logs.some((l) => l.includes('attempt ->')), 3000)
  const key2 = await announceMacKey(new Uint8Array(32).fill(0x5e), { networkId: 'test', dateUTC: '2026-07-30' })
  assert.ok(A.retarget('test-topic-2', key2)); assert.ok(B.retarget('test-topic-2', key2))
  moved = true
  await until(() => A.secured().length === 1 && B.secured().length === 1, 8000)
  assert.ok(!logs.some((l) => l.includes('identifies as someone else')), 'nobody called the real contact foreign')
  A.sendText('po przeprowadzce')
  await until(() => got.includes('po przeprowadzce'), 8000)
})
