/**
 * peerpin.ts - the relay is the PeerId its address names, or it is not dialled.
 *
 * A node's address ends in `/p2p/<PeerId>` (infra/nodes.json), and the point of
 * that segment is that a connection proves the far end holds that key: Noise
 * authenticates the remote's libp2p key during the handshake. The libp2p we pin
 * (2.2.1) never tells Noise which key to expect - the upgrader reads the PeerId
 * out of the address and does not pass it on - so a dial to `/p2p/<A>` lands on
 * whatever key answers, and the PeerId in the list was decoration (found
 * 2026-12-18 by net/peerid-rotation-test.ts).
 *
 * The check is therefore ours, right after the connection is up and before
 * anything rides it: the remote's PeerId, as Noise authenticated it, must be the
 * one in the address. On a mismatch the connection is closed and the dial
 * throws, so the failover sweep (`failoverDial`, lib/core.ts) moves on to the
 * next candidate - which is also what lets one node list carry a host's old and
 * new PeerId side by side while the node changes its key.
 *
 * An address without `/p2p/` names a host, not a peer, and is let through:
 * nodelist.ts refuses such entries from the published list, so only a dial the
 * code makes on purpose (a harness) gets there.
 */

export class RelayIdentityMismatch extends Error {
  readonly expected: string
  readonly got: string
  constructor(expected: string, got: string) {
    super(`relay identity mismatch: the address names ${expected.slice(0, 16)}..., the node is ${got.slice(0, 16)}...`)
    this.name = 'RelayIdentityMismatch'
    this.expected = expected
    this.got = got
  }
}

interface ConnLike { remotePeer: { toString(): string }; close?: () => Promise<void>; abort?: (e: Error) => void }
interface AddrLike { getPeerId(): string | null }

/** Throws (after closing `conn`) unless `conn` is to the PeerId `addr` names. */
export async function pinRemote(conn: ConnLike, addr: AddrLike): Promise<void> {
  const want = addr.getPeerId()
  if (!want) return
  const got = conn.remotePeer.toString()
  if (got === want) return
  const err = new RelayIdentityMismatch(want, got)
  try { conn.abort ? conn.abort(err) : await conn.close?.() } catch {}
  throw err
}
