import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pinRemote, RelayIdentityMismatch } from '../net/peerpin.ts'

// The relay must be the PeerId its address names (net/peerpin.ts). The live
// side - libp2p really dialling a node under another key - is
// net/peerid-rotation-test.ts; this pins the rule itself.

const conn = (peer: string) => {
  const c = { remotePeer: { toString: () => peer }, aborted: null as Error | null, abort(e: Error) { c.aborted = e } }
  return c
}
const at = (peer: string | null) => ({ getPeerId: () => peer })

test('pinRemote: the node the address names passes, the connection stays open', async () => {
  const c = conn('12D3KooWAAA')
  await pinRemote(c, at('12D3KooWAAA'))
  assert.equal(c.aborted, null)
})

test('pinRemote: another key behind the address is refused and the connection closed', async () => {
  const c = conn('12D3KooWBBB')
  await assert.rejects(pinRemote(c, at('12D3KooWAAA')), RelayIdentityMismatch)
  assert.ok(c.aborted instanceof RelayIdentityMismatch, 'the connection must not stay up for anything to ride it')
})

test('pinRemote: an address without /p2p/ names a host, not a peer - let through', async () => {
  const c = conn('12D3KooWBBB')
  await pinRemote(c, at(null))
  assert.equal(c.aborted, null)
})
