/**
 * natprobe.ts - can a direct (WebRTC) channel reach this device, assuming the
 * other side can? A forecast for the Session card, not a promise.
 *
 * ## What can be told, and what cannot
 *
 * One RTCPeerConnection asks two of our STUN servers (on two nodes, two
 * addresses) what address and port they see. From ONE local socket:
 *
 *   - the public address is an address of this machine  -> `open`: no NAT;
 *   - both servers see the SAME port                     -> `cone`: the NAT
 *     keeps a mapping whoever is asked - hole punching usually works;
 *   - the servers see DIFFERENT ports                    -> `symmetric`: every
 *     destination gets a new port, so a channel comes up only when the OTHER
 *     side has an open NAT (there is no TURN, by decision);
 *   - no reflexive address at all                        -> `blocked`: UDP to
 *     the STUN port does not leave this network; content goes through a node.
 *
 * What it cannot tell is the NAT's FILTERING - whether packets from an address
 * not yet written to are let in. That needs a server that answers from a
 * second address (RFC 5780 CHANGE-REQUEST), which ours deliberately do not
 * (`infra/stun/stun.mjs` answers a Binding Request and nothing else). So
 * `cone` reads "usually", never "yes".
 *
 * A browser drops a reflexive candidate identical to one it already has, so a
 * cone NAT shows ONE port even with two servers; a second server that did not
 * answer looks the same. With fewer than two servers configured the mapping
 * cannot be told at all (`unknown`).
 *
 * Only UDP IPv4 reflexive candidates decide; an mDNS host name (`*.local`) is
 * not an address.
 *
 * Ports are compared PER LOCAL SOCKET (`raddr:rport`), never across sockets.
 * A page with camera or microphone permission (voice notes) gathers on every
 * interface - a VPN, a VM or Docker bridge each get a socket and their own
 * port through the same NAT - and comparing those read a port-keeping NAT as
 * symmetric (seen on the harness machine, six interfaces, 2026-12-16). Without
 * that permission the browser hides the base (`raddr 0.0.0.0 rport 0`) and
 * gathers on the default route only, so one group is right there too.
 */

export type NatVerdict = 'open' | 'cone' | 'symmetric' | 'blocked' | 'unknown' | 'unsupported'

export interface NatResult {
  verdict: NatVerdict
  /** The public IPv4 address the servers saw, when any did. */
  publicIp?: string
  /** The distinct ports the servers saw for that address. */
  ports: number[]
}

interface Cand { typ: string; ip: string; port: number; udp: boolean; base: string }

/** One `candidate:` line of SDP / RTCIceCandidate.candidate, or null. */
export function parseCandidate(line: string): Cand | null {
  const t = line.trim().replace(/^a=/, '').split(/\s+/)
  if (!t[0]?.startsWith('candidate:') || t.length < 8) return null
  const i = t.indexOf('typ')
  if (i < 0 || !t[i + 1]) return null
  const port = Number(t[5])
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  const at = (k: string) => { const j = t.indexOf(k); return j >= 0 ? t[j + 1] ?? '' : '' }
  const raddr = at('raddr'), rport = at('rport')
  // A hidden base (0.0.0.0 / 0) is the one default-route socket.
  const base = raddr && raddr !== '0.0.0.0' && rport && rport !== '0' ? `${raddr}:${rport}` : 'default'
  return { typ: t[i + 1], ip: t[4], port, udp: t[2]?.toLowerCase() === 'udp', base }
}

const isIPv4 = (s: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s)

/**
 * The verdict for the candidates one gathering produced, given how many STUN
 * servers were asked. Pure: the browser part is `probeNat`.
 */
export function classifyCandidates(lines: string[], servers: number): NatResult {
  const cs = lines.map(parseCandidate).filter((c): c is Cand => !!c && c.udp)
  const hosts = new Set(cs.filter((c) => c.typ === 'host' && isIPv4(c.ip)).map((c) => c.ip))
  const srflx = cs.filter((c) => c.typ === 'srflx' && isIPv4(c.ip))
  if (!srflx.length) return { verdict: 'blocked', ports: [] }
  // One address decides: the one most answers name (a machine on two networks
  // gathers on both; the first reflexive address is the default route's).
  const ip = srflx[0].ip
  const mine = srflx.filter((c) => c.ip === ip)
  const ports = [...new Set(mine.map((c) => c.port))]
  if (hosts.has(ip)) return { verdict: 'open', publicIp: ip, ports }
  // One local socket seen on two ports by two servers: the mapping follows the
  // destination. Two sockets on two ports is just two sockets.
  const perBase = new Map<string, Set<number>>()
  for (const c of mine) perBase.set(c.base, (perBase.get(c.base) ?? new Set()).add(c.port))
  if ([...perBase.values()].some((p) => p.size > 1)) return { verdict: 'symmetric', publicIp: ip, ports }
  if (servers < 2) return { verdict: 'unknown', publicIp: ip, ports }
  return { verdict: 'cone', publicIp: ip, ports }
}

/**
 * Gather once against `iceServers` and classify. Never throws; a platform with
 * no RTCPeerConnection in the page (the Linux desktop, whose channel lives in
 * the host) answers `unsupported`. The connection is closed before returning:
 * nothing is offered to anybody, the only packets are the Binding Requests.
 */
export async function probeNat(
  iceServers: { urls: string }[], timeoutMs = 5000,
  PC: any = (globalThis as any).RTCPeerConnection,
): Promise<NatResult> {
  if (typeof PC !== 'function') return { verdict: 'unsupported', ports: [] }
  let pc: any = null
  const lines: string[] = []
  try {
    pc = new PC({ iceServers })
    pc.createDataChannel('nat')
    const done = new Promise<void>((resolve) => {
      pc.onicecandidate = (e: any) => { if (!e.candidate) resolve(); else if (e.candidate.candidate) lines.push(e.candidate.candidate) }
      pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') resolve() }
    })
    await pc.setLocalDescription(await pc.createOffer())
    let timer: any
    await Promise.race([done, new Promise<void>((r) => { timer = setTimeout(r, timeoutMs) })])
    clearTimeout(timer)
  } catch {
    return { verdict: 'unsupported', ports: [] }
  } finally {
    try { pc?.close() } catch { /* already gone */ }
  }
  return classifyCandidates(lines, iceServers.length)
}
