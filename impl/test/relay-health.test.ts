/**
 * infra/health/relay-health.sh: the push to Uptime Kuma, run against stand-ins
 * for systemctl, ss, journalctl and curl. What is pinned here is the mesh check
 * (2026-12-07): bs1 was an island for 19 days while this probe said "up".
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const SCRIPT = new URL('../../infra/health/relay-health.sh', import.meta.url).pathname
const PEERS = '--peers /dns4/bs2.onchato.com/tcp/443/wss/http-path/%2Frelay/p2p/12D3KooWA /ip6/2a03::1/tcp/9002/ws/p2p/12D3KooWB'

function run(opts: { mesh?: number | null; peers?: string; metricsPort?: boolean; shortSince?: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-health-'))
  const bin = join(dir, 'bin'); mkdirSync(bin)
  const state = join(dir, 'state')
  const exec = `{ path=/usr/bin/node ; argv[]=/usr/bin/node relay.mjs --port 9001 ${opts.peers ?? PEERS} --max-topics 1600${opts.metricsPort === false ? '' : ' --metrics-port 9003'} --siblings 12D3KooWA,12D3KooWB ; }`
  const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  stub('systemctl', `case "$*" in
  *is-active*) echo active ;;
  *ExecStart*) echo '${exec}' ;;
  *ActiveEnterTimestampMonotonic*) echo 0 ;;
esac`)
  stub('ss', `echo 'LISTEN 0 511 127.0.0.1:9001 0.0.0.0:*'`)
  stub('journalctl', `echo '[stats 15m] topics=29 (+0 -0) msgs=30 conns=4 lag=4ms up=1d'`)
  // curl: the metrics endpoint answers with conns_mesh; the push to Kuma is recorded.
  stub('curl', `case "$*" in
  *9003/metrics*) ${opts.mesh === null ? 'exit 7' : `echo '{"node":"bs1","conns":4,"conns_mesh":${opts.mesh ?? 2},"conns_clients":2}'`} ;;
  *) echo "$*" >> '${join(dir, 'pushes')}' ;;
esac`)
  if (opts.shortSince !== undefined) {
    mkdirSync(state)
    writeFileSync(join(state, 'mesh-short-since'), String(Math.floor(Date.now() / 1000) - opts.shortSince) + '\n')
  }
  const r = execFileSync('sh', [SCRIPT], {
    env: { PATH: `${bin}:/usr/bin:/bin`, PUSH_URL: 'https://kuma.test/api/push/T', HEALTH_STATE_DIR: state },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  const pushes = existsSync(join(dir, 'pushes')) ? readFileSync(join(dir, 'pushes'), 'utf8') : ''
  const status = /status=(\w+)/.exec(pushes)?.[1]
  // The stand-in records curl's argv as given: "--data-urlencode msg=<text> --data-urlencode ping=...".
  const msg = /msg=(.*?) --data-urlencode/.exec(pushes)?.[1] ?? ''
  return { r, status, msg, pushes, sinceFile: join(state, 'mesh-short-since') }
}

test('a full mesh reports up, with the count in the message', () => {
  const { status, msg, sinceFile } = run({ mesh: 2 })
  assert.equal(status, 'up')
  assert.match(msg, /siatka 2\/2/)
  assert.ok(!existsSync(sinceFile), 'no shortfall remembered')
})

test('a shortfall is up while it is young, and its start is remembered', () => {
  const { status, msg, sinceFile } = run({ mesh: 1 })
  assert.equal(status, 'up', 'a neighbour restarting must not page anybody')
  assert.match(msg, /siatka 1\/2!/)
  assert.ok(existsSync(sinceFile), 'the start of the shortfall is kept for the next run')
})

test('an island for longer than the grace period is down', () => {
  const { status, msg } = run({ mesh: 0, shortSince: 600 })
  assert.equal(status, 'down', 'bs1 was an island for 19 days with this probe green')
  assert.match(msg, /siatka 0\/2 od 10 min/)
})

test('a partial mesh past the grace period is down too', () => {
  assert.equal(run({ mesh: 1, shortSince: 301 }).status, 'down')
})

test('a mesh that came back forgets the shortfall', () => {
  const { status, sinceFile } = run({ mesh: 2, shortSince: 900 })
  assert.equal(status, 'up')
  assert.ok(!existsSync(sinceFile))
})

test('a node with no --peers, or no metrics, is not judged on the mesh', () => {
  assert.equal(run({ mesh: 0, peers: '', shortSince: 900 }).status, 'up', 'a standalone node has no mesh to lose')
  assert.equal(run({ mesh: 0, metricsPort: false, shortSince: 900 }).status, 'up', 'no --metrics-port: nothing to read')
  assert.equal(run({ mesh: null, shortSince: 900 }).status, 'up', 'metrics unreachable: skipped, not guessed')
})
