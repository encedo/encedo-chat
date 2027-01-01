/**
 * onchato.ts - the operator's live discovery node (bs1.onchato.com).
 *
 * The address comes from infra/nodes.json, the node list every client carries:
 * since 2027-01-01 a node's PeerId follows from a random key file on the node
 * (--key-file), so it can no longer be computed from the host name. While the
 * list carries a node twice (old and new PeerId, during a key rotation), the
 * first entry wins - the list puts the new one first.
 *
 *   node net/onchato.ts     # print the relay's PeerId + WSS multiaddr
 */

import { readFileSync } from 'node:fs'

const HOST = 'bs1.onchato.com'

export async function onchatoRelay() {
  const list = JSON.parse(readFileSync(new URL('../../infra/nodes.json', import.meta.url), 'utf8'))
  const node = (list.nodes as { name: string, addr: string }[]).find((n) => n.name === HOST)
  if (!node) throw new Error(`${HOST} is not in infra/nodes.json`)
  // Browser/Node dial path: WSS on 443 via nginx, http-path %2Frelay
  const multiaddr = node.addr
  const peerId = multiaddr.split('/p2p/').pop()!
  return { peerId, multiaddr }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { peerId, multiaddr } = await onchatoRelay()
  console.log('PeerId:   ', peerId)
  console.log('multiaddr:', multiaddr)
}
