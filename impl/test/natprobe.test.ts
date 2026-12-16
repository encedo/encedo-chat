/**
 * natprobe.test.ts - the reachability forecast from ICE candidates (lib/natprobe.ts).
 * Each verdict has a case that produces it and one that must not.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyCandidates, parseCandidate, probeNat } from '../lib/natprobe.ts'

const host = (ip: string, port = 50000) => `candidate:1 1 udp 2122260223 ${ip} ${port} typ host generation 0`
const srflx = (ip: string, port: number) => `candidate:2 1 udp 1686052607 ${ip} ${port} typ srflx raddr 0.0.0.0 rport 0 generation 0`
const mdns = `candidate:3 1 udp 2122260223 5f1d8c1e-1f2a-4b6c-9d3e-0a1b2c3d4e5f.local 50000 typ host generation 0`

test('a candidate line is read; rubbish is not', () => {
  assert.deepEqual(parseCandidate(srflx('203.0.113.5', 40001)), { typ: 'srflx', ip: '203.0.113.5', port: 40001, udp: true, base: 'default' })
  assert.equal(parseCandidate('a=' + host('192.168.1.10'))?.typ, 'host')
  assert.equal(parseCandidate('candidate:1 1 udp 1 1.2.3.4 99999 typ host'), null, 'a port out of range')
  assert.equal(parseCandidate('nonsense'), null)
})

test('the same port from both servers is a cone NAT', () => {
  const r = classifyCandidates([mdns, srflx('203.0.113.5', 40001)], 2)
  assert.equal(r.verdict, 'cone')
  assert.deepEqual(r.ports, [40001])
})

test('different ports for one address is a symmetric NAT', () => {
  const r = classifyCandidates([mdns, srflx('203.0.113.5', 40001), srflx('203.0.113.5', 40017)], 2)
  assert.equal(r.verdict, 'symmetric')
  assert.notEqual(classifyCandidates([srflx('203.0.113.5', 40001), srflx('203.0.113.5', 40001)], 2).verdict, 'symmetric', 'a repeated port is not two ports')
})

const srflxAt = (ip: string, port: number, raddr: string, rport: number) =>
  `candidate:2 1 udp 1686052607 ${ip} ${port} typ srflx raddr ${raddr} rport ${rport} generation 0`

test('ports are compared per local socket: several interfaces are not a symmetric NAT', () => {
  // Microphone permission: every interface gathers, each socket its own port.
  const lines = [host('192.168.1.107', 57150), host('172.17.0.1', 41000), host('172.18.0.1', 42000),
    srflxAt('95.50.1.2', 57150, '192.168.1.107', 57150), srflxAt('95.50.1.2', 41000, '172.17.0.1', 41000), srflxAt('95.50.1.2', 42000, '172.18.0.1', 42000)]
  assert.equal(classifyCandidates(lines, 3).verdict, 'cone')
  // ...while ONE socket seen on two ports is symmetric, whatever else gathered.
  const sym = [...lines, srflxAt('95.50.1.2', 61000, '192.168.1.107', 57150)]
  assert.equal(classifyCandidates(sym, 3).verdict, 'symmetric')
})

test('the public address being this machine\'s own is no NAT', () => {
  assert.equal(classifyCandidates([host('198.51.100.7'), srflx('198.51.100.7', 50000)], 2).verdict, 'open')
  assert.notEqual(classifyCandidates([host('192.168.1.10'), srflx('198.51.100.7', 50000)], 2).verdict, 'open')
})

test('no reflexive address at all is UDP blocked', () => {
  assert.equal(classifyCandidates([mdns, host('192.168.1.10')], 2).verdict, 'blocked')
  assert.equal(classifyCandidates([], 2).verdict, 'blocked')
  // A TCP or IPv6 reflexive candidate does not count as reaching us over UDP IPv4.
  assert.equal(classifyCandidates([srflx('203.0.113.5', 1).replace(' udp ', ' tcp ')], 2).verdict, 'blocked')
})

test('with one server the mapping cannot be told', () => {
  assert.equal(classifyCandidates([srflx('203.0.113.5', 40001)], 1).verdict, 'unknown')
  // ...but two different ports are symmetric however few servers were asked.
  assert.equal(classifyCandidates([srflx('203.0.113.5', 1), srflx('203.0.113.5', 2)], 1).verdict, 'symmetric')
})

test('no RTCPeerConnection in the page is unsupported, not an error', async () => {
  assert.equal((await probeNat([{ urls: 'stun:a:3478' }], 100, undefined)).verdict, 'unsupported')
})

test('the probe gathers, classifies, and closes the connection', async () => {
  let closed = false
  class FakePC {
    onicecandidate: any; onicegatheringstatechange: any; iceGatheringState = 'new'
    cfg: any
    constructor(cfg: any) { this.cfg = cfg }
    createDataChannel() { return {} }
    async createOffer() { return { type: 'offer', sdp: '' } }
    async setLocalDescription() {
      setTimeout(() => {
        this.onicecandidate({ candidate: { candidate: srflx('203.0.113.5', 40001) } })
        this.onicecandidate({ candidate: { candidate: srflx('203.0.113.5', 40017) } })
        this.onicecandidate({ candidate: null })
      }, 5)
    }
    close() { closed = true }
  }
  const r = await probeNat([{ urls: 'stun:a:3478' }, { urls: 'stun:b:3478' }], 2000, FakePC)
  assert.equal(r.verdict, 'symmetric')
  assert.ok(closed, 'the connection is closed')
})
