import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The site file sets CORS for the app (tauri://localhost, http://tauri.localhost).
// A local service behind it that sends its OWN Access-Control-Allow-Origin
// doubles the header ("*, *"), and a browser refuses that as a CORS failure:
// the request is served, the app sees a network error. That is how every ring
// sent from the app read "the ring server cannot be reached" while the phone
// rang. So: a location that adds the header and proxies to such a service
// hides the service's copy.

const root = new URL('../../', import.meta.url)
const site = readFileSync(new URL('infra/nginx/onchato.com', root), 'utf8')
const services: Record<string, string> = {
  '9201': 'infra/feedback/feedback.mjs',
  '9202': 'infra/fput/fput.mjs',
  '9203': 'infra/ring/ring.mjs',
}

/** Every `location ... { ... }` with its body (nested blocks included). */
export function locations(conf: string): Array<{ where: string; body: string }> {
  const out: Array<{ where: string; body: string }> = []
  const re = /location\s+([^{]+)\{/g
  let m: RegExpExecArray | null
  while ((m = re.exec(conf))) {
    let i = m.index + m[0].length, depth = 1
    while (depth && i < conf.length) { const c = conf[i++]; if (c === '{') depth++; else if (c === '}') depth-- }
    out.push({ where: m[1].trim(), body: conf.slice(m.index + m[0].length, i - 1) })
  }
  return out
}

/** The locations that would send the header twice. */
export function doubled(conf: string, sendsOwn: (port: string) => boolean): string[] {
  const bad: string[] = []
  for (const { where, body } of locations(conf)) {
    const port = /proxy_pass\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(body)?.[1]
    if (!port || !/add_header\s+Access-Control-Allow-Origin/.test(body)) continue
    if (sendsOwn(port) && !/proxy_hide_header\s+Access-Control-Allow-Origin\s*;/.test(body)) bad.push(where)
  }
  return bad
}

const sendsOwn = (port: string): boolean => {
  const f = services[port]
  assert.ok(f, `a location proxies to 127.0.0.1:${port}, which this test does not know - add it to services`)
  return /access-control-allow-origin/i.test(readFileSync(new URL(f, root), 'utf8'))
}

test('no location of the site file sends Access-Control-Allow-Origin twice', () => {
  assert.deepEqual(doubled(site, sendsOwn), [])
})

test('the ring and feedback services do send their own, so the hide is load-bearing', () => {
  assert.equal(sendsOwn('9203'), true)
  assert.equal(sendsOwn('9201'), true)
})

test('the check finds a doubled header (negative case)', () => {
  const broken = site.replace(/\n\s*proxy_hide_header Access-Control-Allow-Origin;/g, '')
  assert.deepEqual(doubled(broken, sendsOwn).sort(), ['= /feedback', '= /ring'])
})
