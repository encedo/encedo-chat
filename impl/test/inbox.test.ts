/**
 * The inbox watch (`lib/inbox.ts`) — listening on a topic anybody may publish to.
 *
 * The happy path is one knock arriving. Everything else in here is about the
 * topic being PUBLIC: junk, repeats, floods, and somebody else's cover traffic
 * all arrive on it, and none of them may reach the caller.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { watchInbox, sendKnock, inviteKey, DECOY_EVERY_MS } from '../lib/inbox.ts'
import { kdf } from '../lib/wc.ts'
import type { Dh } from '../lib/x25519.ts'
import { sealKnock, decoyKnock, FRAME_LEN } from '../lib/knock.ts'
import { topicFromSecret, rotationOffsetSec } from '../lib/rendezvous.ts'
import { activeDatesForOffset } from '../lib/presence.ts'
import { generateX25519 } from '../lib/x25519.ts'
import { readFileSync } from 'node:fs'

const P = { networkId: 'test', dateUTC: '2026-09-15' }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A pubsub anybody can publish to, which is the situation being modelled. */
function hub() {
  const listeners: Array<(evt: any) => void> = []
  const published: Array<{ topic: string; data: Uint8Array }> = []
  const subscribed = new Set<string>()
  return {
    published, subscribed,
    /** Somebody out there publishes onto a topic. */
    deliver(topic: string, data: Uint8Array) {
      for (const h of [...listeners]) h({ detail: { topic, data, from: { toString: () => 'them' } } })
    },
    node: {
      services: {
        pubsub: {
          addEventListener: (_e: string, h: (evt: any) => void) => listeners.push(h),
          removeEventListener: (_e: string, h: (evt: any) => void) => {
            const i = listeners.indexOf(h); if (i >= 0) listeners.splice(i, 1)
          },
          subscribe: (t: string) => subscribed.add(t),
          unsubscribe: (t: string) => subscribed.delete(t),
          publish: async (topic: string, data: Uint8Array) => { published.push({ topic, data }) },
        },
      },
    },
  }
}

const secret = (fill = 9) => new Uint8Array(32).fill(fill)
/** The invite's own key as the watch derives it when no backend `deriveSelf`
 *  is given: over the identity's self-DH. What a link's `k` is. */
const keyOf = async (inbox: Uint8Array, j: Dh) => (await inviteKey(inbox, async (l, c, n) => kdf(l, await j.dh(j.pub), c, n))).pub
/** A clock the test drives, so nothing waits on wall time. */
const clock = (start = Date.UTC(2026, 8, 15, 12)) => { let t = start; return { now: () => t, add: (ms: number) => { t += ms } } }

/** The day the watch is really on, which the rotation offset decides - not P.dateUTC. */
async function currentDay(inbox: Uint8Array, at: number) {
  return activeDatesForOffset(at, (await rotationOffsetSec(inbox, P)) * 1000)[0]
}

async function opened(inbox: Uint8Array) {
  const h = hub()
  const j = await generateX25519()
  const got: any[] = []
  const c = clock()
  const w = watchInbox(h.node, inbox, j, P, {
    now: c.now, tickMs: 5, decoyEveryMs: 1_000, onKnock: (k) => got.push(k),
  })
  await sleep(40)
  // The topic comes from what the watch actually subscribed to. Recomputing it
  // here would duplicate the derivation and, as the first version of this file
  // proved, get the DAY wrong while looking right.
  const topic = [...h.subscribed][0]
  return { h, j, got, w, c, topic }
}

test('a knock arrives, opened, with the day it came in on', async () => {
  const inbox = secret()
  const { h, j, got, w, c, topic } = await opened(inbox)
  const src = await generateX25519()
  h.deliver(topic, await sealKnock(inbox, await keyOf(inbox, j), { ik: src.pub, name: 'Informator', note: 'mam materialy' }))
  await sleep(30)
  assert.equal(got.length, 1)
  assert.deepEqual([...got[0].ik], [...src.pub])
  assert.equal(got[0].name, 'Informator')
  // The day the watch is on, which the rotation offset decides - not P.dateUTC.
  assert.equal(got[0].dateUTC, await currentDay(inbox, c.now()))
  w.stop()
})

test('it subscribes to the topic the invite names, on the current day, and lets go on stop', async () => {
  const inbox = secret(3)
  const { h, w, c, topic } = await opened(inbox)
  assert.ok(topic, 'never subscribed to anything')
  const want = await topicFromSecret(inbox, { ...P, dateUTC: await currentDay(inbox, c.now()) })
  assert.equal(topic, want, 'subscribed to a topic this invite does not name')
  // And it is genuinely this secret's topic, not any secret's.
  const other = await topicFromSecret(secret(4), { ...P, dateUTC: await currentDay(secret(4), c.now()) })
  assert.notEqual(topic, other)
  w.stop()
  assert.ok(!h.subscribed.has(topic), 'still subscribed after stop')
})

test('junk on a public topic is dropped in silence', async () => {
  const inbox = secret()
  const { h, got, w, topic } = await opened(inbox)
  h.deliver(topic, new Uint8Array(0))
  h.deliver(topic, new Uint8Array(FRAME_LEN))                 // right size, opens to nothing
  h.deliver(topic, new Uint8Array(FRAME_LEN).fill(7))
  h.deliver(topic, new Uint8Array(12).fill(1))
  await sleep(30)
  assert.equal(got.length, 0)
  w.stop()
})

test('a knock for a DIFFERENT invite of the same Journalist does not surface', async () => {
  const mine = secret(1), theirs = secret(2)
  const { h, j, got, w, topic } = await opened(mine)
  const src = await generateX25519()
  // Sealed for another invite, delivered onto this one's topic.
  h.deliver(topic, await sealKnock(theirs, await keyOf(theirs, j), { ik: src.pub, name: 'X', note: '' }))
  await sleep(30)
  assert.equal(got.length, 0)
  w.stop()
})

test('cover traffic never reaches the caller', async () => {
  const inbox = secret()
  const { h, j, got, w, topic } = await opened(inbox)
  for (let i = 0; i < 5; i++) h.deliver(topic, await decoyKnock(inbox, await keyOf(inbox, j)))
  await sleep(30)
  assert.equal(got.length, 0, 'a decoy was surfaced as a knock')
  w.stop()
})

test('the same frame twice is one knock', async () => {
  const inbox = secret()
  const { h, j, got, w, topic } = await opened(inbox)
  const src = await generateX25519()
  const frame = await sealKnock(inbox, await keyOf(inbox, j), { ik: src.pub, name: 'Ala', note: '' })
  h.deliver(topic, frame)
  h.deliver(topic, frame)
  h.deliver(topic, frame)
  // Wait for the knock itself, not a fixed 30 ms: opening a sealed frame is real
  // crypto, and under a full parallel test run it sometimes took longer, so the
  // check ran before the FIRST copy had landed and read 0 (the release gate of
  // v0.8.18 failed on it). Then give the duplicates the same time to (not) land.
  for (const t0 = Date.now(); got.length === 0 && Date.now() - t0 < 5_000;) await sleep(10)
  await sleep(200)
  assert.equal(got.length, 1)
  w.stop()
})

test('a flood is capped — attention is what an unwanted contact would take', async () => {
  const inbox = secret()
  const h = hub()
  const j = await generateX25519()
  const got: any[] = []
  const c = clock()
  const w = watchInbox(h.node, inbox, j, P, {
    now: c.now, tickMs: 5, decoyEveryMs: 1_000, maxPerMin: 3, onKnock: (k) => got.push(k),
  })
  await sleep(40)
  const topic = [...h.subscribed][0]
  for (let i = 0; i < 12; i++) {
    const src = await generateX25519()
    h.deliver(topic, await sealKnock(inbox, await keyOf(inbox, j), { ik: src.pub, name: 'spam ' + i, note: '' }))
  }
  await sleep(60)
  assert.equal(got.length, 3, `cap not applied, got ${got.length}`)
  w.stop()
})

test('a decoy goes out on its own, and it is a real frame on the right topic', async () => {
  const inbox = secret(5)
  const h = hub()
  const j = await generateX25519()
  const c = clock()
  const w = watchInbox(h.node, inbox, j, P, {
    now: c.now, tickMs: 5, decoyEveryMs: 1_000, onKnock: () => {},
  })
  // Settle FIRST. `decoy()` awaits the watch's own setup chain, so after this
  // the subscription and the seed exist and the measurement below is about the
  // schedule rather than about how loaded the test runner is. Then start from
  // a clean count. Waiting a plausible number of milliseconds instead is what
  // made this file flaky under the full parallel suite.
  await w.decoy()
  const topic = [...h.subscribed][0]
  h.published.length = 0
  for (let i = 0; i < 20; i++) { c.add(300); await sleep(15) }   // 6 s of virtual time
  const mine = h.published.filter((p) => p.topic === topic)
  assert.ok(mine.length >= 1, 'no cover traffic was published at all')
  assert.ok(mine.length <= 8, `far too much cover traffic: ${mine.length}`)
  for (const p of mine) assert.equal(p.data.length, FRAME_LEN, 'a decoy must be the size of a knock')
  w.stop()
})

test('the decoy schedule is deterministic for one identity, and differs per invite', async () => {
  // Two clients of the SAME identity must produce ONE stream, or the rate would
  // say how many devices are listening (§4.6). Two DIFFERENT invites must not
  // line up, or an adversary holding both could recognise one person.
  const j = await generateX25519()
  const run = async (inbox: Uint8Array) => {
    const h = hub(); const c = clock()
    // Driven by pump(), never by the interval: a publish observed after a real
    // 15 ms sleep was stamped one step late on a loaded machine and the two
    // runs of one identity disagreed (2026-10-03). pump() settles the pass.
    const w = watchInbox(h.node, inbox, j, P, { now: c.now, tickMs: 3_600_000, decoyEveryMs: 1_000, onKnock: () => {} })
    await w.decoy()               // settle the setup chain, then measure the schedule
    h.published.length = 0
    const at: number[] = []
    for (let i = 0; i < 20; i++) {
      const before = h.published.length
      c.add(300); await w.pump()
      if (h.published.length > before) at.push(c.now())
    }
    w.stop()
    return at
  }
  const a1 = await run(secret(1))
  const a2 = await run(secret(1))
  const b1 = await run(secret(2))
  assert.deepEqual(a1, a2, 'the same identity and invite produced two different schedules')
  assert.ok(a1.length > 0, 'the schedule produced nothing to compare')
  assert.notDeepEqual(a1, b1, 'two invites of one identity shared a schedule')
})

test('the schedule depends on the IDENTITY too, not only on the invite', async () => {
  // The mirror of the test above, and the one that proves the seed really is the
  // self-ECDH (§4.6): the same invite watched by two different Journalists must
  // not produce the same cover traffic. If the seed were the invite secret -
  // which is public - these would line up, and every holder of the link could
  // subtract the decoys and read off the real knocks.
  const inbox = secret(6)
  const run = async (j: Awaited<ReturnType<typeof generateX25519>>) => {
    const h = hub(); const c = clock()
    // Driven by pump(), never by the interval: a publish observed after a real
    // 15 ms sleep was stamped one step late on a loaded machine and the two
    // runs of one identity disagreed (2026-10-03). pump() settles the pass.
    const w = watchInbox(h.node, inbox, j, P, { now: c.now, tickMs: 3_600_000, decoyEveryMs: 1_000, onKnock: () => {} })
    await w.decoy()               // settle the setup chain, then measure the schedule
    h.published.length = 0
    const at: number[] = []
    for (let i = 0; i < 20; i++) {
      const before = h.published.length
      c.add(300); await w.pump()
      if (h.published.length > before) at.push(c.now())
    }
    w.stop()
    return at
  }
  const a = await run(await generateX25519())
  const b = await run(await generateX25519())
  assert.ok(a.length > 0, 'no cover traffic to compare')
  assert.notDeepEqual(a, b, 'two identities sharing an invite produced the same schedule')
})

test('a knock sent by the Source is the knock the Journalist opens', async () => {
  // The two halves meet on the topic without agreeing on anything but the
  // secret: each computes the day from its own clock and the rotation offset.
  const inbox = secret(8)
  const h = hub()
  const j = await generateX25519()
  const src = await generateX25519()
  const got: any[] = []
  const c = clock()
  const w = watchInbox(h.node, inbox, j, P, { now: c.now, tickMs: 5, decoyEveryMs: 1_000, onKnock: (k) => got.push(k) })
  await w.decoy()                       // settle, so the subscription exists
  const topic = [...h.subscribed][0]

  // The Source publishes; the hub delivers to whoever listens on that topic.
  const sent: Array<{ topic: string; data: Uint8Array }> = []
  const sourceNode = { services: { pubsub: { publish: async (t: string, d: Uint8Array) => { sent.push({ topic: t, data: d }) } } } }
  await sendKnock(sourceNode, inbox, await keyOf(inbox, j), P, { ik: src.pub, name: 'Informator', note: 'mam materialy' }, { now: c.now })

  assert.equal(sent.length, 1)
  assert.equal(sent[0].topic, topic, 'the Source published onto a different topic than the Journalist listens on')
  h.deliver(sent[0].topic, sent[0].data)
  await sleep(30)
  assert.equal(got.length, 1)
  assert.deepEqual([...got[0].ik], [...src.pub])
  assert.equal(got[0].note, 'mam materialy')
  w.stop()
})

test('sending a knock subscribes the Source for the knock only, and lets go after', async () => {
  // Until 2026-09-24 this asserted the opposite ("subscribing puts the Source
  // in the subscriber set for no gain"). The gain appeared with relay/leaf.mjs:
  // a relay announces to a client only the topics that client holds, so a
  // publish-only peer is never told anybody carries the topic and, with
  // floodPublish, its knock reaches nobody. The browser harness caught it.
  const inbox = secret(9)
  const j = await generateX25519(), src = await generateX25519()
  const calls: string[] = []
  let held = new Set<string>()
  const node = { services: { pubsub: {
    publish: async (t: string) => { calls.push(`publish:${held.has(t) ? 'while-subscribed' : 'UNSUBSCRIBED'}`) },
    subscribe: (t: string) => { calls.push('subscribe'); held.add(t) },
    unsubscribe: (t: string) => { calls.push('unsubscribe'); held.delete(t) },
    getSubscribers: () => [{ toString: () => 'relay' }],
  } } }
  await sendKnock(node, inbox, j.pub, P, { ik: src.pub, name: 'x' })
  assert.deepEqual(calls, ['subscribe', 'publish:while-subscribed', 'unsubscribe'])
  assert.equal(held.size, 0, 'nothing is left subscribed after the knock')
})

test('a knock lets go of the topic even when publishing throws', async () => {
  const inbox = secret(9)
  const j = await generateX25519(), src = await generateX25519()
  const held = new Set<string>()
  const node = { services: { pubsub: {
    publish: async () => { throw new Error('relay gone') },
    subscribe: (t: string) => held.add(t),
    unsubscribe: (t: string) => held.delete(t),
    getSubscribers: () => [],
  } } }
  await assert.rejects(sendKnock(node, inbox, j.pub, P, { ik: src.pub, name: 'x' }, { waitMs: 0 }), /relay gone/)
  assert.equal(held.size, 0)
})

// ---- the decoy is the keepalive, so its WORST gap is what matters ----------
// Both of these were green on a schedule that let live inboxes be evicted: the
// average interval was well under the eviction TTL and the worst gap was almost
// twice it. An evicted topic does not come back - the relay unsubscribes, our
// publishes reach nobody, and no knock is ever routed to us again while this
// side still reports that it is listening.

test('the decoy interval leaves room for the worst gap, not the average', () => {
  // Read the relay's own default rather than restating it: this is a coupling
  // between two components in one repo, and a silent drift is the whole bug.
  const src = readFileSync(new URL('../../relay/relay.mjs', import.meta.url), 'utf8')
  const m = src.match(/--idle-ttl',\s*'(\d+)'/)
  assert.ok(m, 'relay.mjs no longer states an --idle-ttl default where this can read it')
  const idleTtlMs = parseInt(m![1]) * 1000

  // One decoy per slot at a uniformly random instant in it: two consecutive
  // decoys can fall late in one slot and early in the next, so the gap reaches
  // almost 2x the slot. That is the number the TTL has to beat.
  assert.ok(2 * DECOY_EVERY_MS < idleTtlMs,
    `worst decoy gap ${2 * DECOY_EVERY_MS} ms is not under the relay's ${idleTtlMs} ms eviction`)
})

/**
 * Run a watch on a driven clock and report when each decoy went out.
 *
 * NO REAL TIME IS INVOLVED, and that is the point. This used to advance the
 * fake clock and then `sleep(4)` in the hope that the 1 ms interval had fired
 * and the pass -- which awaits a key derivation -- had finished. On a loaded
 * runner it had not, so decoys went uncounted and the assertion blamed the
 * decoy logic: CI failed on 2026-09-20 with "9 decoys in 12 slots" and again on
 * 2026-09-21 with "two decoys fell 2050 ms apart", both green on a rerun and
 * both green on every desk. The shape to recognise: a test that drives a clock
 * and then waits a fixed number of MILLISECONDS for the effect.
 *
 * So the interval is set beyond the test's reach and every pass is driven by
 * `pump()`, which settles the pass it starts. The clock moves, the pass runs,
 * the assertion reads a finished state -- the same three steps every time,
 * whatever else the machine is doing.
 */
async function decoyTimes(everyMs: number, stepMs: number, slots: number) {
  const j = await generateX25519()
  const c = clock()
  const h = hub()
  const at: number[] = []
  const inner = h.node.services.pubsub.publish
  h.node.services.pubsub.publish = async (topic: string, data: Uint8Array) => {
    at.push(c.now()); return inner(topic, data)
  }
  const w = watchInbox(h.node, secret(31), j, P,
    { now: c.now, tickMs: 60 * 60_000, decoyEveryMs: everyMs, onKnock: () => {} })
  // The first pass derives the offset and the seed before it can plan a slot;
  // `pump` waits for that chain too, so the clock only starts moving once the
  // watch knows what it is watching.
  await w.pump()
  for (let i = 0; i < (slots * everyMs) / stepMs; i++) { c.add(stepMs); await w.pump() }
  w.stop()
  return at
}

test('the decoys land one per slot, and never two slots apart', async () => {
  const EVERY = 1_000, SLOTS = 10
  const at = await decoyTimes(EVERY, EVERY / 20, SLOTS)
  assert.ok(at.length >= SLOTS - 1, `only ${at.length} decoys in ${SLOTS} slots`)
  assert.ok(at.length <= SLOTS + 1, `${at.length} decoys in ${SLOTS} slots - it fires more than once a slot`)
  const gaps = at.slice(1).map((t, i) => t - at[i])
  const worst = Math.max(...gaps)
  assert.ok(worst <= 2 * EVERY, `two decoys fell ${worst} ms apart, over two slots`)
})

test('a decoy whose instant falls between two ticks is paid, not dropped', async () => {
  // The clock steps a whole slot at a time, so no instant is ever landed on
  // exactly - every decoy in here is an overdue one. Dropping them instead was
  // worth up to three idle slots in a row, which is longer than the relay waits
  // before evicting the topic, and an evicted inbox never recovers.
  const EVERY = 1_000, SLOTS = 12
  const at = await decoyTimes(EVERY, EVERY, SLOTS)
  assert.ok(at.length >= SLOTS - 1, `${at.length} decoys in ${SLOTS} slots - overdue ones are being dropped`)
  const gaps = at.slice(1).map((t, i) => t - at[i])
  assert.ok(Math.max(...gaps) <= 2 * EVERY, `two decoys fell ${Math.max(...gaps)} ms apart`)
})

// ---- the identity backend is not reachable from the topic (SPEC.md 5.8) -----

/** An identity that counts every DH asked of it - what a HEM would bill. */
function counting(j: Dh) {
  let calls = 0
  return { dh: { pub: j.pub, dh: (p: Uint8Array) => { calls++; return j.dh(p) } } as Dh, calls: () => calls }
}

test('a flood of frames costs the identity backend nothing: two derivations per invite, none per frame', async () => {
  const inbox = secret(11)
  const h = hub()
  const id = counting(await generateX25519())
  const c = clock()
  const w = watchInbox(h.node, inbox, id.dh, P, { now: c.now, tickMs: 3_600_000, decoyEveryMs: 1_000, maxOpenPerMin: 10_000, onKnock: () => {} })
  await w.decoy()
  const topic = [...h.subscribed][0]
  const before = id.calls()
  assert.equal(before, 2, `setup asks the identity for the invite key and the decoy seed, got ${before}`)
  for (let i = 0; i < 1000; i++) {
    const f = new Uint8Array(FRAME_LEN); crypto.getRandomValues(f)   // a fresh "ephemeral" every time
    h.deliver(topic, f)
  }
  const src = await generateX25519()
  for (let i = 0; i < 20; i++) h.deliver(topic, await sealKnock(inbox, await keyOf(inbox, (await generateX25519())), { ik: src.pub, name: 'x', note: '' }))
  await sleep(200)
  assert.equal(id.calls(), before, `frames on the public topic reached the identity backend ${id.calls() - before} times`)
  w.stop()
})

test('opening is capped per minute, before the frame is opened', async () => {
  const inbox = secret(12)
  const h = hub()
  const j = await generateX25519()
  const got: any[] = []
  const c = clock()
  const w = watchInbox(h.node, inbox, j, P, { now: c.now, tickMs: 3_600_000, decoyEveryMs: 1_000, maxPerMin: 100, maxOpenPerMin: 5, onKnock: (k) => got.push(k) })
  await w.decoy()
  const topic = [...h.subscribed][0]
  const k = await keyOf(inbox, j)
  for (let i = 0; i < 10; i++) h.deliver(topic, await sealKnock(inbox, k, { ik: (await generateX25519()).pub, name: 'n' + i, note: '' }))
  await sleep(80)
  assert.equal(got.length, 5, `the open cap let ${got.length} through`)
  c.add(61_000)
  h.deliver(topic, await sealKnock(inbox, k, { ik: (await generateX25519()).pub, name: 'later', note: '' }))
  await sleep(40)
  assert.equal(got.length, 6, 'a minute later the inbox opens again')
  w.stop()
})

test('our own decoy coming back is never opened, so it costs none of the open cap', async () => {
  const inbox = secret(13)
  const h = hub()
  const j = await generateX25519()
  const got: any[] = []
  const c = clock()
  const w = watchInbox(h.node, inbox, j, P, { now: c.now, tickMs: 3_600_000, decoyEveryMs: 1_000, maxOpenPerMin: 1, onKnock: (k) => got.push(k) })
  await w.decoy()
  const topic = [...h.subscribed][0]
  const ours = h.published.find((p) => p.topic === topic)!
  assert.ok(ours, 'no decoy to echo')
  h.deliver(topic, ours.data)            // GossipSub hands our own frame back to us
  await sleep(20)
  h.deliver(topic, await sealKnock(inbox, await keyOf(inbox, j), { ik: (await generateX25519()).pub, name: 'real', note: '' }))
  await sleep(40)
  assert.equal(got.length, 1, 'the echo of our own decoy used the only opening this minute')
  w.stop()
})

test('a knock sealed to the identity key - what a link without k meant - is not opened', async () => {
  const inbox = secret(14)
  const { h, j, got, w, topic } = await opened(inbox)
  h.deliver(topic, await sealKnock(inbox, j.pub, { ik: (await generateX25519()).pub, name: 'old', note: '' }))
  await sleep(30)
  assert.equal(got.length, 0)
  w.stop()
})
