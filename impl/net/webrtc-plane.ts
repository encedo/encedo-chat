/**
 * webrtc-plane.ts — the browser WebRTC upgrader for a room (the §13 direct data
 * plane). Wires a `webrtcLink` on top of a joined room: once two peers are in
 * the room, the lower PeerId initiates; signaling (SDP/ICE) rides the room's
 * GossipSub (encrypted `t:'rtc'` envelopes); once the DataChannel opens, message
 * content prefers it (relay-blind, direct P2P), falling back to GossipSub if the
 * link drops. Browser-only — `webrtcLink` uses RTCPeerConnection.
 */

import { webrtcLink, type Signal, type WebRTCLink } from './webrtc.ts'

/** The subset of a room (joinChat return) the upgrader needs. */
export interface RoomDataPlane {
  sendSignal: (to: string, sig: Signal) => void
  setContentSend: (fn: ((sealed: Uint8Array) => void) | null) => void
  injectContent: (sealed: Uint8Array, from: string) => void
}

export interface WebRTCPlane {
  onPeer(peer: string): void // call when a peer joins the room (presence 'join')
  /**
   * The peer we hold a link for shows life again after a silence (presence
   * 'join' or 'active'). If the channel we had with it died meanwhile, the
   * offering side negotiates a new one - a phone that slept through the
   * offerer's three attempts would otherwise never get a channel back.
   */
  onPeerBack(peer: string): void
  onSignal(from: string, env: { to: string; sig: Signal }): void // route a t:'rtc' envelope
  /** Content stopped being confirmed: hand it back to the relay and stay there. */
  demote(): void
  /**
   * The direct channel itself, for a file transfer (`lib/xfer.ts`) — `null`
   * whenever there is no proven channel, which is also the answer to "may this
   * conversation offer a transfer at all". A transfer never rides the relay:
   * at ~1 MB/s per room it would be a slower copy of the store, paid for in
   * relay bandwidth (`docs/RATIONALE.md` §9, `performance.md`).
   */
  direct(): { send(b: Uint8Array): void; buffered(): number; drain(): Promise<void> } | null
  stop(): void
}

export interface WebRTCPlaneOpts {
  onState?: (s: string) => void
  /** Control frames off the channel — file-transfer frames, nothing else yet. */
  onControl?: (bytes: Uint8Array) => void
  /** Override the negotiation deadline (tests; production waits the full 10 s). */
  attemptMs?: number
  /** The proven channel went away (closed, failed, or replaced). A file
   *  transfer riding it is over that instant, not after its stall timer. */
  onDown?: () => void
  /** Pause before negotiating again after a channel died (tests shorten it). */
  redialMs?: number
  /** At most one new round of attempts per this long (tests shorten it). */
  roundGapMs?: number
  /** Build the link. Only tests replace it — `RTCPeerConnection` is browser-only. */
  makeLink?: typeof webrtcLink
  /** STUN servers for the attempt — derived from the node list by the caller
   *  (`lib/ice.ts`), because a node IS a STUN server (`relay/DEPLOY.md` §4b). */
  iceServers?: { urls: string }[]
}

export function attachWebRTC(room: RoomDataPlane, self: string, opts: WebRTCPlaneOpts = {}): WebRTCPlane {
  let link: WebRTCLink | null = null
  /** Which PeerId `link` was built for. A reload gives the peer a new one. */
  let linkPeer: string | null = null
  /** Once the direct path has failed to deliver, it does not get a second turn
   *  with THIS peer instance — a channel that looks open but drops content is
   *  worse than the relay, and it already cost us undelivered messages. */
  let demoted = false

  /**
   * How long an attempt gets to prove itself before we start over, and how many
   * times. Signalling rides GossipSub, which is fire-and-forget: an offer or an
   * answer that reaches nobody used to end the story, because unlike the EH-2
   * handshake nothing here ever retried. A conversation then spent its whole
   * life on the relay for the loss of one frame — and whether that happened was
   * pure luck, which is exactly how it presented (the same pair of browsers
   * going direct on one run and not on the next).
   */
  const ATTEMPT_MS = opts.attemptMs ?? 10_000
  const MAX_ATTEMPTS = 3
  let attempt = 0
  let attemptTimer: any = null
  const stopAttemptTimer = () => { clearTimeout(attemptTimer); attemptTimer = null }

  /**
   * A channel that proved itself and then died gets negotiated again. Before,
   * only a NEW PeerId did that - but a peer that merely lost the channel (a
   * phone that slept, a Wi-Fi hop) comes back under the same PeerId and the
   * same ratchet, so nothing ever kicked the plane: every transfer after it
   * was refused or offered into a dead channel until somebody signed in again
   * (2026-12-14). Only a channel that once WORKED earns this: a pair that never
   * got one (hard NAT) keeps its three attempts and the relay, as before.
   */
  const REDIAL_MS = opts.redialMs ?? 1_500
  const ROUND_GAP_MS = opts.roundGapMs ?? 30_000
  let wasUp = false
  let lastRound = -Infinity
  let redialTimer: any = null
  const stopRedial = () => { clearTimeout(redialTimer); redialTimer = null }
  /** Did the current link already take an offer? A second one is a new negotiation. */
  let offered = false
  const newRound = (peer: string, why: string) => {
    if (demoted || linkPeer !== peer || link?.ready || !(self < peer)) return
    if (attemptTimer) return // a round is running
    const t = Date.now()
    if (t - lastRound < ROUND_GAP_MS) return
    lastRound = t
    attempt = 0
    opts.onState?.(`channel lost - negotiating again (${why})`)
    connect(peer)
  }

  /**
   * Point the plane at `peer`, replacing a link built for a PeerId that is gone.
   *
   * The replacement is the point. A link is bound to the PeerId it was created
   * for — every signal it sends is addressed to it — so when the peer reloads
   * and comes back under a new PeerId, the old link addresses a corpse. The
   * receiver drops those signals (`env.to !== self`), no DataChannel is ever
   * negotiated, and the conversation silently spends the rest of its life on the
   * relay. Keeping the first link forever is what caused exactly that.
   */
  const onPeer = (peer: string) => {
    if (peer === self) return
    if (link && linkPeer === peer) return
    attempt = 0
    wasUp = false
    lastRound = -Infinity
    stopRedial()
    if (link) {
      opts.onState?.(`rebind ${linkPeer?.slice(0, 12)}... -> ${peer.slice(0, 12)}...`)
      try { link.close() } catch {}
      room.setContentSend(null) // the old channel is gone; relay until the new one proves itself
      // A new PeerId is a new peer instance, so it gets a clean slate: the ban
      // was on the channel we just closed, not on the person.
      demoted = false
    }
    linkPeer = peer
    connect(peer)
  }

  /** One negotiation attempt with `peer`, replacing whatever is there. */
  const connect = (peer: string) => {
    stopAttemptTimer()
    attempt++
    // Detached BEFORE it is closed: its own onClose must not mistake itself for
    // the current channel and take the new one down with it.
    const old = link
    link = null
    offered = false
    try { old?.close() } catch {}
    // A WORKING channel replaced (a re-offer from the peer, a rebind) is a
    // channel gone, said the same way as one that died on its own.
    if (old?.ready) {
      room.setContentSend(null)
      opts.onState?.('conn=closed')
      opts.onDown?.()
    }
    const l: WebRTCLink = (opts.makeLink ?? webrtcLink)({
      initiator: self < peer, // deterministic: lower PeerId offers
      iceServers: opts.iceServers,
      sendSignal: (sig) => room.sendSignal(peer, sig),
      onData: (bytes) => room.injectContent(bytes, peer),
      onControl: (bytes) => opts.onControl?.(bytes),
      onOpen: () => { // the ping/pong came back: this channel really carries
        if (link !== l) return
        stopAttemptTimer()
        wasUp = true
        if (!demoted && linkPeer === peer) room.setContentSend((sealed) => l.send(sealed))
      },
      onClose: () => {
        // Tell the UI, not just the room. The badge is a security indicator —
        // Direct means the peer sees your IP, Relay means the node sees the
        // metadata — so a channel that died while the badge still reads Direct
        // is stating something false about who can see what. Reported from a
        // phone that left Wi-Fi: messages kept flowing over the relay while the
        // badge insisted the content was going direct.
        if (link !== l || linkPeer !== peer) return
        room.setContentSend(null) // fall back to GossipSub
        opts.onState?.('conn=closed')
        opts.onDown?.()
        // The offering side tries again after a breath; the answering side
        // waits for that offer (onSignal), as it always has.
        stopRedial()
        redialTimer = setTimeout(() => { redialTimer = null; newRound(peer, 'closed') }, REDIAL_MS)
        ;(redialTimer as any).unref?.()
      },
      onState: opts.onState,
    })
    link = l
    // Only the offering side can restart a negotiation; the answering side has
    // nothing to re-send and would only fight the retry.
    if (!(self < peer) || attempt >= MAX_ATTEMPTS) return
    attemptTimer = setTimeout(() => {
      attemptTimer = null
      if (demoted || linkPeer !== peer || link?.ready) return
      opts.onState?.(`no channel after ${ATTEMPT_MS} ms — offering again (attempt ${attempt + 1}/${MAX_ATTEMPTS})`)
      connect(peer)
    }, ATTEMPT_MS)
    ;(attemptTimer as any).unref?.()
  }

  return {
    onPeer,
    onPeerBack(peer) {
      if (peer !== linkPeer || !wasUp) return
      newRound(peer, 'peer back')
    },
    direct() {
      // Demoted counts as no channel: content already went back to the relay,
      // and a transfer must not be the one thing still trusting a link that
      // just failed to deliver a message.
      if (!link?.ready || demoted) return null
      const l = link
      return { send: (b: Uint8Array) => l.sendControl(b), buffered: () => l.buffered(), drain: () => l.drain() }
    },
    demote() {
      if (demoted) return
      demoted = true
      stopAttemptTimer()
      opts.onState?.('demoted=relay')
      room.setContentSend(null)
    },
    onSignal(from, env) {
      // Never silent. A signal addressed to a PeerId we no longer answer to is
      // the fingerprint of a peer that has not noticed we reloaded, and the
      // version of this code that just returned left no trace of it at all —
      // a session stuck on the relay with nothing in the log to explain why.
      if (env.to !== self) {
        opts.onState?.(`signal for ${env.to.slice(0, 12)}..., we are ${self.slice(0, 12)}... — dropped`)
        return
      }
      if (linkPeer !== from) onPeer(from) // first signal, or the peer came back under a new PeerId
      // A second offer is a NEW negotiation - the offerer built a new
      // connection for it (a retry, or a channel that died). Fed to the old
      // one it is a renegotiation against a fingerprint that no longer exists
      // and goes nowhere; it gets a fresh connection instead.
      if (env.sig.kind === 'offer') {
        if (offered) {
          opts.onState?.('a new offer - answering on a new connection')
          connect(from)
        }
        offered = true
      }
      void link?.handleSignal(env.sig)
    },
    stop() { stopAttemptTimer(); stopRedial(); const l = link; link = null; linkPeer = null; try { l?.close() } catch {} ; room.setContentSend(null) },
  }
}
