/**
 * browser-test.ts — drive the REAL web app in two headless browsers.
 *
 *   node net/browser-test.ts                        # Chromium x2
 *   BROWSERS=chromium,firefox node net/browser-test.ts
 *   APP_URL=http://localhost:3000/?eh2=1 node net/browser-test.ts
 *
 * Everything else we run is Node, and Node has no RTCPeerConnection — so the
 * WebRTC data plane, the one that actually carries content in a browser once
 * two peers meet, was covered by nothing but manual clicking. This closes that:
 * two browsers with separate profiles (separate identities), the deployed
 * bundle, the real relay, and the app driven through its own DOM.
 *
 * **Two protocols, because the browsers do not agree on one.** Chromium speaks
 * CDP; Firefox removed CDP in 129 and speaks **WebDriver BiDi**. Both are just
 * JSON over a WebSocket, so both drivers live here behind one `Page` interface
 * and no dependency is needed — Node 24 has WebSocket built in, and both
 * browsers are already on the machine.
 *
 * The mixed pair is the point: ChromiumChromium says nothing about ICE between
 * two different implementations, and a real session between them is exactly
 * where "connected, but over the relay" was first noticed.
 *
 * It asserts the things a user would notice: the EH-2 badge turning green on
 * BOTH sides, messages arriving each way, the delivery mark appearing (so the
 * ack path is exercised in a browser too), and the transport badge flipping to
 * WebRTC Direct. On failure it prints each browser's own console trace — the
 * `[ec ...]` narration — which is usually enough to see where it stopped.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir, homedir } from 'node:os'
import { profileDir } from './profiledir.ts'
import { join, extname } from 'node:path'
import { hemKid } from '../lib/descr.ts'
import { signNetwork, rootPubFor, pointerFor } from '../lib/netprofile.ts'
// @ts-ignore - plain .mjs
import { toBase32, totpAt } from '../../relay/enroll.mjs'

/**
 * By default this serves `web/dist` from THIS checkout, so it tests the code in
 * the repo rather than whatever happens to be deployed. (Which matters: the
 * first run of this file failed on a missing delivery mark, and the cause was
 * simply that production predated the feature.) Point APP_URL at onchato.com to
 * check a deployment instead. The relay is the real one either way.
 */
const DIST = join(import.meta.dirname, '..', 'web', 'dist')
const LOCAL_PORT = 9333
const APP_URL = process.env.APP_URL ?? `http://127.0.0.1:${LOCAL_PORT}/?eh2=1&debug=1&lang=pl`
// Both browsers run the app's default transport, which is the light one
// (net/light.ts) since 0.6.24. GOSSIP_B=1 puts browser B on the full GossipSub
// peer (`?light=0`) -- the mixed case, which is what a user on an older build
// talking to a new one looks like; GOSSIP=1 puts both there (the old path).
const withParam = (url: string, p: string) => `${url}${url.includes('?') ? '&' : '?'}${p}`
const ALL_GOSSIP = !!process.env.GOSSIP && process.env.GOSSIP !== '0'
// Both browsers run the app's default engine, core-rs in WASM (eh2/wasm.ts).
// CORE=ts puts both on the TypeScript engine; CORE_B=ts only B - the mixed
// case, which is what a peer on an older build looks like.
const CORE_WASM = process.env.CORE !== 'ts'
const CORE_B_WASM = CORE_WASM && process.env.CORE_B !== 'ts'
const A_URL = withParam(ALL_GOSSIP ? withParam(APP_URL, 'light=0') : APP_URL, CORE_WASM ? 'core=wasm' : 'core=ts')
// B_APP_URL: browser B on ANOTHER build (serve an old tag's web/dist on a
// second port) - what a tab left open over a release looks like to a peer
// that already reloaded. Only the opening scenarios mean anything then.
const B_APP = process.env.B_APP_URL ?? APP_URL
const B_BASE = withParam(ALL_GOSSIP || (process.env.GOSSIP_B && process.env.GOSSIP_B !== '0') ? withParam(B_APP, 'light=0') : B_APP, CORE_B_WASM ? 'core=wasm' : 'core=ts')
// B always runs the wire dump (`?debug=2`): the route scenario reads it back as
// the evidence that what crossed each plane was ciphertext. A later `debug=2`
// in the query wins over the harness's `debug=1`.
const B_URL = withParam(B_BASE, 'debug=2')
const SERVE_LOCAL = !process.env.APP_URL

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json' }
/** The node the local `/f` proxy forwards to. Absent -> the file scenario is skipped. */
const IPFS_RPC = process.env.IPFS_RPC ?? ''
const collect = (req: any): Promise<Buffer[]> => new Promise((resolve, reject) => {
  const parts: Buffer[] = []
  req.on('data', (c: Buffer) => parts.push(c)); req.on('end', () => resolve(parts)); req.on('error', reject)
})

/** Extra files the local server answers with, by path (a scenario puts them here). */
const SERVED = new Map<string, string>()

function serveDist(): Server {
  if (!existsSync(join(DIST, 'index.html'))) {
    console.error(`no build at ${DIST} — run: npm run web:build`)
    process.exit(2)
  }
  const srv = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    const extra = SERVED.get(path)
    if (extra !== undefined) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(extra); return }

    // Stand in for the production nginx: the app talks to its own origin at
    // `/f`, which is proxied to the IPFS node. Without this the file scenario
    // would have nowhere to send, and pointing the app straight at the node
    // would test a path no browser ever takes (the node allows one IP, and
    // same-origin is the whole reason the proxy exists).
    if (path === '/f' || path.startsWith('/f/')) {
      if (!IPFS_RPC) { res.writeHead(503); res.end('no IPFS_RPC'); return }
      try {
        const url = path === '/f'
          ? `${IPFS_RPC}/api/v0/add?pin=false&to-files=/ec/${Math.floor(Date.now() / 1000)}-bt${process.pid}`
          : `${IPFS_RPC}/api/v0/cat?arg=${encodeURIComponent(path.slice(3))}`
        const body = path === '/f' ? Buffer.concat(await collect(req)) : undefined
        const up = await fetch(url, {
          method: 'POST',
          body: body as any,
          headers: {
            ...(path === '/f' ? { 'content-type': req.headers['content-type'] ?? '' } : {}),
            // The same disguise production's nginx wears, and for the same
            // reason: Kubo's CSRF guard refuses any User-Agent that starts with
            // "Mozilla". Node does not send one of those, but saying it here
            // means this proxy and the real one differ in nothing that matters.
            'user-agent': 'encedo-proxy',
          },
        })
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/octet-stream' })
        res.end(Buffer.from(await up.arrayBuffer()))
      } catch (e: any) { res.writeHead(502); res.end(String(e?.message ?? e)) }
      return
    }

    const file = join(DIST, path === '/' ? 'index.html' : path.replace(/^\/+/, ''))
    try {
      const body = readFileSync(file)
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      res.end(body)
    } catch { res.writeHead(404); res.end('not found') }
  })
  srv.listen(LOCAL_PORT, '127.0.0.1')
  return srv
}
const CHROME = process.env.CHROME ?? '/usr/bin/chromium-browser'
const FIREFOX = process.env.FIREFOX ?? '/usr/bin/firefox'
const HEADFUL = process.env.HEADFUL === '1'
// Debug fast-path: GROUP_ONLY=1 runs setup (login + EH-2) then jumps straight to
// the group scenario, skipping the middle scenarios — cheaper to iterate on.
const GROUP_ONLY = process.env.GROUP_ONLY === '1'
// NO_PASSKEY=1 skips the passkey scenario. For a LOCAL run only: on the snap
// Chromium of the dev machine the virtual authenticator refuses to create a
// credential (NotAllowed) even on commits CI passed - an environment fault, not
// ours. CI never sets it, so the scenario keeps its cover there.
const NO_PASSKEY = process.env.NO_PASSKEY === '1'

// Failover fast-path: FAILOVER=1 gives browser A a node list whose FIRST node is
// unreachable, so A can only meet B by falling through to the working relay (3b).
// The dead node is a well-formed multiaddr at 127.0.0.1:1 (connection refused,
// fast) — the sweep skips it and dials the next.
const FAILOVER = process.env.FAILOVER === '1'
const BS1 = '/dns4/bs1.onchato.com/tcp/443/wss/http-path/%2Frelay/p2p/12D3KooWP6SpQxgcUDdAU1CdY3dcvSrkxHPki7FRtMLLYiGxcDmp'
const DEAD_RELAY = '/ip4/127.0.0.1/tcp/1/ws/p2p/12D3KooWJJJtAk9m6yTUdKwqUYpxcyWLZTVNgyrpZheyK161NT1y'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * What a scenario needs from a browser, whichever protocol it speaks. Anything
 * one browser can do and the other cannot (freezing a tab) is optional here and
 * degrades to nothing rather than failing the run.
 */
abstract class Page {
  readonly console: string[] = []
  /** Listeners for protocol events (CDP only: a scenario answering Fetch.requestPaused). */
  readonly events: ((msg: any) => void | Promise<void>)[] = []
  name: string
  constructor(name: string) { this.name = name }

  abstract start(url: string): Promise<void>
  abstract eval<T = any>(expression: string): Promise<T>
  abstract resize(width: number, height: number): Promise<void>
  abstract reload(url: string): Promise<void>
  abstract stop(): Promise<void>
  /** Put the tab into the frozen lifecycle state. CDP only; a no-op elsewhere. */
  async freeze(_frozen: boolean): Promise<void> {}
  /**
   * Cut this browser off the network. Returns false where the protocol cannot do
   * it (BiDi has no equivalent), so the caller can skip the scenario out loud
   * instead of asserting against something that never happened.
   */
  async offline(_cut: boolean): Promise<boolean> { return false }
  /** Capture a PNG (CDP only; a no-op where the protocol lacks it). */
  async screenshot(_path: string): Promise<void> {}

  async waitFor<T>(what: string, expression: string, ms = 30_000): Promise<T> {
    const t0 = Date.now()
    for (;;) {
      const v = await this.eval<T>(expression)
      if (v) return v
      if (Date.now() - t0 > ms) throw new Error(`${this.name}: timed out waiting for ${what}`)
      await sleep(250)
    }
  }
}

/** A Chromium instance plus the CDP session for its one page. */
class Browser extends Page {
  proc!: ChildProcess
  ws!: WebSocket
  sessionId!: string
  dir!: string
  private next = 1
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>()

  // no parameter properties: Node runs this .ts in strip-only mode
  constructor(name: string) { super(name) }

  async start(url: string): Promise<void> {
    this.dir = profileDir(this.name)
    this.proc = spawn(CHROME, [
      HEADFUL ? '--headless=false' : '--headless=new',
      // Let Chromium pick the port (see discover() for how we learn it): a
      // fixed one silently attaches us to a LEFTOVER browser from an earlier run.
      '--remote-debugging-port=0',
      `--user-data-dir=${this.dir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu',
      '--autoplay-policy=no-user-gesture-required',
      // A fake microphone that answers instantly and a permission prompt that
      // answers itself — otherwise the voice-note scenario would sit forever on
      // a dialog no test can click.
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      // CI only, and deliberately not local. Ubuntu 24.04 restricts unprivileged
      // user namespaces, which is what Chromium's sandbox needs, so on a runner
      // it fails to start rather than falling back; and a container's /dev/shm
      // is small enough that the renderer crashes partway through a run. Neither
      // is true on a developer machine, where the sandbox should stay on.
      ...(process.env.CI ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      url,
    ], { stdio: ['ignore', 'ignore', 'pipe'] })

    const target = await this.discover()
    this.ws = new WebSocket(target.browserWs)
    await new Promise<void>((res, rej) => {
      this.ws.addEventListener('open', () => res(), { once: true })
      this.ws.addEventListener('error', () => rej(new Error(`${this.name}: CDP socket failed`)), { once: true })
    })
    this.ws.addEventListener('message', (ev: any) => this.onMessage(String(ev.data)))

    // Attach to the page showing OUR url, not to whichever page target happens
    // to enumerate first.
    //
    // Chromium opens exactly one tab and the naive `find(type === 'page')` was
    // right for years. Google Chrome — which CI now uses, because the Chromium
    // there is a snap that cannot start — sometimes carries a second page
    // target (a new-tab page), and attaching to that one produces a session
    // where every selector is null, no console output and no error: the harness
    // reported `Cannot read properties of null` from the first thing it looked
    // for, and the log said nothing about being on the wrong page entirely.
    //
    // The URL is polled because a target can exist before it has navigated.
    const want = new URL(url).origin
    let page: any = null
    for (let i = 0; i < 40 && !page; i++) {
      const { targetInfos } = await this.send('Target.getTargets')
      const pages = targetInfos.filter((t: any) => t.type === 'page')
      page = pages.find((t: any) => (t.url ?? '').startsWith(want))
        // One page and nothing to choose between: keep the old behaviour rather
        // than stalling on a browser that reports its url late.
        ?? (pages.length === 1 && i > 20 ? pages[0] : null)
      if (!page) await new Promise((r) => setTimeout(r, 100))
    }
    if (!page) {
      const { targetInfos } = await this.send('Target.getTargets')
      const seen = targetInfos.map((t: any) => `${t.type}:${t.url}`).join(', ')
      throw new Error(`${this.name}: no page target at ${want} — targets were [${seen}]`)
    }
    const att = await this.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    this.sessionId = att.sessionId
    await this.send('Runtime.enable', {}, true)
    await this.send('Page.enable', {}, true)
  }

  /**
   * Chromium announces its endpoint on stderr ("DevTools listening on ws://...").
   * Read it from there rather than from DevToolsActivePort in the profile dir:
   * a snap-confined Chromium does not write that file where we asked it to,
   * and a fixed port would happily attach us to a LEFTOVER browser from an
   * earlier run — which cost one confusing failure here (stale profile, stale
   * state, a "bug" that was only the previous test still alive).
   */
  private async discover(): Promise<{ browserWs: string }> {
    return new Promise((resolve, reject) => {
      let buf = ''
      /**
       * Everything the browser said, and what we launched.
       *
       * This used to throw the buffer away and report "never announced a CDP
       * endpoint" — which names the symptom, not one fact about the cause. A
       * CI run failed exactly that way and the log had nothing in it: the page
       * console is empty because there is no page, and the process's own
       * output, the only witness, had been collected and dropped. A silent
       * launcher makes every launch failure look like the same launch failure.
       */
      const evidence = () => {
        const tail = buf.trim().split('\n').slice(-12).join('\n')
        return `\n  binary: ${CHROME}\n  stderr: ${tail || '(nic nie powiedział — sprawdź, czy to nie jest opakowanie snapa)'}`
      }
      const timer = setTimeout(
        () => reject(new Error(`${this.name}: Chromium never announced a CDP endpoint${evidence()}`)), 25_000)
      this.proc.stderr?.on('data', (chunk: Buffer) => {
        buf += chunk.toString()
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/)
        if (m) { clearTimeout(timer); resolve({ browserWs: m[1] }) }
      })
      this.proc.on('error', (e: any) => {
        // spawn itself failed — ENOENT on a path that `command -v` reported, or
        // EACCES. Reported as itself rather than as a 25-second silence.
        clearTimeout(timer)
        reject(new Error(`${this.name}: could not start Chromium (${e?.code ?? e?.message})${evidence()}`))
      })
      this.proc.on('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`${this.name}: Chromium exited (${code})${evidence()}`))
      })
    })
  }

  private onMessage(raw: string) {
    const msg = JSON.parse(raw)
    if (msg.method) for (const f of this.events) void Promise.resolve().then(() => f(msg)).catch((e) => this.console.push(`HARNESS EVENT ERROR: ${e?.message ?? e}`))
    if (msg.id && this.waiting.has(msg.id)) {
      const w = this.waiting.get(msg.id)!
      this.waiting.delete(msg.id)
      msg.error ? w.reject(new Error(`${this.name}: ${msg.error.message}`)) : w.resolve(msg.result)
      return
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const isCss = (v: any) => typeof v === 'string' && /^(color|font|background)\s*:/.test(v)
      const text = (msg.params.args ?? [])
        .map((a: any) => a.value ?? a.description ?? '')
        .filter((v: any) => !isCss(v))
        .join(' ')
      if (text.trim()) this.console.push(text.replace(/%c/g, '').trim())
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      this.console.push(`EXCEPTION: ${msg.params.exceptionDetails?.exception?.description ?? '?'}`)
    }
  }

  /** Send a command we do not expect an answer to (the browser dies mid-reply). */
  private fire(method: string, params: any = {}) {
    try { this.ws?.send(JSON.stringify({ id: this.next++, method, params })) } catch {}
  }

  send(method: string, params: any = {}, session = false): Promise<any> {
    const id = this.next++
    const payload: any = { id, method, params }
    if (session && this.sessionId) payload.sessionId = this.sessionId
    this.ws.send(JSON.stringify(payload))
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      setTimeout(() => { if (this.waiting.delete(id)) reject(new Error(`${this.name}: ${method} timed out`)) }, 30_000)
    })
  }

  /** Evaluate in the page and return the JSON value. */
  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', {
      expression: `(() => { ${expression} })()`,
      awaitPromise: true, returnByValue: true,
    }, true)
    if (r.exceptionDetails) throw new Error(`${this.name}: ${r.exceptionDetails.exception?.description ?? 'eval failed'}`)
    return r.result?.value
  }

  /** Freeze/thaw the tab (best effort: not every build allows it). */
  async freeze(frozen: boolean) {
    try { await this.send('Page.setWebLifecycleState', { state: frozen ? 'frozen' : 'active' }, true) } catch {}
  }

  /** Pull the network out from under the page — closes its relay socket for real. */
  async offline(cut: boolean): Promise<boolean> {
    try {
      await this.send('Network.enable', {}, true)
      await this.send('Network.emulateNetworkConditions', {
        offline: cut, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
      }, true)
      return true
    } catch { return false }
  }

  /**
   * Resize the viewport — layout rules that only apply at some widths need it.
   *
   * `phone` additionally turns on touch emulation, which is what makes
   * `(pointer:coarse)` match. Width alone is not a phone and the app knows it:
   * since 2026-09-19 the scan button asks for BOTH, so that a touchscreen
   * laptop and a narrow window are each refused on their own.
   */
  async resize(width: number, height: number, phone = false) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone }, true)
    await this.send('Emulation.setTouchEmulationEnabled', { enabled: phone }, true)
    await sleep(200)
  }

  async reload(url: string) {
    await this.send('Page.navigate', { url }, true)
    await sleep(1200)
  }

  /** Capture a PNG of the current page (Chromium only; a no-op elsewhere). */
  async screenshot(path: string) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' }, true)
    writeFileSync(path, Buffer.from(data, 'base64'))
  }

  async stop() {
    // ASK the browser to quit before signalling it. `proc.kill()` cannot be
    // relied on: a snap-confined Chromium refuses signals from a confined
    // parent with EPERM, and the old `try { ... } catch {}` turned that refusal
    // into silence — every run leaked a whole browser tree (two browsers, their
    // zygotes and renderers, well over half a gigabyte) that outlived the
    // harness, until enough runs had accumulated to take the machine down.
    // `Browser.close` travels the socket we have been driving all along, so it
    // needs no permission at all; the signal stays as the fallback, and if that
    // is refused too we SAY so instead of leaving it to be discovered in `free`.
    this.fire('Browser.close')
    const quit = await this.exited(3_000)
    // Close the CDP socket after: an open WebSocket keeps Node's event loop
    // alive, so without this the run printed PASS and then hung forever —
    // which in CI is a green result inside a timed-out job.
    try { this.ws?.close() } catch {}
    if (!quit) {
      try { this.proc.kill('SIGKILL') } catch (e: any) {
        console.log(`WARNING: ${this.name}: cannot signal Chromium (${e?.code ?? e})`)
      }
      if (!(await this.exited(2_000))) {
        console.log(`WARNING: ${this.name}: Chromium (pid ${this.proc.pid}) is STILL RUNNING — kill it by hand,`
          + ' leaked browsers from repeated runs are what exhausts this machine')
      }
    }
    try { rmSync(this.dir, { recursive: true, force: true }) } catch {}
  }

  /** True once the process is gone; false if it is still there after `ms`. */
  private exited(ms: number): Promise<boolean> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return Promise.resolve(true)
    return new Promise((res) => {
      const t = setTimeout(() => res(false), ms)
      this.proc.once('exit', () => { clearTimeout(t); res(true) })
    })
  }
}

/**
 * A Firefox instance driven over **WebDriver BiDi** — Firefox has spoken no CDP
 * since 129, and BiDi is what replaced it. Same shape as the CDP driver: spawn,
 * read the endpoint the browser prints on stderr, then JSON over a WebSocket.
 *
 * Two things about it are not obvious and both cost a debugging round:
 *
 *  - **The profile must live somewhere the snap can see.** Ubuntu's Firefox is a
 *    snap, and snap confinement hides dot-directories in $HOME, so a profile
 *    under `~/.cache/...` is silently unusable — Firefox falls back to the user's
 *    real profile, hits its lock, and prints "Firefox is already running".
 *    `~/snap/firefox/common` is inside the sandbox and works.
 *  - **BiDi returns structured values, not JSON.** `script.evaluate` answers with
 *    a RemoteValue tree ({type:'number', value:...}, objects as entry lists), so
 *    everything has to be turned back into plain data — see `plain()`.
 */
class Firefox extends Page {
  proc!: ChildProcess
  ws!: WebSocket
  dir!: string
  private context!: string
  private next = 1
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>()

  constructor(name: string) { super(name) }

  async start(url: string): Promise<void> {
    const snapCommon = join(homedir(), 'snap', 'firefox', 'common')
    const base = existsSync(snapCommon) ? snapCommon : tmpdir()
    this.dir = mkdtempSync(join(base, `ec-${this.name}-`))
    this.proc = spawn(FIREFOX, [
      ...(HEADFUL ? [] : ['--headless']),
      '--new-instance',
      '--profile', this.dir,
      '--remote-debugging-port', '0', // let it choose; we read the port it announces
      url,
    ], { stdio: ['ignore', 'ignore', 'pipe'] })

    const endpoint = await this.discover()
    this.ws = new WebSocket(endpoint)
    await new Promise<void>((res, rej) => {
      this.ws.addEventListener('open', () => res(), { once: true })
      this.ws.addEventListener('error', () => rej(new Error(`${this.name}: BiDi socket failed`)), { once: true })
    })
    this.ws.addEventListener('message', (ev: any) => this.onMessage(String(ev.data)))

    await this.send('session.new', { capabilities: {} })
    await this.send('session.subscribe', { events: ['log.entryAdded'] })
    // The context exists as soon as the window does, but "as soon as" is not
    // instant on a cold profile.
    for (let i = 0; ; i++) {
      const tree = await this.send('browsingContext.getTree', {})
      const ctx = tree.contexts?.[0]?.context
      if (ctx) { this.context = ctx; break }
      if (i > 40) throw new Error(`${this.name}: Firefox never opened a browsing context`)
      await sleep(250)
    }
  }

  /** Firefox prints `WebDriver BiDi listening on ws://...` on stderr. */
  private async discover(): Promise<string> {
    return new Promise((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error(`${this.name}: Firefox never announced a BiDi endpoint`)), 40_000)
      this.proc.stderr?.on('data', (chunk: Buffer) => {
        buf += chunk.toString()
        const m = buf.match(/WebDriver BiDi listening on (ws:\/\/\S+)/)
        if (m) { clearTimeout(timer); resolve(`${m[1]}/session`) }
      })
      this.proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`${this.name}: Firefox exited (${code})`)) })
    })
  }

  private onMessage(raw: string) {
    const msg = JSON.parse(raw)
    if (msg.id && this.waiting.has(msg.id)) {
      const w = this.waiting.get(msg.id)!
      this.waiting.delete(msg.id)
      msg.type === 'error' ? w.reject(new Error(`${this.name}: ${msg.error} ${msg.message ?? ''}`)) : w.resolve(msg.result)
      return
    }
    if (msg.type === 'event' && msg.method === 'log.entryAdded') {
      const isCss = (v: any) => typeof v === 'string' && /^(color|font|background)\s*:/.test(v)
      const args = (msg.params.args ?? []).map((a: any) => plain(a)).filter((v: any) => !isCss(v))
      const text = args.length ? args.join(' ') : (msg.params.text ?? '')
      if (String(text).trim()) this.console.push(String(text).replace(/%c/g, '').trim())
    }
  }

  send(method: string, params: any = {}): Promise<any> {
    const id = this.next++
    this.ws.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      setTimeout(() => { if (this.waiting.delete(id)) reject(new Error(`${this.name}: ${method} timed out`)) }, 30_000)
    })
  }

  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send('script.evaluate', {
      expression: `(() => { ${expression} })()`,
      target: { context: this.context },
      awaitPromise: true,
      serializationOptions: { maxObjectDepth: 5, maxDomDepth: 0 },
    })
    if (r.type === 'exception') throw new Error(`${this.name}: ${r.exceptionDetails?.text ?? 'eval failed'}`)
    return plain(r.result) as T
  }

  /** `phone` is ignored here: BiDi has no touch emulation, and no scenario
   *  that needs one runs on the Firefox side. */
  async resize(width: number, height: number, _phone = false) {
    await this.send('browsingContext.setViewport', { context: this.context, viewport: { width, height } })
    await sleep(200)
  }

  async reload(url: string) {
    await this.send('browsingContext.navigate', { context: this.context, url, wait: 'complete' })
    await sleep(1200)
  }

  async stop() {
    // Same lesson as the CDP driver: ask over the socket we already hold, and
    // say so out loud if the process still refuses to go.
    try { this.ws?.send(JSON.stringify({ id: this.next++, method: 'browser.close', params: {} })) } catch {}
    const quit = await this.exited(4_000)
    try { this.ws?.close() } catch {}
    if (!quit) {
      try { this.proc.kill('SIGKILL') } catch (e: any) {
        console.log(`WARNING: ${this.name}: cannot signal Firefox (${e?.code ?? e})`)
      }
      if (!(await this.exited(3_000))) {
        console.log(`WARNING: ${this.name}: Firefox (pid ${this.proc.pid}) is STILL RUNNING — kill it by hand,`
          + ' leaked browsers from repeated runs are what exhausts this machine')
      }
    }
    try { rmSync(this.dir, { recursive: true, force: true }) } catch {}
  }

  private exited(ms: number): Promise<boolean> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return Promise.resolve(true)
    return new Promise((res) => {
      const t = setTimeout(() => res(false), ms)
      this.proc.once('exit', () => { clearTimeout(t); res(true) })
    })
  }
}

/** BiDi RemoteValue -> plain JS. Objects arrive as entry lists, arrays as lists. */
function plain(v: any): any {
  if (!v || typeof v !== 'object') return v
  switch (v.type) {
    case 'undefined': case 'null': return null
    case 'string': case 'number': case 'boolean': case 'bigint': return v.value
    case 'array': case 'set': return (v.value ?? []).map(plain)
    case 'object': case 'map': return Object.fromEntries((v.value ?? []).map(([k, val]: any[]) => [plain(k), plain(val)]))
    default: return v.value ?? null
  }
}

const step = (msg: string) => console.log(`  - ${msg}`)
const scenario = (name: string) => console.log(`\n== ${name}`)

// The badge reads "Secure" now, not "EH-2 + ratchet" — plain language in the UI,
// the scheme in the tooltip. Assert on the CLASS as well, because `direct` is
// what the code sets only once a session is established: text is a label and
// labels get reworded, the class is the state.
// Every EH-2 wait below is 90 s, not 45: this is a LIVE relay and a real
// GossipSub mesh, so the number is a network budget, not a product promise.
//
// WARNING: It was widened after "switching to another contact and back" flaked, and
// widening did NOT fix that one — the console says why, and it is worth knowing
// before anybody widens it again: after the network-cut scenario the peer comes
// back under a NEW PeerId, and the initiator keeps attempting the old one while
// `msg2` arrives from the new one, until it gives up on a peer that is no longer
// announcing. That is a bug in peer replacement, not a slow handshake, and no
// timeout can paper over it.
const BADGE_GREEN = `const b = document.getElementById('e2e-badge');
  return b.classList.contains('direct') ? b.textContent : ''`
const send = (b: Page, text: string) => b.eval(`
  const i = document.getElementById('msg-input'); i.value = ${JSON.stringify(text)};
  document.getElementById('send').click(); return 1;
`)
const seen = (text: string) => `return document.getElementById('messages').textContent.includes(${JSON.stringify(text)})`

/**
 * Which two browsers to pair. `chromium,firefox` is the mixed run — the one that
 * says anything about ICE between different implementations.
 */
const PAIR = (process.env.BROWSERS ?? 'chromium,chromium').split(',').map((s) => s.trim().toLowerCase())
const makePage = (kind: string, name: string): Page => {
  if (kind === 'firefox') return new Firefox(name)
  if (kind === 'chromium' || kind === 'chrome') return new Browser(name)
  throw new Error(`unknown browser "${kind}" — use chromium or firefox`)
}

/**
 * The password every harness profile uses. The identity it seals is generated
 * per run in a throwaway browser profile, so this is a fixture, not a secret.
 */
const SOFT_PASS = 'harness-passphrase'

/**
 * Where a press of the profile button left us. Three outcomes, and the harness
 * has to tell them apart because two of them are silent: `ask` is the confirm
 * dialog for a name with no profile behind it — raised from INSIDE the awaited
 * handler, so the button stays disabled and the profile window stays open the
 * whole time it is up. Waiting on either of those alone therefore waits for
 * ever, which is exactly how this harness broke.
 */
type SoftStep = 'ask' | 'done' | 'form'

/** Press the profile button and report which of the three surfaces answered. */
async function pressSoftGo(b: Page, what: string): Promise<SoftStep> {
  await b.eval(`document.getElementById('soft-go').click(); return 1`)
  // PBKDF2 at a million rounds is seconds, not milliseconds — read the surface
  // that appears rather than assuming the press has finished.
  return b.waitFor<SoftStep>(what, `
    if (document.getElementById('ask-modal').classList.contains('open')) return 'ask';
    if (!document.getElementById('soft-modal').classList.contains('open')) return 'done';
    return document.getElementById('soft-go').disabled ? '' : 'form';
  `, 30_000)
}

/** Whatever the form is complaining about — a real message beats a timeout. */
async function softError(b: Page): Promise<string> {
  return b.eval<string>(`return document.getElementById('soft-msg').textContent || '(no message)'`)
}

/**
 * Open the software-profile modal and get through it.
 *
 * Two ways in, and they are different on purpose:
 *
 * - **"+ new profile"** says create, so the window opens in creation mode with
 *   an empty name and both password fields, and does NOT ask again whether to
 *   create — the click was the answer.
 * - **A name typed into the SIGN-IN window that does not exist** still gets the
 *   confirm dialog, because there it is far more likely to be a typo in an
 *   existing profile's name than a decision, and minting an identity silently
 *   presents as "my contacts are gone".
 *
 * The harness walks whichever surface appears rather than assuming one.
 */
/**
 * Storage names say nothing (lib/storenames.ts): no key in this browser may
 * carry a KID, a public key or a group id - in full or as the 8- and 12-character
 * prefixes the app prints. `extra` adds what only a scenario knows (group ids).
 */
async function noIdentityInNames(b: Page, needles: string[]) {
  const bad = await b.eval<string[]>(`
    const needles = ${JSON.stringify(needles.flatMap((n) => [n, n.slice(0, 12), n.slice(0, 8)]))};
    return Object.keys(localStorage).filter((k) => k.startsWith('ec-') && needles.some((n) => k.includes(n)));`)
  if (bad.length) throw new Error(`storage names still carry an identity: ${JSON.stringify(bad)}`)
}

async function softProfile(b: Page, handle: string) {
  // A browser that already holds this profile must OFFER it on the card, and be
  // driven the way a person would drive it — by clicking the row. That is the
  // whole point of the login screen, and clicking `go-soft` every time would
  // have left the list untested while looking perfectly green.
  const known = await b.eval<boolean>(`return !!localStorage.getItem('ec-soft-id-' + ${JSON.stringify(handle)})`)
  if (known) {
    await b.waitFor('the profile row on the login card', `
      const row = [...document.querySelectorAll('#login-profiles .pick')]
        .find((r) => r.textContent.includes(${JSON.stringify(handle)}));
      if (!row) return false;
      const m = document.getElementById('soft-modal');
      if (!m.classList.contains('open')) row.click();
      return m.classList.contains('open');
    `, 20_000)
  } else {
    // `go-soft` is in the static markup, so it exists before the bundle has run
    // and attached its handler: a single click can land on nothing at all and the
    // modal never opens. Click from inside the wait instead — `openSoftModal` is
    // idempotent, and this is the only signal that the page is genuinely wired.
    await b.waitFor('software modal', `
      const m = document.getElementById('soft-modal');
      if (!m.classList.contains('open')) document.getElementById('go-soft').click();
      return m.classList.contains('open');
    `, 20_000)
  }
  // "+ new profile" opens straight into creation mode, so the repeat field is
  // already there and is filled with the rest. When it is NOT there we are in
  // the sign-in window, and the confirm dialog below is the path.
  await b.eval(`
    document.getElementById('soft-name').value = ${JSON.stringify(handle)};
    document.getElementById('soft-pass').value = ${JSON.stringify(SOFT_PASS)};
    const p2 = document.getElementById('soft-pass2');
    if (!document.getElementById('soft-pass2-wrap').hidden) p2.value = ${JSON.stringify(SOFT_PASS)};
    return 1;
  `)

  const first = await pressSoftGo(b, 'the create prompt or a finished login')
  if (first === 'done') return
  if (first === 'form') throw new Error(`${b.name}: the profile form refused the name — ${await softError(b)}`)

  // Only the sign-in path reaches here: a name that does not exist, asked about.
  await b.eval(`document.getElementById('ask-yes').click(); return 1`)
  // Creation mode confirms the password, and the second field only exists once
  // that mode is on — filling it before the switch writes into a hidden input.
  await b.waitFor('creation mode', `return !document.getElementById('soft-pass2-wrap').hidden`, 10_000)
  await b.eval(`
    document.getElementById('soft-pass2').value = ${JSON.stringify(SOFT_PASS)};
    return 1;
  `)
  const second = await pressSoftGo(b, 'the profile to be created')
  if (second !== 'done') throw new Error(`${b.name}: the profile was not created — ${await softError(b)}`)
}

/** Log in with the software identity already in this profile's localStorage. */
async function login(b: Page, handle: string, hasContacts = true, hemAddr?: string) {
  await b.waitFor('login form', `return !!document.getElementById('go-soft')`)
  await hemFormGoesBack(b, hemAddr)
  await softProfile(b, handle)
  if (hasContacts) await b.waitFor('contact list', `return !!document.querySelector('#pane-contacts .contact')`, 30_000)
  else await b.waitFor('app shell', `return !!document.getElementById('app') && !document.getElementById('app').hidden`, 30_000)
}

/**
 * Opening the HEM form must not be a one-way door.
 *
 * Reported after the card was rebuilt: choosing HEM hid the profile list and
 * left no way back — the only exit was reloading the page, which is not a
 * control, it is a workaround. Checked on every login because it costs two
 * clicks and it is exactly the kind of thing a layout change breaks silently.
 */
async function hemFormGoesBack(b: Page, hemAddr?: string) {
  const shown = await b.eval<boolean>(`
    document.getElementById('go-hem').click();
    return !document.getElementById('hem-sec').hidden;
  `)
  if (!shown) throw new Error(`${b.name}: the HEM form did not open`)
  // The form starts at the last address a device answered on (ec-hem-url),
  // my.ence.do when there is none (lib/hemaddr.ts).
  if (hemAddr) {
    const addr = await b.eval<string>(`return document.getElementById('hsm').value`)
    if (addr !== hemAddr) throw new Error(`${b.name}: the HEM form starts at ${addr}, expected ${hemAddr}`)
    // ...and the browser's password manager may keep the pair (index.html).
    const ac = await b.eval<string>(`return document.getElementById('hsm').autocomplete + '/' + document.getElementById('pass').autocomplete`)
    if (ac !== 'username/current-password') throw new Error(`${b.name}: the HEM form is closed to the password manager (${ac})`)
  }
  const back = await b.eval<boolean>(`
    document.getElementById('hem-back').click();
    const sec = document.getElementById('hem-sec');
    const list = document.getElementById('login-profiles-sec');
    const empty = document.getElementById('login-empty-sec');
    return sec.hidden && (!list.hidden || !empty.hidden);
  `)
  if (!back) throw new Error(`${b.name}: no way back from the HEM form to the card`)
}

/** Click a contact by its visible name. */
async function openContact(b: Page, name: string) {
  await b.eval(`
    const el = [...document.querySelectorAll('#pane-contacts .contact')]
      .find((c) => c.textContent.includes(${JSON.stringify(name)}));
    if (!el) throw new Error('no contact ' + ${JSON.stringify(name)});
    el.click(); return 1;
  `)
}

/** One message each way — the check that a conversation is genuinely alive. */
async function roundTrip(A: Page, B: Page, tag: string) {
  const a = `A-${tag}-${Date.now().toString(36)}`
  await send(A, a)
  await B.waitFor(`A->B (${tag})`, seen(a), 25_000)
  const b = `B-${tag}-${Date.now().toString(36)}`
  await send(B, b)
  await A.waitFor(`B->A (${tag})`, seen(b), 25_000)
}

async function main() {
  const A = makePage(PAIR[0], 'A')
  const B = makePage(PAIR[1] ?? PAIR[0], 'B')
  const server = SERVE_LOCAL ? serveDist() : null
  if (server) step(`serving this checkout's web/dist on 127.0.0.1:${LOCAL_PORT}`)
  try {
    scenario('setup — two browsers, two identities, one room')
    step(`launching ${PAIR[0]} + ${PAIR[1] ?? PAIR[0]} on ${APP_URL}`)
    await Promise.all([A.start(A_URL), B.start(B_URL)])

    if (process.env.SHOT_LOGIN) { // capture the login node list (collapsed -> expanded)
      await A.resize(460, 760)
      await A.waitFor('login form', `return !!document.getElementById('go-soft')`)
      await A.eval(`localStorage.setItem('ec-nodes', JSON.stringify([
        {name:'bs1.onchato.com', addr:'/dns4/bs1.onchato.com/tcp/443/wss/http-path/%2Frelay/p2p/12D3KooWP6SpQxgc...', enabled:true},
        {name:'bs2.onchato.com', addr:'/dns4/bs2.onchato.com/tcp/443/wss/http-path/%2Frelay/p2p/12D3KooWJJJtAk9m6yTUdKwqUYpxcyWLZTVNgyrpZheyK161NT1y', enabled:true},
        {name:'vm-prywatna', addr:'/dns4/vm.local/tcp/443/wss/http-path/%2Frelay/p2p/12D3KooWXyZ789...', enabled:false}
      ])); return 1`)
      await A.reload(A_URL)
      await A.waitFor('login form', `return !!document.getElementById('go-soft')`)
      await A.eval(`document.getElementById('nodes-toggle').click(); return 1`)
      await sleep(350)
      await A.screenshot(`${process.env.SHOT_DIR ?? '/tmp'}/login-nodes.png`)
      step(`screenshot -> ${process.env.SHOT_DIR ?? '/tmp'}/login-nodes.png`)
      await A.eval(`localStorage.removeItem('ec-nodes'); return 1`) // don't leak demo nodes into the run
      await A.reload(A_URL)
    }

    for (const [b, handle] of [[A, 'sim-a'], [B, 'sim-b']] as const) {
      await b.waitFor('login form', `return !!document.getElementById('go-soft')`)
      // RELAY_NODE forces both browsers onto one node; RELAY_A / RELAY_B put each on
      // its own node (mesh test: do A on bs1 and B on bs2 meet through the --peers bridge?).
      const relay = (b === A ? process.env.RELAY_A : process.env.RELAY_B) ?? process.env.RELAY_NODE
      if (FAILOVER && b === A) {
        // A's first node is DEAD, the second is the working relay B is on. A must
        // fall through to it to meet B — proving 3b failover end-to-end.
        const working = relay ?? BS1 // B, unseeded, uses the app default = bs1
        await b.eval(`localStorage.setItem('ec-nodes', JSON.stringify([
          {name:'martwy', addr:${JSON.stringify(DEAD_RELAY)}, enabled:true},
          {name:'dobry', addr:${JSON.stringify(working)}, enabled:true}
        ])); return 1`)
      } else if (relay) {
        await b.eval(`localStorage.setItem('ec-nodes', JSON.stringify([{name:'test', addr:${JSON.stringify(relay)}, enabled:true}])); return 1`)
      }
      await softProfile(b, handle)
      await b.waitFor('app shell', `return document.getElementById('app') && !document.getElementById('app').hidden`, 30_000)
    }
    // Read from the app, not from storage: the profile on disk is sealed now,
    // and a harness that could still parse it out would mean the seal was not
    // doing its job. `__pub` is a deliberate hook — a public key is public.
    const pubA = await A.eval<string>(`return window.__pub`)
    const pubB = await B.eval<string>(`return window.__pub`)
    // Per-identity storage hangs off the identity's KID, not its handle (§4): a
    // handle is a caption two identities may share, and editing one used to
    // orphan everything stored under the old spelling. The harness derives it
    // with the APP'S OWN function rather than repeating the rule, or the two
    // would drift and this test would start seeding into nowhere — which is
    // exactly what it did when the namespace moved.
    const idA = await hemKid(new Uint8Array(Buffer.from(pubA, 'base64')))
    const idB = await hemKid(new Uint8Array(Buffer.from(pubB, 'base64')))
    step(`identities ready — A ${pubA.slice(0, 12)}... (${idA.slice(0, 8)})  B ${pubB.slice(0, 12)}... (${idB.slice(0, 8)})`)

    // A also gets a second, unreachable contact — the "switch away and back" test
    // needs somewhere to switch TO.
    const ghostPub = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 13) & 0xff)).toString('base64')
    // WARNING: The shipped default is relay-only since 0.5.48 (app.ts TRANSPORT_KEY),
    // and this harness is the ONLY thing that covers the direct plane at all —
    // Node has no RTCPeerConnection. So both browsers opt into `auto` here, the
    // way a user does in Settings; without it the WebRTC scenarios would pass by
    // never negotiating anything. The relay path is what everything else covers,
    // and `FAILOVER=1` / `?webrtc=0` still exercise it deliberately.
    for (const b of [A, B]) await b.eval(`localStorage.setItem('ec-transport', 'auto'); return 1`)
    // A remembers a HEM it signed in on before, B none: the form starts there / at my.ence.do.
    const HEM_SEEN = 'https://hem-sim-a.invalid'
    await A.eval(`localStorage.setItem('ec-hem-url', ${JSON.stringify(HEM_SEEN)}); return 1`)
    await Promise.all([A.reload(A_URL), B.reload(B_URL)])
    await Promise.all([login(A, 'sim-a', false, HEM_SEEN), login(B, 'sim-b', false, 'https://my.ence.do')])
    step('the HEM form starts at the last address used, my.ence.do when none')
    // Contacts go in the way a person adds them - the add window, a key typed
    // in - since 0.8.2 nothing reads a book planted in an older format.
    const addByKey = async (b: Page, name: string, pub: string) => {
      await b.eval(`document.getElementById('btn-add-peer').click();
        document.getElementById('add-name').value = ${JSON.stringify(name)};
        document.getElementById('add-pub').value = ${JSON.stringify(pub)};
        document.getElementById('add-save').click(); return 1`)
      await b.waitFor(`added ${name}: the "send your code back?" question`, `return document.getElementById('ask-modal').classList.contains('open')`, 15_000)
      await b.eval(`document.getElementById('ask-no').click(); return 1`)
      await b.waitFor(`${name} on the list`, `return [...document.querySelectorAll('#pane-contacts .contact')].some((e) => e.textContent.includes(${JSON.stringify(name)}))`, 15_000)
    }
    await addByKey(A, 'sim-b', pubB); await addByKey(A, 'ghost', ghostPub); await addByKey(B, 'sim-a', pubA)

    await Promise.all([openContact(A, 'sim-b'), openContact(B, 'sim-a')])

    // The book is sealed at rest (lib/localbook.ts): nobody reading this
    // browser's storage learns whom sim-a knows.
    const atRest = await A.eval<any>(`
      const n = window.__storeNames;
      const raw = localStorage.getItem(n.fixed.book) || '';
      let json = true; try { JSON.parse(raw) } catch { json = false }
      return { json, len: raw.length, names: /sim-b|ghost/.test(raw), key: raw.includes(${JSON.stringify(pubB)}) || raw.includes(${JSON.stringify(ghostPub)}),
               empty: !raw }`)
    if (atRest.empty || atRest.json || atRest.names || atRest.key) {
      throw new Error(`the contact book is not sealed at rest: ${JSON.stringify(atRest)}`)
    }
    step('contacts added in the window land sealed: no name or key of theirs in storage')
    await noIdentityInNames(A, [idA, idB, pubA, pubB, ghostPub])
    await noIdentityInNames(B, [idA, idB, pubA, pubB])
    step('no storage name carries a KID or a contact key')

    // The FIRST room after sign-in, and only the first: `#chat-view` starts
    // hidden, and `focus()` on an element inside a `display:none` ancestor does
    // nothing and reports nothing, so calling focusComposer before the reveal
    // failed SILENTLY — every later click worked because the pane was already
    // open (reported from a browser, 2026-09-23).
    //
    // The ORDER is asserted, not the focus. Headless Chromium reports
    // `(pointer: none)`, so the focus would never be taken here whatever the
    // code did, and an assertion on `activeElement` passes for the wrong
    // reason — it did, on the first attempt at this test. `focusComposer` says
    // out loud when it is called before its element is on screen, and that
    // line is what must never appear.
    scenario('the composer is never asked to take focus before it is on screen')
    const earlyFocus = A.console.filter((l) => l.includes('focusComposer: composer is not on screen'))
    if (earlyFocus.length)
      throw new Error(`focusComposer ran ${earlyFocus.length}x while #chat-view was still hidden`
        + ' — the call belongs after the pane is revealed, or the cursor is silently dropped'
        + ' on the first room of every session')
    step('the reveal comes first, so the cursor has somewhere to go')

    const [ba, bb] = await Promise.all([A.waitFor<string>('EH-2 on A', BADGE_GREEN, 90_000), B.waitFor<string>('EH-2 on B', BADGE_GREEN, 90_000)])
    step(`EH-2 established in both: "${ba.trim()}" / "${bb.trim()}"`)

    if (FAILOVER) {
      // A's first node is unreachable, so EH-2 could only complete over the
      // fallback — meeting B at all already proves failover. Confirm the network
      // panel agrees: the failover tag is up and the live node is 'dobry', not
      // the dead 'martwy'. waitFor throws on timeout, so it is the assertion.
      scenario('failover (3b): A behind a dead first node reached B via the fallback')
      await A.eval(`document.getElementById('btn-settings').click(); return 1`)
      await A.waitFor('the network panel shows failover to the working node', `
        const p = document.getElementById('net-box');
        const t = p ? p.textContent : '';
        return t.includes('failover') && /\\s*dobry/.test(t) && /\\s*martwy/.test(t);
      `, 15_000)
      step('A is on the fallback node (Settings -> Network: failover, dobry / martwy) — 3b end-to-end OK')
      await A.eval(`document.getElementById('btn-close-drawer').click(); return 1`) // back to the chat
    }

    let direct = false
    if (!GROUP_ONLY) {
    scenario('messages both ways, with delivery confirmations')
    await roundTrip(A, B, 'first')
    await A.waitFor('delivery mark on A', `return document.getElementById('messages').textContent.includes('dostarczone')`, 20_000)
    await B.waitFor('delivery mark on B', `return document.getElementById('messages').textContent.includes('dostarczone')`, 20_000)
    step('both sides show [ok] dostarczone (ack path works in a browser)')
    // The dot rule (lib/dotstate.ts): green = a secured channel AND the peer
    // answering now. On a live conversation both dots must be green.
    await A.waitFor('green dots on a live conversation', `
      const head = document.getElementById('peer-dot');
      const row = [...document.querySelectorAll('#pane-contacts .contact')].find((r) => r.textContent.includes('sim-b'));
      return head.classList.contains('ok') && !!row && row.querySelector('.dot').classList.contains('ok');
    `, 20_000)
    step('a live conversation shows green in the header and on the contact')

    // ---- links: found, but not clickable text -------------------------------
    // The security properties are the point, not the decoration. The URL must
    // stay OUTSIDE the anchor — a phishing link works by showing one thing and
    // going to another, and an inert address cannot disagree with its target —
    // and the anchor must not hand the destination a referrer or a window
    // handle back into a live session.
    scenario('a URL is offered, not embedded')
    const linkTok = `https://example.org/x-${Date.now().toString(36)}`
    await send(A, `zobacz ${linkTok} koniec`)
    await B.waitFor('the link message arrived', `
      return document.getElementById('messages').textContent.includes(${JSON.stringify(linkTok)});
    `, 25_000)
    const link = await B.eval<any>(`
      const rows = [...document.querySelectorAll('#messages .b-text')];
      const el = rows.reverse().find((r) => r.textContent.includes(${JSON.stringify(linkTok)}));
      if (!el) return { found: false };
      const a = el.querySelector('a.lnk');
      return {
        found: true,
        hasArrow: !!a,
        urlInsideAnchor: !!a && a.textContent.includes('example.org'),
        href: a ? a.getAttribute('href') : '',
        target: a ? a.getAttribute('target') : '',
        rel: a ? a.getAttribute('rel') : '',
        referrer: a ? a.getAttribute('referrerpolicy') : '',
        anchors: el.querySelectorAll('a').length,
      };
    `)
    if (!link.found) throw new Error('the link message was not rendered')
    if (!link.hasArrow) throw new Error('no arrow was offered for a plain https URL')
    if (link.urlInsideAnchor) throw new Error('the URL text is inside the anchor — it must stay inert')
    if (link.href !== linkTok) throw new Error(`arrow points at ${link.href}, not the URL in the message`)
    if (link.target !== '_blank') throw new Error('a link must not navigate away — it would tear down the session')
    if (!String(link.rel).includes('noopener') || !String(link.rel).includes('noreferrer')) throw new Error(`rel is "${link.rel}"`)
    if (link.referrer !== 'no-referrer') throw new Error(`referrerpolicy is "${link.referrer}"`)
    step('a plain URL gets one arrow, opens in a new tab, and leaks no referrer')

    // Clicking it must actually DO something. The attribute checks above all
    // passed on a build where the arrow was inert: the confirm dialog's markup
    // had not landed, the handler threw on a null element, and the click died
    // after preventDefault — no dialog, no navigation, no error anyone saw.
    // Asserting on the DOM a feature produces is not the same as asserting it works.
    const dialog = await B.eval<any>(`
      const rows = [...document.querySelectorAll('#messages .b-text')];
      const el = rows.reverse().find((r) => r.textContent.includes(${JSON.stringify(linkTok)}));
      el.querySelector('a.lnk').click();
      const m = document.getElementById('ask-modal');
      const open = document.getElementById('ask-open');
      return {
        shown: m.classList.contains('open'),
        scrim: document.getElementById('scrim').classList.contains('open'),
        openHref: open ? open.getAttribute('href') : null,
        openVisible: open ? !open.hidden : false,
        remember: !!document.getElementById('ask-remember'),
      };
    `)
    if (!dialog.shown || !dialog.scrim) throw new Error('clicking the arrow opened no confirm dialog')
    if (!dialog.openVisible) throw new Error('the confirm has no visible affirmative link')
    if (dialog.openHref !== linkTok) throw new Error(`the confirm links to ${dialog.openHref}`)
    if (!dialog.remember) throw new Error('the confirm offers no "do not ask again"')
    await B.eval(`document.getElementById('ask-no').click(); return 1`)
    step('clicking the arrow opens a confirm whose OWN link is the destination')

    // A scheme the message does not get to propose: rendered as text, no anchor.
    await send(A, 'klik javascript:alert(1) tutaj')
    await B.waitFor('the javascript: message arrived',
      `return document.getElementById('messages').textContent.includes('javascript:alert(1)')`, 25_000)
    const dangerous = await B.eval<number>(`
      const rows = [...document.querySelectorAll('#messages .b-text')];
      const el = rows.reverse().find((r) => r.textContent.includes('javascript:alert(1)'));
      return el ? el.querySelectorAll('a').length : -1;
    `)
    if (dangerous !== 0) throw new Error(`javascript: URL produced ${dangerous} anchor(s) — it must produce none`)
    step('a javascript: URL is shown as text and offered no arrow')

    // ---- the WebRTC self-test ------------------------------------------------
    // The reason this exists: "direct does not work" has two completely
    // different causes — a webview that cannot do WebRTC at all, and a network
    // that will not let it out — and one symptom, a grey transport badge. The
    // probe connects the page to ITSELF, so its verdict is about the platform
    // and cannot be spoiled by a firewall; only the STUN row is about the
    // network, and it is labelled that way.
    scenario('the WebRTC self-test separates the app from the network')
    // The harness runs with ?debug=1, which is exactly the condition the button
    // is now behind — it left the ordinary GUI once it had answered its
    // question, and this asserts it is still reachable where it belongs.
    const probeButton = await A.eval<any>(`
      const b = document.getElementById('btn-webrtc-probe');
      return { present: !!b, hidden: !b || b.hidden };
    `)
    if (!probeButton.present || probeButton.hidden) throw new Error('the self-test is unreachable under ?debug=1')
    await A.eval(`document.getElementById('btn-webrtc-probe').click(); return 1`)
    await A.waitFor('the self-test finished', `return !!window.__webrtcProbe`, 45_000)
    const rtc = await A.eval<any>(`
      const r = window.__webrtcProbe;
      const by = (id) => r.stages.find((s) => s.id === id);
      return {
        ok: r.ok,
        ids: r.stages.map((s) => s.id),
        loopback: by('loopback'),
        stun: by('stun'),
        rows: document.getElementById('diag-webrtc').textContent.split('\\n').length,
        caps: document.getElementById('diag-caps').textContent,
      };
    `)
    if (rtc.ids.join(',') !== 'construct,datachannel,sdp,ice,loopback,stun')
      throw new Error(`the probe skipped a stage: ${rtc.ids.join(',')}`)
    // Chromium can do WebRTC, so a red loopback here means the PROBE is broken,
    // not the browser — which is the only way this assertion can be wrong.
    if (!rtc.loopback.ok) throw new Error(`loopback failed in Chromium: ${rtc.loopback.error}`)
    if (!rtc.ok) throw new Error('the probe called this platform unfit for WebRTC — in Chromium')
    if (rtc.loopback.about !== 'platform' || rtc.stun.about !== 'network')
      throw new Error('a stage is filed under the wrong half — that distinction IS the feature')
    step('a byte crossed a DataChannel inside the page, with no network at all')
    // The boot report has always existed and has always gone to a debug log,
    // which in a packaged app is nowhere at all.
    if (!/X25519/.test(rtc.caps)) throw new Error('the platform report is not shown in Settings')
    step('and the platform report is readable in Settings, not just in the log')

    // ---- writing more than a line -------------------------------------------
    // Reported 2026-09-08: "longer forms are awkward to write". The composer is
    // a textarea now, and the two halves of that are exactly what a unit test
    // cannot see: the box has to actually get taller in a browser, and Enter
    // has to keep meaning Send on a keyboard while Shift+Enter stops meaning
    // it. A message with a newline in it also has to survive the trip and be
    // drawn as two lines on the other side.
    scenario('a message can be more than one line')
    const nlTok = `wiersze-${Date.now().toString(36)}`
    // One line against TWO, both measured after an input — not the resting box
    // against two. A touch target has a finger-sized floor taller than a line
    // of text, so the box at rest is not the box holding one line, and starting
    // from it compares two different things (which is exactly how this test
    // first failed).
    const grew = await A.eval<any>(`
      const i = document.getElementById('msg-input');
      const cs = getComputedStyle(i);
      i.value = ${JSON.stringify(nlTok)};
      i.dispatchEvent(new Event('input'));
      const one = i.getBoundingClientRect().height;
      i.value = ${JSON.stringify(nlTok)} + String.fromCharCode(10) + 'druga linia';
      i.dispatchEvent(new Event('input'));
      return { one, two: i.getBoundingClientRect().height, tag: i.tagName,
               line: cs.lineHeight, minH: cs.minHeight, pad: cs.paddingTop, scroll: i.scrollHeight };
    `)
    if (grew.tag !== 'TEXTAREA') throw new Error(`the composer is a <${grew.tag}>, not a textarea`)
    if (!(grew.two > grew.one + 8)) {
      throw new Error(`two lines did not make the box taller: ${JSON.stringify(grew)}`)
    }
    step(`the box grows with the text (${Math.round(grew.one)}px -> ${Math.round(grew.two)}px)`)

    const held = await A.eval<any>(`
      const i = document.getElementById('msg-input');
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
      return { text: i.value, rows: document.querySelectorAll('#messages .mrow').length };
    `)
    if (!held.text.includes(nlTok)) throw new Error('Shift+Enter emptied the composer — it sent')
    step('Shift+Enter breaks the line instead of sending')

    const beforeSend = await A.eval<number>(`return document.querySelectorAll('#messages .mrow').length`)
    const sentIt = await A.eval<any>(`
      const i = document.getElementById('msg-input');
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return { left: i.value, height: i.getBoundingClientRect().height,
               rows: document.querySelectorAll('#messages .mrow').length };
    `)
    if (sentIt.rows <= beforeSend) throw new Error('Enter did not send')
    if (sentIt.left !== '') throw new Error('Enter sent and left the text behind')
    if (!(sentIt.height < grew.two)) throw new Error('the box stayed tall after the message went')
    step('Enter sends, and the box goes back to one line')

    await B.waitFor('the two-line message arrived whole', `
      const row = [...document.querySelectorAll('#messages .b-text')]
        .find((t) => t.textContent.includes(${JSON.stringify(nlTok)}));
      // white-space: pre-wrap is what keeps the newline visible rather than
      // collapsed into a space: the text node must still hold it.
      return !!row && row.textContent.includes(String.fromCharCode(10));
    `, 20_000)
    step('and it reaches the other side as two lines, not one')

    const handle = await A.eval<any>(`
      const i = document.getElementById('msg-input'), b = document.getElementById('composer-grow');
      const shut = i.getBoundingClientRect().height;
      b.click();
      const open = i.getBoundingClientRect().height;
      const said = b.getAttribute('aria-expanded');
      b.click();
      return { shut, open, said, back: i.getBoundingClientRect().height };
    `)
    if (!(handle.open > handle.shut + 40)) throw new Error(`the handle did not open the box: ${handle.shut} -> ${handle.open}`)
    if (handle.said !== 'true') throw new Error('the handle does not say it is open')
    if (!(handle.back < handle.open)) throw new Error('the handle does not close again')
    step('and the handle opens the box on an empty composer, and shuts it again')

    // ---- a voice note --------------------------------------------------------
    // Recording is a MODE, and the first version did not say so: the button
    // armed itself, a chip appeared in the composer, and nothing on screen
    // explained what state the app was in or how to leave it. What is under
    // test now is the window — that it appears, that it counts, that stopping
    // offers the take back before it goes anywhere, and that discarding it
    // leaves nothing behind.
    scenario('recording says it is recording, and hands the take back before sending')
    const recOn = await A.eval<any>(`
      const b = document.getElementById('btn-voice');
      if (b.hidden) return { skipped: true };
      b.click();
      return new Promise((done) => setTimeout(() => done({
        open: document.getElementById('rec-modal').classList.contains('open'),
        clock: document.getElementById('rec-clock').textContent,
        stop: document.getElementById('rec-stop').textContent,
      }), 1300));
    `)
    if (recOn.skipped) {
      step('no microphone on this platform — the button is hidden, as designed')
    } else {
      if (!recOn.open) throw new Error('recording started without a window to show for it')
      if (recOn.clock === '0:00') throw new Error('the clock never moved')
      step(`the window is up and counting (${recOn.clock})`)

      const ready = await A.eval<any>(`
        document.getElementById('rec-stop').click();
        return new Promise((done) => setTimeout(() => done({
          open: document.getElementById('rec-modal').classList.contains('open'),
          send: document.getElementById('rec-stop').textContent,
          player: !!document.querySelector('#rec-preview .b-voice .v-play'),
          length: (document.querySelector('#rec-preview .b-voice .v-time') || {}).textContent,
          sent: document.querySelectorAll('#messages .b-file').length,
        }), 1200));
      `)
      if (!ready.open) throw new Error('stopping closed the window instead of offering the take')
      if (!ready.player) throw new Error('the take cannot be listened to before it is sent')
      if (ready.sent !== 0) throw new Error('stopping SENT the recording — stop is not send')
      step('stop offers a player and a Send, and has sent nothing yet')

      // How long does it say the take is? This is the check that was missing
      // when a seven-second note came back as "0:02" on the web and as twenty
      // hours in the desktop build: the window counted correctly and the player
      // beside it disagreed, and nothing here compared the two. The recording
      // above ran about 1.3 s, so anything outside a second or three is the old
      // guesswork returning.
      const shown = /^(\d+):(\d\d)$/.exec(String(ready.length ?? ''))
      const secs = shown ? Number(shown[1]) * 60 + Number(shown[2]) : NaN
      if (!(secs >= 1 && secs <= 4)) {
        throw new Error(`the player says the take is "${ready.length}" — the window counted ${recOn.clock}`)
      }
      step(`and the player agrees with the clock about how long it is (${ready.length})`)

      const gone = await A.eval<any>(`
        document.getElementById('rec-cancel').click();
        return new Promise((done) => setTimeout(() => done({
          open: document.getElementById('rec-modal').classList.contains('open'),
          chip: document.getElementById('attach-chip').hidden,
          sent: document.querySelectorAll('#messages .b-file').length,
        }), 400));
      `)
      if (gone.open || !gone.chip || gone.sent !== 0) throw new Error('a discarded recording left something behind')
      step('and discarding it leaves nothing — no window, no attachment, no message')
    }

    // ---- pasting a file ------------------------------------------------------
    // Needs no store, so it runs on every pass: what is proved here is that a
    // paste lands in the SAME composer state the clip produces. A shortcut path
    // that sent the file immediately would be a different product for the same
    // gesture, and nothing downstream would notice.
    scenario('a pasted image fills the composer the clip fills')
    const imgTok = `obraz-${Date.now().toString(36)}`
    const pasted = await A.eval<any>(`
      const c = document.createElement('canvas'); c.width = 60; c.height = 30;
      const g = c.getContext('2d'); g.fillStyle = '#0a7'; g.fillRect(0, 0, 60, 30);
      return new Promise((done) => c.toBlob((blob) => {
        const dt = new DataTransfer();
        dt.items.add(new File([blob], ${JSON.stringify('%TOK%.png')}, { type: 'image/png' }));
        document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        setTimeout(() => done({
          chip: !document.getElementById('attach-chip').hidden,
          name: document.getElementById('attach-name').textContent,
          thumb: !document.getElementById('attach-thumb').hidden,
          sent: document.querySelectorAll('#messages .b-file').length,
        }), 50);
      }, 'image/png'));
    `.replace(/%TOK%/g, imgTok))
    if (!pasted.chip) throw new Error('a pasted image did not fill the composer chip')
    if (!pasted.name.includes(imgTok)) throw new Error(`the chip names the wrong file: ${pasted.name}`)
    if (!pasted.thumb) throw new Error('the chip shows no thumbnail for a pasted image')
    step('a pasted image fills the same chip the clip fills, with a thumbnail')

    await A.eval(`document.getElementById('attach-drop').click(); return 1`)
    const dropped = await A.eval<any>(`
      return { chip: document.getElementById('attach-chip').hidden,
               thumb: document.getElementById('attach-thumb').hidden };
    `)
    if (!dropped.chip || !dropped.thumb) throw new Error('dropping the chip left the thumbnail behind')
    step('and dropping it clears the chip and the thumbnail with it')

    // ---- files: encrypted here, opaque there, readable only with the key ----
    // Skipped without a node to proxy to, because the point is the round trip:
    // a stub store would prove the UI moves and nothing about what the store
    // can see.
    if (IPFS_RPC) {
      scenario('a file goes out encrypted and comes back readable')
      const fileTok = `plik-${Date.now().toString(36)}`
      const body = `TAJNE-${fileTok}-${'x'.repeat(3000)}`
      await A.eval(`
        const dt = new DataTransfer();
        dt.items.add(new File([${JSON.stringify(body)}], ${JSON.stringify(fileTok + '.txt')}, { type: 'text/plain' }));
        const i = document.getElementById('file-input');
        i.files = dt.files; i.dispatchEvent(new Event('change'));
        return 1;
      `)
      // Picking must NOT send — the clip only chooses. Easy to regress back to
      // send-on-pick, and nothing downstream would notice: the file would still
      // arrive, just without whatever caption was going to be typed.
      const picked = await A.eval<any>(`
        return {
          chip: !document.getElementById('attach-chip').hidden,
          name: document.getElementById('attach-name').textContent,
          size: document.getElementById('attach-size').textContent,
          bubbles: document.querySelectorAll('#messages .b-file').length,
        };
      `)
      if (picked.bubbles !== 0) throw new Error('picking a file sent it — the clip must only pick')
      if (!picked.chip) throw new Error('picking a file left the composer chip hidden')
      if (!picked.name.includes(fileTok)) throw new Error(`the chip names the wrong file: ${picked.name}`)
      if (!/\d/.test(picked.size)) throw new Error(`the chip shows no size: ${JSON.stringify(picked.size)}`)
      step('picking a file fills the chip and sends nothing')

      // The caption is typed AFTER picking, which is the order the change buys:
      // under send-on-pick this text could never have ridden with the file.
      const cleared = await A.eval<any>(`
        document.getElementById('msg-input').value = 'podpis do pliku';
        document.getElementById('send').click();
        return { chip: document.getElementById('attach-chip').hidden,
                 input: document.getElementById('msg-input').value };
      `)
      if (!cleared.chip || cleared.input !== '') throw new Error('Send left the composer holding the file or the caption')
      step('Send hands off the file and empties the composer')

      await B.waitFor('the file bubble arrived', `
        return [...document.querySelectorAll('#messages .b-file .f-name')]
          .some((n) => n.textContent.includes(${JSON.stringify(fileTok)}));
      `, 40_000)
      step('the recipient sees the file, named and sized')

      // Fetch and decrypt on the receiving side, through the same path the UI
      // uses. Reading the plaintext back is what proves the key travelled in
      // the envelope and the blob was useless without it.
      const got = await B.eval<any>(`
        const row = [...document.querySelectorAll('#messages .b-file')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(fileTok)}));
        const cid = window.__lastFileCid;
        return { size: row.querySelector('.f-sub').textContent, hasAction: !!row.querySelector('.f-act') };
      `)
      if (!got.hasAction) throw new Error('the file bubble offers no download')
      step('and a download action, with the size the sender saw')

      // A caption travels WITH the file, in one envelope, so it lands in the
      // same bubble — and that bubble must be reactable like any other, which
      // it was not: appendFile built neither a reactions container nor an entry
      // for an incoming reaction to find.
      const bubble = await B.eval<any>(`
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(fileTok)}));
        return {
          caption: (row.querySelector('.b-caption') || {}).textContent || '',
          hasReactions: !!row.querySelector('.b-reactions'),
          hasReactBar: !!row.querySelector('.b-react button'),
          oneBubble: row.querySelectorAll('.bubble').length,
        };
      `)
      if (!bubble.caption.includes('podpis')) throw new Error(`caption missing: ${JSON.stringify(bubble.caption)}`)
      if (bubble.oneBubble !== 1) throw new Error('file and caption were not one message')
      if (!bubble.hasReactions || !bubble.hasReactBar) throw new Error('the file bubble cannot be reacted to')
      step('the caption is in the same bubble, and the bubble takes reactions')

      // Delivery. The engine confirmed and tracked files all along, but the
      // bubble drew no marker, so every confirmation was looked up in `stateEls`
      // and dropped -- taking the resend button with it, which is the half that
      // lost files outright. The wait is the assertion: it has to REACH
      // delivered, not merely have a marker.
      await A.waitFor('the sent file is confirmed delivered', `
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(fileTok)}));
        const st = row && row.querySelector('.b-state');
        return !!st && /dostarcz|delivered/i.test(st.textContent || '');
      `, 40_000)
      step('the sender is told the file was delivered, as it is for a sentence')

      // The SENDER's own bubble, which is the half that was broken: it is drawn
      // before the message has an id, because the send has not happened yet, so
      // the reaction bar was never attached. Received files were fine, which is
      // what made this look like a problem with expired files — by the time
      // anyone tried, five minutes had gone by.
      // Having the bar is not the same as being able to OPEN it, and that gap
      // is what shipped: the bar is `display:none` until a press adds `.tapped`
      // (attachReveal), and the sending path attached the bar without the
      // reveal. So this presses the bubble and actually reacts, rather than
      // asking whether the buttons exist.
      const mine = await A.eval<any>(`
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(fileTok)}));
        if (!row) return { found: false };
        row.querySelector('.bubble').click();
        const bar = row.querySelector('.b-react');
        return { found: true, mid: row.dataset.mid, hasAct: row.classList.contains('has-act'),
                 tapped: row.classList.contains('tapped'),
                 barShown: !!bar && getComputedStyle(bar).display !== 'none',
                 slot: !!row.querySelector('.b-reactions') };
      `)
      if (!mine.found) throw new Error('the sender has no bubble for the file it just sent')
      if (!mine.mid) throw new Error('the sender\'s file bubble carries no message id')
      if (!mine.slot || !mine.hasAct) throw new Error('the sender\'s file bubble was never wired for reactions')
      if (!mine.tapped || !mine.barShown) throw new Error('pressing the sender\'s file bubble does not open its controls')
      const sentReact = await A.eval<any>(`
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(fileTok)}));
        row.querySelector('.b-more').click();
        const first = document.getElementById('emoji-pop').querySelector('[data-emoji]');
        const emoji = first.getAttribute('data-emoji');
        first.click();
        return { emoji };
      `)
      await B.waitFor('the reaction on our own file reached the other side', `
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(fileTok)}));
        return !!row && !!row.querySelector('.rchip');
      `, 25_000)
      step(`and the sender can react to its own file too: ${sentReact.emoji} crossed`)

      // The store must not be able to read it: fetch the raw blob and look.
      const leaked = await B.eval<boolean>(`
        return fetch('/f/' + window.__lastFileCid)
          .then((r) => r.arrayBuffer())
          .then((b) => new TextDecoder().decode(b).includes('TAJNE'));
      `)
      if (leaked) throw new Error('the blob in the store contains plaintext')
      step('the blob in the store carries no plaintext')

      // ---- an image that arrives is not an image that is fetched -----------
      // Our own image previews for free — we hold the bytes. Somebody else's
      // must NOT be fetched until it is asked for, because showing an image IS
      // downloading it, and nobody asked.
      scenario('an incoming image waits to be asked for')
      const imgTok2 = `obraz-${Date.now().toString(36)}`
      await A.eval(`
        const c = document.createElement('canvas'); c.width = 60; c.height = 30;
        const g = c.getContext('2d'); g.fillStyle = '#0a7'; g.fillRect(0, 0, 60, 30);
        return new Promise((done) => c.toBlob((blob) => {
          const dt = new DataTransfer();
          dt.items.add(new File([blob], ${JSON.stringify('%TOK%.png')}, { type: 'image/png' }));
          document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
          setTimeout(() => done(1), 50);
        }, 'image/png'));
      `.replace(/%TOK%/g, imgTok2))
      await A.eval(`document.getElementById('send').click(); return 1`)
      await A.waitFor('the sender drew its own image', `
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(imgTok2)}));
        return !!(row && row.querySelector('.b-thumb'));
      `, 20_000)
      const senderShot = await A.eval<any>(`
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(imgTok2)}));
        return { src: row.querySelector('.b-thumb').src.slice(0, 5), see: !!row.querySelector('.f-see') };
      `)
      if (senderShot.src !== 'blob:') throw new Error(`the sender's preview is not a local blob: ${senderShot.src}`)
      if (senderShot.see) throw new Error('the sender was offered Show for a picture it is already looking at')
      step('the sender sees it immediately, from the bytes it already holds')

      await B.waitFor('the image bubble arrived', `
        return [...document.querySelectorAll('#messages .b-file .f-name')]
          .some((n) => n.textContent.includes(${JSON.stringify(imgTok2)}));
      `, 40_000)
      const waiting = await B.eval<any>(`
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(imgTok2)}));
        return { thumb: !!row.querySelector('.b-thumb'), see: !!row.querySelector('.f-see'),
                 act: !!row.querySelector('.f-act') };
      `)
      if (waiting.thumb) throw new Error('an incoming image was fetched and drawn without being asked for')
      if (!waiting.see) throw new Error('an incoming image offers no way to show it')
      if (!waiting.act) throw new Error('Show replaced Download instead of joining it')
      step('the recipient is offered Show, and nothing was fetched yet')

      await B.eval(`
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(imgTok2)}));
        row.querySelector('.f-see').click();
        return 1;
      `)
      await B.waitFor('the recipient asked, and got the picture', `
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(imgTok2)}));
        const img = row.querySelector('.b-thumb');
        return !!img && img.src.startsWith('blob:') && !row.querySelector('.f-see');
      `, 40_000)
      step('one click fetches, decrypts and draws it — and Download stays')

      // The picture, full screen (asked for 2026-09-26): the same blob, no
      // second fetch, and Escape (Back on a phone) closes it without leaving.
      const lbOpen = await B.eval<any>(`
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(imgTok2)}));
        const thumb = row.querySelector('.b-thumb');
        const before = location.href;
        thumb.click();
        const lb = document.getElementById('lightbox'), img = document.getElementById('lb-img');
        const r = img.getBoundingClientRect();
        return { shown: !lb.hidden, same: img.src === thumb.src, name: document.getElementById('lb-name').textContent,
                 full: Math.round(lb.getBoundingClientRect().width) === innerWidth, drawn: r.width > 0 && r.height > 0,
                 barOpen: row.classList.contains('tapped'), url: location.href === before };
      `)
      if (!lbOpen.shown || !lbOpen.same || !lbOpen.full || !lbOpen.drawn) throw new Error(`tapping the picture did not show it full screen: ${JSON.stringify(lbOpen)}`)
      if (!lbOpen.name.includes(imgTok2)) throw new Error(`the viewer names another file: ${lbOpen.name}`)
      if (lbOpen.barOpen) throw new Error('tapping the picture also popped the bubble bar')
      await B.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1`)
      await B.waitFor('Escape closes the viewer', `return document.getElementById('lightbox').hidden`, 5_000)
      const lbAfter = await B.eval<any>(`return { rows: document.querySelectorAll('#messages .mrow').length, src: document.getElementById('lb-img').getAttribute('src') }`)
      if (!lbAfter.rows || lbAfter.src) throw new Error(`closing the viewer lost the conversation or kept the picture: ${JSON.stringify(lbAfter)}`)
      step('a tap shows the picture full screen, Escape closes it, the conversation stays')

      // ---- and the voice note the SENDER just sent -------------------------
      // Reported from a phone (0.5.58): "recording works, but I cannot listen
      // to it after sending — there is no such option". The bubble is drawn
      // while the file is still uploading, and a file with no cid has no
      // preview to draw; nothing painted one once the upload finished, so the
      // player only ever appeared after leaving the room and coming back. An
      // audio file rather than a real recording: what is under test is the
      // bubble, and a headless browser's microphone is silence anyway.
      scenario('a voice note can be played back by the person who sent it')
      const voxTok = `glos-${Date.now().toString(36)}`
      await A.eval(`
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(2048)], ${JSON.stringify('%TOK%.webm')}, { type: 'audio/webm' }));
        const i = document.getElementById('file-input');
        i.files = dt.files; i.dispatchEvent(new Event('change'));
        document.getElementById('send').click();
        return 1;
      `.replace(/%TOK%/g, voxTok))
      await A.waitFor('the sender got a player for its own voice note', `
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(voxTok)}));
        return !!(row && row.querySelector('.b-voice .v-play'));
      `, 40_000)
      const ownVox = await A.eval<any>(`
        const row = [...document.querySelectorAll('#messages .mrow')]
          .find((r) => (r.querySelector('.f-name') || {}).textContent?.includes(${JSON.stringify(voxTok)}));
        return { players: row.querySelectorAll('.b-voice').length,
                 see: !!row.querySelector('.f-see'),
                 act: (row.querySelector('.f-act') || {}).textContent };
      `)
      if (ownVox.players !== 1) throw new Error(`the sender's bubble holds ${ownVox.players} players`)
      if (ownVox.see) throw new Error('the sender was offered Play for a note it can already play')
      if (!/Pobierz|Download/.test(String(ownVox.act))) throw new Error(`the file action says "${ownVox.act}"`)
      step('the player is there as soon as the upload finishes, without leaving the room')

      // Several photos in one pick (a colleague's request, 2026-09-25). The
      // chip carries the first and a count; Send makes one bubble per file, in
      // pick order, with the caption on the first only.
      scenario('several files picked at once go out as one album')
      const multiTok = `multi-${Date.now().toString(36)}`
      const chip = await A.eval<any>(`
        const dt = new DataTransfer();
        for (const n of [1, 2, 3]) dt.items.add(new File([new Uint8Array(500 * n)], '%TOK%-' + n + '.jpg', { type: 'image/jpeg' }));
        const i = document.getElementById('file-input');
        i.files = dt.files; i.dispatchEvent(new Event('change'));
        return { multiple: i.multiple, name: document.getElementById('attach-name').textContent,
                 size: document.getElementById('attach-size').textContent };
      `.replace(/%TOK%/g, multiTok))
      if (!chip.multiple) throw new Error('the file picker does not allow several files')
      if (!chip.name.includes(multiTok + '-1') || !/\+2/.test(chip.size)) throw new Error(`the chip does not say two more files come along: ${JSON.stringify(chip)}`)
      step('the chip shows the first file and "+2"')
      await A.eval(`
        document.getElementById('msg-input').value = 'trzy zdjecia';
        document.getElementById('send').click();
        return 1;
      `)
      await B.waitFor('all three files arrived', `
        return [...document.querySelectorAll('#messages .b-file .f-name')]
          .filter((n) => n.textContent.includes(${JSON.stringify(multiTok)})).length === 3;
      `, 40_000)
      // One pick is one ALBUM (SPEC.md 7.4, 2026-09-26): each file is
      // still its own message, but the other side draws them as ONE bubble.
      const multi = await B.eval<any>(`
        const rows = [...document.querySelectorAll('#messages .mrow')]
          .filter((r) => r.textContent.includes(${JSON.stringify(multiTok)}));
        const r = rows[0];
        return { rows: rows.length, album: !!r?.querySelector('.b-album'),
                 names: [...(r?.querySelectorAll('.alb-cell .f-name') ?? [])].map((n) => n.textContent.slice(-5)),
                 caps: [...(r?.querySelectorAll('.b-caption') ?? [])].map((c) => c.textContent) };
      `)
      if (multi.rows !== 1 || !multi.album) throw new Error(`the three files are not one album bubble: ${JSON.stringify(multi)}`)
      if (multi.names.join() !== '1.jpg,2.jpg,3.jpg') throw new Error(`the album's files are out of order: ${JSON.stringify(multi)}`)
      if (multi.caps.length !== 1 || multi.caps[0] !== 'trzy zdjecia') throw new Error(`the album does not carry the caption once: ${JSON.stringify(multi)}`)
      step('one album bubble on the other side: three files in pick order, one caption')
      await A.waitFor('the album says delivered once every file is', `
        const r = [...document.querySelectorAll('#messages .mrow')].find((x) => x.textContent.includes(${JSON.stringify(multiTok)}));
        const s = r && r.querySelector('.alb-state');
        return !!s && s.textContent.includes('dostarczone') && !s.textContent.includes(' z ');
      `, 40_000)
      step('the sender sees one delivery line for the whole album')
      // The viewer walks the album: the sender holds all three pictures.
      await A.waitFor('the sender has the album thumbnails', `
        const r = [...document.querySelectorAll('#messages .mrow')].find((x) => x.textContent.includes(${JSON.stringify(multiTok)}));
        return !!r && r.querySelectorAll('.b-album .b-thumb').length === 3;
      `, 20_000)
      const walk = await A.eval<any>(`
        const r = [...document.querySelectorAll('#messages .mrow')].find((x) => x.textContent.includes(${JSON.stringify(multiTok)}));
        r.querySelector('.b-album .b-thumb').click();
        const first = document.getElementById('lb-size').textContent, n1 = document.getElementById('lb-name').textContent;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        const second = document.getElementById('lb-size').textContent, n2 = document.getElementById('lb-name').textContent;
        const next = !document.getElementById('lb-next').hidden;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return { first, second, n1, n2, next, closed: document.getElementById('lightbox').hidden };
      `)
      if (!walk.first.startsWith('1 / 3') || !walk.second.startsWith('2 / 3') || !walk.n2.endsWith('2.jpg') || !walk.next || !walk.closed)
        throw new Error(`the viewer does not walk the album: ${JSON.stringify(walk)}`)
      step('the viewer walks the album: 1 / 3, then 2 / 3')
    }

    // ---- replying, and correcting -------------------------------------------
    // Both features are conventions ABOUT a message that only exist once two
    // real clients agree on them, and both have a property that unit tests
    // cannot reach: the quote resolves the author against the READER's own
    // contact book, and a correction has to replace text that is already on
    // somebody else's screen.
    // The bubble's own controls: revealed by PRESSING it — the same gesture on
    // a mouse as on a finger since 0.5.47 — with the emoji behind one opener.
    // Both halves are invisible to a unit test: the reveal is a CSS class the
    // browser has to actually apply, and the picker is a popover positioned
    // against the viewport.
    scenario('pressing a message shows what can be done with it')
    const actTok = `akcje-${Date.now().toString(36)}`
    await send(A, actTok)
    await A.waitFor('the message is on screen', seen(actTok), 20_000)
    const acts = await A.eval<any>(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(actTok)}));
      if (!row) return { found: false };
      const bar = row.querySelector('.b-react');
      const before = getComputedStyle(bar).display;
      row.querySelector('.bubble').click();
      const after = getComputedStyle(bar).display;
      return { found: true, before, after, tapped: row.classList.contains('tapped'),
               emojiButtons: bar.querySelectorAll('button').length,
               opener: !!bar.querySelector('.b-more'), stamp: row.querySelector('.b-meta').textContent };`)
    if (!acts.found) throw new Error('the message never rendered')
    if (acts.before !== 'none') throw new Error(`the bar was visible before the press (display:${acts.before})`)
    if (acts.after === 'none') throw new Error('pressing the bubble did not reveal the bar')
    if (!acts.opener) throw new Error('no reaction opener on the bar')
    // reply + edit + pin + the one opener — the four emoji used to sit here too.
    if (acts.emojiButtons > 4) throw new Error(`the bar still carries ${acts.emojiButtons} buttons`)
    // WARNING: The meta line is the stamp AND the delivery state ("21:27 | wysyłam..."),
    // so match the head of it, not the whole string.
    if (/UTC/.test(acts.stamp) || !/^\d\d:\d\d(\s|$)/.test(String(acts.stamp).trim())) {
      throw new Error(`the stamp is not a local clock time: ${JSON.stringify(acts.stamp)}`)
    }
    step('the bar was hidden, the press revealed it, and the stamp is local time')

    // WARNING: Measure the OPEN picker before picking: the pick closes it, so reading
    // `hidden` after the click reports "it never opened".
    const opened = await A.eval<any>(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(actTok)}));
      row.querySelector('.b-more').click();
      const pop = document.getElementById('emoji-pop');
      const r = pop.getBoundingClientRect();
      return { open: !pop.hidden, count: pop.querySelectorAll('[data-emoji]').length,
               onScreen: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
               rect: Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) };`)
    if (!opened.open) throw new Error('the opener did not open the picker')
    if (!opened.onScreen) throw new Error(`the picker opened outside the viewport (${opened.rect})`)
    if (opened.count < 8) throw new Error(`the picker offers only ${opened.count} emoji`)
    const picked = await A.eval<any>(`
      const pop = document.getElementById('emoji-pop');
      const first = pop.querySelector('[data-emoji]');
      const emoji = first.getAttribute('data-emoji');
      first.click();
      return { closed: pop.hidden, emoji, count: ${opened.count} };`)
    if (!picked.closed) throw new Error('picking an emoji left the picker open')
    await B.waitFor('the reaction reached B', `
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(actTok)}));
      return !!row && !!row.querySelector('.rchip');
    `, 25_000)
    step(`the picker opened on screen, ${opened.count} emoji, and ${picked.emoji} reached the other side`)

    scenario('a reply carries the message it answers')
    const quoted = `cytat-${Date.now().toString(36)}`
    await send(B, quoted)
    await A.waitFor('the message to reply to reached A', seen(quoted), 25_000)
    await A.eval(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(quoted)}));
      if (!row) throw new Error('no row to reply to');
      row.querySelector('.b-reply').click(); return 1`)
    await A.waitFor('the composer says A is replying',
      `return !document.getElementById('reply-bar').hidden`, 10_000)
    const replyTok = `odp-${Date.now().toString(36)}`
    await send(A, replyTok)
    await B.waitFor('the reply reached B', seen(replyTok), 25_000)
    const quote = await B.eval<any>(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(replyTok)}));
      if (!row) return { found: false };
      const q = row.querySelector('.b-quote');
      return { found: true, hasQuote: !!q, text: q ? q.textContent : '',
               who: q ? (q.querySelector('.q-who') || {}).textContent || '' : '' };`)
    if (!quote.found) throw new Error('the reply was not rendered on B')
    if (!quote.hasQuote) throw new Error('the reply arrived without its quote')
    if (!String(quote.text).includes(quoted)) throw new Error(`the quote says "${quote.text}", not the message it answers`)
    // B wrote the quoted message, so B's own client must resolve the author hint
    // to itself. This is the half a codec test cannot check: the name is never
    // on the wire, it is looked up per reader.
    if (quote.who !== 'Ty') throw new Error(`the quoted author reads "${quote.who}" on B's screen, not "Ty"`)
    step('the reply arrived quoting B\'s message, attributed by B\'s own client')
    const barCleared = await A.eval<boolean>(`return document.getElementById('reply-bar').hidden`)
    if (!barCleared) throw new Error('the reply strip is still open after sending')
    step('the strip closes on send — one pick answers one message')

    scenario('a correction replaces the text on both sides')
    const typo = `pomylka-${Date.now().toString(36)}`
    await send(A, typo)
    await B.waitFor('the message to correct reached B', seen(typo), 25_000)
    await A.eval(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(typo)}));
      if (!row) throw new Error('no row to edit');
      const b = row.querySelector('.b-edit');
      if (!b) throw new Error('own message has no edit control');
      b.click(); return 1`)
    await A.waitFor('the composer is in edit mode', `
      return !document.getElementById('reply-bar').hidden
        && document.getElementById('reply-who').textContent.includes('Edytujesz')`, 10_000)
    const fixed = `poprawione-${Date.now().toString(36)}`
    await send(A, fixed)
    await B.waitFor('B is reading the corrected text, not the old one', `
      const t = document.getElementById('messages').textContent;
      return t.includes(${JSON.stringify(fixed)}) && !t.includes(${JSON.stringify(typo)})`, 25_000)
    const marked = await B.eval<boolean>(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(fixed)}));
      return !!row && !!row.querySelector('.edited-mark')`)
    if (!marked) throw new Error('the corrected bubble on B carries no "edytowano" mark')
    step('the old text is gone on the other side, and the bubble says it was edited')
    // The point of doing this in a 1:1 at all: the sender is TOLD. A correction
    // that never arrived stays "wysyłam poprawkę..." and then goes red — so the
    // absence of both is what proves this one landed.
    await A.waitFor('A is told the correction arrived', `
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(fixed)}));
      const m = row && row.querySelector('.edited-mark');
      return !!m && !m.classList.contains('warn') && !m.textContent.includes('wysyłam poprawkę')`, 25_000)
    step('the sender got the acknowledgement for the correction itself')

    scenario('consecutive messages from one person read as one block')
    // Signal's shape (the user's call, 2026-10-08): 2 px between one person's
    // messages instead of 12, the time only under the last - unless a bubble has
    // more to say. The corrected message above is A's too and just as recent, so
    // it joins this block, and its "edytowano" must survive the hidden meta.
    const burst = [1, 2, 3].map((i) => `seria${i}-${Date.now().toString(36)}`)
    for (const t of burst) await send(A, t)
    await B.waitFor('the burst reached B', seen(burst[2]), 25_000)
    const blk = await B.eval<any>(`
      const rows = [...document.querySelectorAll('#messages .mrow')];
      const find = (t) => rows.find((r) => r.textContent.includes(t));
      const rs = ${JSON.stringify(burst)}.map(find);
      if (rs.some((r) => !r)) return { found: false };
      const box = (r) => r.querySelector('.bubble').getBoundingClientRect();
      const metaShown = (r) => getComputedStyle(r.querySelector('.bubble > .b-meta')).display !== 'none';
      const edited = find(${JSON.stringify(fixed)});
      return { found: true,
        cls: rs.map((r) => ['g-first', 'g-mid', 'g-last'].filter((c) => r.classList.contains(c)).join('')),
        gaps: [box(rs[1]).top - box(rs[0]).bottom, box(rs[2]).top - box(rs[1]).bottom],
        meta: rs.map(metaShown),
        editedInBlock: !!edited && edited.classList.contains('g-first') || !!edited && edited.classList.contains('g-mid'),
        editedMeta: !!edited && metaShown(edited),
        title: rs[1].querySelector('.bubble').title };`)
    if (!blk.found) throw new Error('the burst was not rendered on B')
    if (blk.cls[2] !== 'g-last' || !blk.cls[0] || !blk.cls[1]) throw new Error(`the burst is not one block: ${JSON.stringify(blk)}`)
    if (blk.gaps.some((g: number) => g < 0 || g > 4)) throw new Error(`the bubbles are not 2 px apart: ${JSON.stringify(blk)}`)
    if (blk.meta[0] || blk.meta[1] || !blk.meta[2]) throw new Error(`the time is not only under the last: ${JSON.stringify(blk)}`)
    if (!blk.title) throw new Error(`a bubble that lost its time has no tooltip with it: ${JSON.stringify(blk)}`)
    step(`three messages from A are one block on B: ${blk.gaps.map((g: number) => g.toFixed(0)).join('/')} px apart, the time under the last only`)
    if (blk.editedInBlock && !blk.editedMeta) throw new Error('the corrected message joined the block and lost its "edytowano"')
    step(blk.editedInBlock ? 'the corrected message joined the block and still says "edytowano"' : 'the corrected message stands apart (older than the window)')

    // ---- notifications ------------------------------------------------------
    // The product is synchronous: a window that is not on screen is a
    // conversation that quietly does not happen. What is asserted here is the
    // promise, not the platform — a stub stands in for the OS so the test can
    // say what the app ASKED to be shown: who, and never what.
    scenario('a hidden window is told that something arrived, and not what')
    await A.eval(`
      window.__notes = [];
      class FakeNote {
        constructor(title, opts) { window.__notes.push({ title, body: (opts || {}).body, tag: (opts || {}).tag }); }
        close() {} addEventListener() {}
        static permission = 'granted';
        static requestPermission() { return Promise.resolve('granted'); }
      }
      window.Notification = FakeNote;
      document.getElementById('btn-settings').click();
      document.querySelector('#notify-opts input[value="name"]').click();
      document.getElementById('btn-close-drawer').click();
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.hasFocus = () => false;
      return 1`)
    const hiddenTok = `wtle-${Date.now().toString(36)}`
    await send(B, hiddenTok)
    await A.waitFor('A was notified while hidden', `return (window.__notes || []).length === 1`, 25_000)
    const note = await A.eval<any>(`return window.__notes[0]`)
    if (note.title !== 'sim-b') throw new Error(`the notification says "${note.title}", not who wrote`)
    if (String(note.body).includes(hiddenTok)) throw new Error('the notification carries the message text — it must never')
    step('one notification, naming the sender and carrying no text')

    // On screen, the message is already visible (or one click away): a banner
    // for it is noise, and this is the condition most likely to rot silently.
    // Visible AND focused: this is the window being used, and nothing may fire.
    await A.eval(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.hasFocus = () => true; return 1`)
    await send(B, `nawierzchu-${Date.now().toString(36)}`)
    await B.waitFor('B\'s second message went out', `return true`, 5_000)
    await sleep(3_000)
    const after = await A.eval<number>(`return window.__notes.length`)
    if (after !== 1) throw new Error(`a visible window raised ${after - 1} notification(s) it should not have`)
    step('nothing is raised while the window is on screen')
    await A.eval(`
      document.getElementById('btn-settings').click();
      document.querySelector('#notify-opts input[value="off"]').click();
      document.getElementById('btn-close-drawer').click(); return 1`)

    // ---- QR: the same link a camera can read, and the one verification -------
    scenario('a QR of the invite, and a scan that recognises a key you hold')
    const qr = await A.eval<any>(`
      document.getElementById('btn-share').click();
      return new Promise((r) => setTimeout(() => {
        const svg = document.querySelector('#share-qr svg');
        const link = document.getElementById('share-link').value;
        r({ hasSvg: !!svg, viewBox: svg && svg.getAttribute('viewBox'), path: svg ? svg.querySelector('path').getAttribute('d').length : 0, link });
      }, 400))`)
    if (!qr.hasSvg) throw new Error('the share window drew no QR')
    // 4 modules of quiet zone on each side, or a scanner has nothing to lock onto.
    const side = Number(String(qr.viewBox).split(' ')[2])
    if (!Number.isFinite(side) || (side - 8 - 17) % 4 !== 0) throw new Error(`the QR is not a whole version: viewBox ${qr.viewBox}`)
    if (qr.path < 500) throw new Error('the QR path is too small to be a code')
    step(`the invite link is drawn as a version-${(side - 8 - 17) / 4} QR, quiet zone included`)
    await A.eval(`document.getElementById('share-close').click(); return 1`)

    // A DESKTOP is not offered scanning, and the reader installed here is a
    // WORKING one on purpose. That is the whole point of the rule: Chrome for
    // macOS advertises `qr_code` and then cannot use it, so a button gated on
    // what the platform CLAIMS opened a camera that resolved nothing (reported
    // 2026-09-19, twice over -- once for the constructor check and again for
    // the format check). If this ever goes green with the button VISIBLE,
    // somebody has gone back to trusting the platform.
    const scanHidden = await A.eval<boolean>(`
      window.BarcodeDetector = class { constructor() {} async detect() { return [] } };
      window.BarcodeDetector.getSupportedFormats = async () => ['qr_code'];
      document.getElementById('btn-add-peer').click();
      const hidden = document.getElementById('btn-scan').hidden;
      document.getElementById('add-cancel').click();
      return hidden`)
    if (!scanHidden) throw new Error('a desktop was offered the scan button, reader or not')
    step('a desktop is not offered scanning, even by a reader that claims QR')

    // With a reader present, scanning B's own code has to come out as
    // verification — not as an offer to add a contact already held.
    const bLink = await B.eval<string>(`
      document.getElementById('btn-share').click();
      return new Promise((r) => setTimeout(() => {
        const v = document.getElementById('share-link').value;
        document.getElementById('share-close').click(); r(v);
      }, 300))`)
    // A phone, properly: a narrow viewport AND a coarse pointer. Width alone
    // is not a phone, which is exactly why the app asks for both.
    await A.resize(390, 780, true)
    const scanOnPhone = await A.eval<boolean>(`
      document.getElementById('btn-add-peer').click();
      const shown = !document.getElementById('btn-scan').hidden;
      document.getElementById('add-cancel').click();
      return shown`)
    if (!scanOnPhone) throw new Error('a phone was NOT offered the scan button')
    step('a phone is offered it')

    await A.eval(`
      // A faithful double: the app asks the CONSTRUCTOR what formats the
      // platform can do before it offers the button, because Chrome on macOS
      // defines the class and then cannot decode a QR (reported 2026-09-19).
      // A stub without this says "no reader" and the scanner never opens.
      window.BarcodeDetector = class { constructor() {} async detect() { return [{ rawValue: ${JSON.stringify(bLink)} }] } };
      window.BarcodeDetector.getSupportedFormats = async () => ['qr_code'];
      // A camera stub has to answer what the app actually asks a stream: the
      // tracks to stop, AND the video track the zoom control is built from.
      // Answering only the first hid a crash in the scanner for three releases.
      navigator.mediaDevices.getUserMedia = async () => {
        const track = { stop() {}, getCapabilities: () => ({ zoom: { min: 1, max: 4, step: 0.1 } }),
                        applyConstraints: async () => {} };
        return { getTracks: () => [track], getVideoTracks: () => [track] };
      };
      HTMLMediaElement.prototype.play = async function () {};
      // srcObject refuses anything that is not a real MediaStream, and the app
      // assigns before it can scan — so the stub has to own the property too.
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject',
        { configurable: true, get() { return this.__stub ?? null }, set(v) { this.__stub = v } });
      document.getElementById('btn-add-peer').click();
      document.getElementById('btn-scan').click();
      return 1`)
    await A.waitFor('A recognised the scanned key as one it already holds',
      `return document.getElementById('toast').textContent.includes('sim-b')
        && document.getElementById('toast').textContent.includes('Ten sam klucz')`, 15_000)
    const cameraOff = await A.eval<boolean>(`
      return document.getElementById('scan-modal').classList.contains('open') === false
        && document.getElementById('scan-video').srcObject === null`)
    if (!cameraOff) throw new Error('the viewfinder stayed open (and the camera with it) after a successful scan')
    step('a known key reads as verification, and the camera is released')

    // The OTHER half of scanning, and the one that shipped broken: a key we do
    // NOT hold opens the import window — and the add window it was started from
    // used to stay open underneath it. Two windows then shared the screen, the
    // import fields in the middle with "Dodaj peera" above and that window's own
    // Save/Cancel below (reported with screenshots from Android and iOS,
    // 2026-09-23). The paste path already asserted this; the scan path did not,
    // and that is exactly where it broke.
    //
    // The stranger is B's own invite with one character of the key changed:
    // same encoding, same length, a key nobody holds.
    await A.eval(`
      const frag = ${JSON.stringify(bLink)}.split('#')[1].slice(2);
      const j = JSON.parse(atob(frag.split('-').join('+').split('_').join('/')));
      j.p = j.p.slice(0, 8) + (j.p[8] === 'A' ? 'B' : 'A') + j.p.slice(9);
      j.n = 'nieznajomy';
      const link = 'https://onchato.com/chat#i=' +
        btoa(JSON.stringify(j)).split('+').join('-').split('/').join('_').split('=').join('');
      window.BarcodeDetector = class { constructor() {} async detect() { return [{ rawValue: link }] } };
      window.BarcodeDetector.getSupportedFormats = async () => ['qr_code'];
      document.getElementById('btn-add-peer').click();
      document.getElementById('btn-scan').click();
      return 1`)
    await A.waitFor('scanning a key we do not hold opens the import window',
      `return document.getElementById('import-modal').classList.contains('open')`, 15_000)
    const stacked = await A.eval<string[]>(`
      return [...document.querySelectorAll('.modal.open')].map((m) => m.id)`)
    if (stacked.length !== 1 || stacked[0] !== 'import-modal')
      throw new Error(`scanning a stranger left ${stacked.length} windows open (${stacked.join(', ')})`
        + ' — the window the scan was started from must close, or they share the screen')
    // ...and backing out of it RETURNS to the window it was started from. This
    // is the other half of the window stack: closing used to end the errand, so
    // cancelling here dropped you on an empty screen with the add window gone —
    // the same dead end the welcome card had, where each of its three ways
    // closed the only orientation a new profile has.
    await A.eval(`document.getElementById('import-cancel').click(); return 1`)
    const afterCancel = await A.eval<string[]>(`
      return [...document.querySelectorAll('.modal.open')].map((m) => m.id)`)
    if (afterCancel.length !== 1 || afterCancel[0] !== 'add-modal')
      throw new Error(`cancelling the invite left ${JSON.stringify(afterCancel)}`
        + ' — it must come back to the window the scan was started from, not to an empty screen')
    await A.eval(`document.getElementById('add-cancel').click(); return 1`)
    const afterAll = await A.eval<string[]>(`
      return [...document.querySelectorAll('.modal.open')].map((m) => m.id)`)
    if (afterAll.length) throw new Error(`the screen kept ${JSON.stringify(afterAll)} after the last window was cancelled`)
    step('a stranger opens the import window alone, and cancelling walks back through the stack')

    await A.resize(1200, 800) // back to a desktop for everything after this

    // A knock is the answer to the one problem a synchronous messenger cannot
    // solve with delivery guarantees: both people have to be here at once.
    scenario('a knock reaches somebody who is in the room')
    // The control is disabled whenever nobody is there to hear it, so its state
    // is part of the promise — and it sat disabled over a live conversation
    // until the security callback learned to repaint it.
    const knockReady = await A.eval<boolean>(`
      const b = document.getElementById('btn-knock');
      return !b.hidden && !b.disabled`)
    if (!knockReady) throw new Error('the knock control is disabled while the peer is in the room')
    await A.eval(`document.getElementById('btn-knock').click(); return 1`)
    await B.waitFor('B was knocked at', `return document.getElementById('messages').textContent.includes('puka')`, 20_000)
    await A.waitFor('A is told what it can honestly be told', `
      return document.getElementById('messages').textContent.includes('Puknięcie wysłane do pokoju')`, 10_000)
    // It said "sent into the room" and nothing about delivery, because nothing
    // acknowledges a knock — the absence of a [ok] here is the assertion.
    const knockClaim = await A.eval<boolean>(`
      const rows = [...document.querySelectorAll('#messages .sysline')].map((r) => r.textContent);
      return rows.some((t) => t.includes('Puknięcie wysłane')) && !rows.some((t) => t.includes('dostarczone'))`)
    if (!knockClaim) throw new Error('the knock claimed delivery it cannot know about')
    step('the knock arrived, and the sender was told only what it can know')

    // The fallback that needs no permission and no speaker. A knock is heard by
    // somebody who is not interacting with the page, so audio may be refused
    // outright — the title is the one channel left, and it is the reason the
    // reported "the sound played once" is not the whole story.
    await B.eval(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.hasFocus = () => false; return 1`)
    await sleep(10_500) // past the SENDER's 10 s cooldown, which is the longer of the two limits
    await A.eval(`document.getElementById('btn-knock').click(); return 1`)
    await B.waitFor('B\'s tab title says somebody is knocking',
      `return document.title.includes('puka')`, 15_000)
    await B.eval(`
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.hasFocus = () => true;
      document.dispatchEvent(new Event('visibilitychange')); return 1`)
    await B.waitFor('and it stops the moment the tab is looked at',
      `return !document.title.includes('puka')`, 10_000)
    step('with the tab hidden the title flashes, and coming back clears it')

    scenario('a key proof is asked, decided by hand, and checked (SPEC 7.7)')
    // Software profiles on both sides: the whole wire path runs - question,
    // B's card, B's answer, A's verdict - and the one thing a software profile
    // cannot do (attest a HEM key) is exactly what its card says. Nothing on
    // B's side may answer before the click.
    await A.eval(`document.getElementById('peer-name').click(); return 1`)
    await A.waitFor('A sees the HEM section in the contact window', `
      const b = document.getElementById('att-ask'); return !!b && !b.disabled`, 10_000)
    await A.eval(`document.getElementById('att-ask').click(); return 1`)
    await A.waitFor('A waits, and says so', `return (document.getElementById('att-box')?.textContent || '').includes('Czekam na odpowiedź')`, 5_000)
    await B.waitFor('B gets a card, not an answer', `
      const c = document.querySelector('#messages .att-card');
      return !!c && !!c.querySelector('.att-yes') && c.textContent.includes('prosi o dowód')`, 20_000)
    const cardSays = await B.eval<string>(`return document.querySelector('#messages .att-card .att-yes').textContent`)
    if (!cardSays.includes('klucz programowy')) throw new Error(`a software profile's card offers "${cardSays}", not the software answer`)
    await sleep(1_500)
    const early = await A.eval<boolean>(`return (document.getElementById('att-box')?.textContent || '').includes('Czekam na odpowiedź')`)
    if (!early) throw new Error('A has a verdict before B pressed anything - something answered by itself')
    if (process.env.SHOT) {
      const dir = process.env.SHOT_DIR ?? '/tmp'
      await B.screenshot(`${dir}/attest-card-b.png`)
      await A.screenshot(`${dir}/attest-wait-a.png`)
    }
    step('B was asked and nothing answered for B')
    await B.eval(`document.querySelector('#messages .att-card .att-yes').click(); return 1`)
    await B.waitFor('B\'s card says what was sent', `return document.querySelector('#messages .att-card.done')?.textContent.includes('Wysłano') ?? false`, 10_000)
    await A.waitFor('A got the verdict', `
      return (document.getElementById('att-box')?.textContent || '').includes('Klucz programowy')
        && document.getElementById('messages').textContent.includes('klucz programowy')`, 20_000)
    const mark = await A.eval<boolean>(`return !!document.querySelector('#peer-hem .hemchip')`)
    if (mark) throw new Error('a software key got the HEM mark')
    if (process.env.SHOT) {
      const dir = process.env.SHOT_DIR ?? '/tmp'
      await A.screenshot(`${dir}/attest-result-a.png`)
      await B.screenshot(`${dir}/attest-done-b.png`)
    }
    await A.eval(`document.getElementById('info-close').click(); return 1`)
    step('B answered by hand, A was told "software key", and no HEM mark appeared')

    scenario('transport upgrade to a direct DataChannel')
    // Assert on the CLASS, not the label. The harness runs with ?lang=pl, where
    // this badge reads "Bezpośrednio" — so matching the English word reported
    // "WebRTC never came up" for a run in which content was already flowing over
    // the DataChannel. A label is wording and gets translated; the class is state.
    const DIRECT = `return document.getElementById('transport-badge').classList.contains('direct')`
    direct = await A.eval<boolean>(DIRECT)
    if (!direct) {
      try {
        await A.waitFor('WebRTC direct', DIRECT, 25_000)
        direct = true
      } catch { /* reported at the end */ }
    }
    step(direct ? 'transport upgraded to WebRTC Direct' : 'WARNING: still on relay — WebRTC did not come up')
    await roundTrip(A, B, 'after-upgrade')
    step('messages still flow after the transport decision')
    if (direct) {
      // Settings -> Session, "Bezpośrednio" (lib/natprobe.ts). With the node-only
      // setting the promise is that no STUN server is asked, so the row waits for
      // a press; the press gives a verdict, and A's proven channel to B is named
      // beside it. The harness network decides WHICH verdict, so any is accepted.
      scenario('Settings -> Session says whether a direct channel can reach this device')
      await A.eval(`localStorage.setItem('ec-transport', 'relay'); window.__natForget(); document.getElementById('btn-settings').click(); return 1`)
      await A.waitFor('the check waits for a press with direct off', `return !!document.getElementById('nat-check')`, 10_000)
      await A.eval(`document.getElementById('nat-check').click(); return 1`)
      await A.waitFor('a verdict, and the channel that is up now', `
        const t = document.getElementById('sess-direct').textContent || '';
        return /NAT|UDP|STUN|niedostępne/.test(t) && !/sprawdzam/.test(t) && t.includes('działa teraz z:');`, 20_000)
      step(`the row: ${await A.eval<string>(`return document.getElementById('sess-direct').textContent`)}`)
      await A.eval(`localStorage.setItem('ec-transport', 'auto'); document.getElementById('btn-close-drawer').click(); return 1`)
    }
    if (direct) {
      // The route mark: a message that went over the DataChannel carries the
      // header's green badge in its meta line, on the sender's bubble (the
      // plane it left on) and on the receiver's (the plane it came in on).
      const tok = `A-route-${Date.now().toString(36)}`
      await send(A, tok)
      await B.waitFor('the direct message reached B', seen(tok), 25_000)
      const marked = (who: string) => `
        const row = [...document.querySelectorAll('#messages .mrow.${who}')].find((r) => (r.textContent || '').includes(${JSON.stringify(tok)}));
        return !!row && !!row.querySelector('.b-meta .b-route');`
      await B.waitFor('B marks the message it received directly', marked('in'), 10_000)
      await A.waitFor('A marks the message it sent directly', marked('out'), 10_000)
      step('a message over the direct channel carries the green route mark on both sides')
      // The wire dump for that same message on B: it came in on the direct
      // plane as ratchet content, and the logged head is bytes, not the text.
      const wire = B.console.filter((l) => l.includes('[wire]'))
      const inDirect = wire.filter((l) => l.includes('<- direct') && l.includes('ratchet content'))
      const inNode = wire.filter((l) => l.includes('<- node'))
      if (!inDirect.length) throw new Error(`?debug=2 logged no direct ratchet frame on B: ${wire.slice(-5).join(' | ')}`)
      if (!inNode.length) throw new Error('?debug=2 logged nothing from the node on B')
      if (wire.some((l) => l.includes(tok))) throw new Error('the wire dump printed a message in the clear')
      step(`?debug=2 on B: ${inDirect.length} direct ratchet frame(s), ${inNode.length} node frame(s), no plaintext`)
      if (process.env.SHOT) {
        const dir = process.env.SHOT_DIR ?? '/tmp'
        await B.resize(390, 780, true); await sleep(400)
        await B.screenshot(`${dir}/route-mark-phone.png`)
        await B.resize(1280, 800, false); await sleep(300)
      }
    }

    // The direct plane is the ONLY place a transfer exists (§13.1), so this is
    // the only harness that can see one at all — Node has no RTCPeerConnection
    // and the unit tests run against an injected channel. It is skipped rather
    // than failed when the channel did not come up: a NAT that refuses is not
    // a defect in this code, and reporting it as one would train people to
    // ignore the result.
    scenario('a file goes straight from one browser to the other')
    if (!direct) {
      step('SKIPPED: no direct channel, and a transfer never falls back to the relay')
    } else {
      // The menu is the feature's whole entry point: it must exist while the
      // channel does, and it must carry BOTH options, or the ordinary path has
      // silently disappeared behind the new one.
      await A.eval(`document.getElementById('btn-attach').click(); return 1`)
      const rows = await A.eval<number>(`
        const m = document.getElementById('xfer-menu');
        return (m && !m.hidden) ? m.querySelectorAll('button').length : 0;
      `)
      if (rows !== 2) throw new Error(`the paperclip menu offered ${rows} options, expected 2`)
      step('the paperclip offers both the store and the direct channel')

      // Click the direct row, then hand the input a file the way a picker
      // would. `input.click()` opens nothing in headless, which is exactly why
      // the file is supplied separately — the point is that the REAL change
      // handler runs, with the mode the menu just set.
      const XFER_BYTES = 300 * 1024
      const XFER_NOTE = 'to ten skan, o ktory prosilas'
      await A.eval(`document.getElementById('xfer-menu').querySelectorAll('button')[1].click(); return 1`)
      await A.eval(`
        const input = document.getElementById('file-input');
        const body = new Uint8Array(${XFER_BYTES});
        for (let i = 0; i < body.length; i++) body[i] = (i * 31) & 255;
        const dt = new DataTransfer();
        dt.items.add(new File([body], 'proba.bin', { type: 'application/octet-stream' }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change'));
        return 1;
      `)
      // Picking must NOT send. Before 0.6.4 the direct entry fired the offer
      // the instant the picker closed, so there was never a moment in which to
      // type anything — the whole point of this change is that the file waits
      // in the chip exactly as it does on the way through the store.
      const chip = await A.eval<any>(`
        const c = document.getElementById('attach-chip');
        return { shown: !!c && !c.hidden,
                 modal: document.getElementById('xfer-modal').classList.contains('open'),
                 name: (document.getElementById('attach-name') || {}).textContent || '' };`)
      if (!chip.shown || chip.modal || !/proba\.bin/.test(chip.name)) {
        throw new Error(`picking a direct file should fill the chip and send nothing: ${JSON.stringify(chip)}`)
      }
      step('picking for a direct transfer fills the chip instead of sending')

      await A.eval(`document.getElementById('msg-input').value = ${JSON.stringify(XFER_NOTE)};
                    document.getElementById('send').click(); return 1`)
      await A.waitFor('the sender is waiting for consent',
        `return document.getElementById('xfer-modal').classList.contains('open')
                && /czekam|waiting/.test(document.getElementById('xfer-left').textContent || '')`, 15_000)
      step('the sender waits for consent rather than pushing bytes')

      // A stray tap beside the window, with real input (a synthetic click on
      // the scrim is not what a finger does). Stepping back from the transfer
      // window hid it while the transfer went on - no bar, no way to stop it.
      {
        const at = await A.eval<{ x: number; y: number; hit: string }>(`
          const x = 6, y = Math.round(innerHeight / 2);
          return { x, y, hit: document.elementFromPoint(x, y)?.id || '' }`)
        if (at.hit !== 'scrim') throw new Error(`nothing but the scrim may sit beside the transfer window, found "${at.hit}"`)
        await A.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 }, true)
        await A.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 }, true)
        await sleep(300)
        const still = await A.eval<boolean>(`return document.getElementById('xfer-modal').classList.contains('open')`)
        if (!still) throw new Error('a tap on the backdrop closed the transfer window while the transfer went on')
      }
      step('a tap beside the transfer window leaves it open')

      await B.waitFor('the receiver is asked first',
        `return document.getElementById('xfer-modal').classList.contains('open')
                && /proba\.bin/.test(document.getElementById('xfer-file').textContent || '')`, 20_000)
      step('the receiver is asked, with the name and size the sender claimed')

      // The prompt asks one question. Sender-supplied text there would be a way
      // to say things to somebody who has agreed to nothing yet, so the note
      // must not be anywhere in that window.
      const askText = await B.eval<string>(`return document.getElementById('xfer-modal').textContent || ''`)
      if (askText.includes(XFER_NOTE)) throw new Error('the consent window is showing the sender note')
      step('the consent window carries no text from the sender')

      await B.eval(`document.getElementById('xfer-yes').click(); return 1`)
      // The file lands in the conversation as a bubble — the same one on both
      // sides, with ONE action, Save — and the window closes by itself. The
      // bytes live in the tab, so the bubble is honest for exactly as long as
      // the transcript is, which is the same lifetime.
      //
      // `proba.bin` is deliberately a type with no preview, which is the only
      // case where the old "Otwórz" button used to survive (`paintPreview`
      // removed it on sight for a picture or a voice note). So this is the
      // bubble that proves it is gone: it died silently in the packaged app,
      // where `window.open` on a blob reaches a host with no handler.
      const BUBBLE = `
        const b = [...document.querySelectorAll('.mrow')].find(e => /proba\.bin/.test(e.textContent || ''));
        if (!b) return null;
        return { side: b.classList.contains('out') ? 'out' : 'in',
                 see: !!b.querySelector('.f-see'), save: !!b.querySelector('.f-act'),
                 state: ((b.querySelector('.b-state') || {}).textContent || ''),
                 cap: (b.querySelector('.b-caption') || {}).textContent || '',
                 sub: (b.querySelector('.f-sub') || {}).textContent || '' };`
      await B.waitFor('the receiver has a file bubble', `const r = (() => {${BUBBLE}})(); return !!r;`, 60_000)
      const rb = await B.eval<any>(BUBBLE)
      if (rb.side !== 'in' || rb.see || !rb.save) throw new Error(`receiver bubble is wrong: ${JSON.stringify(rb)}`)
      if (!/bezpo|direct/i.test(rb.sub)) throw new Error(`the bubble does not say it came direct: ${rb.sub}`)
      if (rb.cap !== XFER_NOTE) throw new Error(`the note did not arrive with the file: ${JSON.stringify(rb.cap)}`)
      await B.waitFor('the receiver window closed itself',
        `return !document.getElementById('xfer-modal').classList.contains('open')`, 10_000)
      step(`received as a bubble: ${rb.sub}`)

      await A.waitFor('the sender has the same bubble', `const r = (() => {${BUBBLE}})(); return !!r;`, 20_000)
      const sb = await A.eval<any>(BUBBLE)
      if (sb.side !== 'out' || sb.see || !sb.save) throw new Error(`sender bubble is wrong: ${JSON.stringify(sb)}`)
      if (sb.cap !== XFER_NOTE) throw new Error(`the sender's own bubble lost the note: ${JSON.stringify(sb.cap)}`)
      // A direct transfer's proof is stronger than an ack and arrives earlier:
      // this bubble exists BECAUSE the receiver sent DONE, and it sends that
      // only holding every chunk. So the marker is final at once -- never
      // "wysylam...", which would be a stage that cannot end here.
      if (!/dostarcz|delivered/i.test(sb.state)) throw new Error(`the sender's transfer bubble does not say delivered: ${JSON.stringify(sb.state)}`)
      if (/wysy|sending/i.test(sb.state)) throw new Error(`a direct transfer must not sit on "sending": ${JSON.stringify(sb.state)}`)
      // And the RECEIVER's copy carries no delivery marker at all: it is not
      // ours, so there is nothing about it we could be waiting to hear.
      if (rb.state.trim()) throw new Error(`the receiver's bubble should carry no delivery marker: ${JSON.stringify(rb.state)}`)
      step('the sender sees the same file, one action, the note, and a delivered mark')

      // A transferred file is a message like any other, so it can be reacted
      // to — which needs the SAME id on both sides, and nothing about a direct
      // transfer crosses the wire under a message id; the bubble takes the
      // transfer's own. The opener exists only when the bubble has an id at all.
      const reacted = await B.eval<any>(`
        const row = [...document.querySelectorAll('.mrow')].find(e => /proba\.bin/.test(e.textContent || ''));
        const more = row && row.querySelector('.b-more');
        if (!more) return { mid: row && row.dataset.mid, emoji: null };
        more.click();
        const pop = document.getElementById('emoji-pop');
        const first = pop.querySelector('[data-emoji]');
        const emoji = first.getAttribute('data-emoji');
        first.click();
        return { mid: row.dataset.mid, emoji };`)
      if (!reacted.mid || !reacted.emoji) throw new Error(`the file bubble cannot be reacted to: ${JSON.stringify(reacted)}`)
      await A.waitFor('the reaction reached the sender\'s file bubble', `
        const row = [...document.querySelectorAll('.mrow')].find(e => /proba\.bin/.test(e.textContent || ''));
        return !!row && row.dataset.mid === ${JSON.stringify(reacted.mid)} && !!row.querySelector('.rchip');`, 25_000)
      step(`the file can be reacted to: ${reacted.emoji} landed on the same bubble (${reacted.mid})`)

      // And the sender is free again — the engine refuses a second transfer
      // while one runs, so this also proves the first one really ended.
      await A.waitFor('the sender is free again',
        `return !document.getElementById('xfer-modal').classList.contains('open')`, 20_000)
      step('both sides are free for the next one')
    }

    // A phone slept in the middle of a send (2026-12-14): the transfer died,
    // and no later one ever reached the other side until somebody signed in
    // again - the channel was never negotiated back (same PeerId, same
    // ratchet: nothing kicked the plane), and the receiver sat on the dead
    // transfer for a minute, refusing the retry as busy.
    //
    // The channel is closed for real, from inside the page: every send goes
    // through RTCDataChannel.prototype.send, so wrapping it reaches the live
    // channel without a hook in the app. After a few chunks the wrapper closes
    // it - the far end sees a genuine close, as it would from a dead peer.
    scenario('a direct channel that dies mid-transfer comes back, and the next transfer goes')
    if (!direct) {
      step('SKIPPED: no direct channel')
    } else {
      const pick = (name: string, bytes: number) => A.eval(`
        document.getElementById('btn-attach').click();
        document.getElementById('xfer-menu').querySelectorAll('button')[1].click();
        const input = document.getElementById('file-input');
        const body = new Uint8Array(${bytes});
        for (let i = 0; i < body.length; i++) body[i] = (i * 7) & 255;
        const dt = new DataTransfer();
        dt.items.add(new File([body], ${JSON.stringify(name)}, { type: 'application/octet-stream' }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change'));
        document.getElementById('send').click();
        return 1;`)
      await A.eval(`
        const P = RTCDataChannel.prototype, send = P.send;
        let chunks = 0;
        window.__ecKill = true;
        P.send = function (d) {
          const r = send.call(this, d);
          if (window.__ecKill && d && d.byteLength > 1024 && ++chunks === 4) {
            window.__ecKill = false;
            setTimeout(() => this.close(), 0);
          }
          return r;
        };
        return 1;`)
      await pick('przerwany.bin', 8 * 1024 * 1024)
      await B.waitFor('B is asked about the first file',
        `return document.getElementById('xfer-modal').classList.contains('open')
                && /przerwany\\.bin/.test(document.getElementById('xfer-file').textContent || '')`, 20_000)
      await B.eval(`document.getElementById('xfer-yes').click(); return 1`)
      // Both ends must hear it at once: the receiver's old stall timer was a
      // whole minute, which is where the "it stopped reacting" came from.
      const DEAD = `return document.getElementById('xfer-modal').classList.contains('open')
                     && /przerwany|stopped/i.test(document.getElementById('xfer-title').textContent || '')`
      await A.waitFor('the sender says the transfer broke', DEAD, 15_000)
      await B.waitFor('the receiver says so too, without waiting out a stall', DEAD, 15_000)
      step('the channel died mid-file and both ends said so at once')
      await A.eval(`document.getElementById('xfer-no').click(); return 1`)
      await B.eval(`document.getElementById('xfer-no').click(); return 1`)

      await A.waitFor('the direct channel is back (A)', DIRECT, 60_000)
      await B.waitFor('the direct channel is back (B)', DIRECT, 60_000)
      step('the direct channel was negotiated again, same PeerIds, no sign-in')

      await pick('ponownie.bin', 256 * 1024)
      await B.waitFor('B is asked about the retry',
        `return document.getElementById('xfer-modal').classList.contains('open')
                && /ponownie\\.bin/.test(document.getElementById('xfer-file').textContent || '')`, 20_000)
      await B.eval(`document.getElementById('xfer-yes').click(); return 1`)
      await B.waitFor('the retry arrived', `
        return [...document.querySelectorAll('.mrow')].some(e => /ponownie\\.bin/.test(e.textContent || ''))
               && !document.getElementById('xfer-modal').classList.contains('open')`, 30_000)
      step('the next transfer reached the other side and arrived')
    }

    // ---- the scenarios that come from real manual testing --------------------

    scenario('one side reloads mid-conversation')
    // A page reload means a NEW ephemeral PeerId and a fresh room, while the
    // peer still holds a ratchet for the old one. The reloading side must be
    // able to re-handshake, and the other side must accept it.
    await A.reload(A_URL)
    await login(A, 'sim-a')
    await openContact(A, 'sim-b')
    await A.waitFor('EH-2 after reload (A)', BADGE_GREEN, 90_000)
    await B.waitFor('EH-2 after reload (B)', BADGE_GREEN, 90_000)
    await roundTrip(A, B, 'after-reload')
    step('conversation re-established and messages flow again')

    scenario('a tab goes to the background and comes back')
    // Browsers throttle timers in a hidden tab, so the Announce heartbeat goes
    // quiet and the peer eventually stops seeing us. What must NOT happen is
    // losing the session: coming back has to resume, not break.
    const hide = (b: Page, hidden: boolean) => b.eval(`
      Object.defineProperty(document, 'hidden', { value: ${hidden}, configurable: true });
      Object.defineProperty(document, 'visibilityState', { value: ${hidden ? "'hidden'" : "'visible'"}, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      return 1;
    `)
    await hide(B, true)
    await B.freeze(true) // CDP only; on Firefox the visibility override alone has to do
    await sleep(12_000)
    await B.freeze(false)
    await hide(B, false)
    await roundTrip(A, B, 'after-background')
    step('messages flow after 12 s in the background')

    scenario('the relay connection dies and comes back on its own')
    // The failure this comes from: a laptop that slept, or a network blip, left
    // the room looking healthy — green badge, peer "present" for another 90 s —
    // while nothing could leave the tab. Recovery waited for the user to focus
    // the tab. What must happen instead: the client notices by itself, says so,
    // re-dials, and the backlog arrives IN ORDER once it is back.
    if (await B.offline(true)) {
      const sawIt = await B.eval<boolean>('return navigator.onLine === false')
      step(`network cut — the page ${sawIt ? 'knows it is offline' : 'still believes it is online'}`)
      await B.waitFor('B admits it is not connected',
        `return /wznawiam|brak połączenia/.test(document.getElementById('peer-status').textContent)`, 30_000)
      step('B noticed the relay was gone without being touched — no tab focus, no user action')

      // CDP's offline emulation kills sockets, but NOT WebRTC — its traffic does
      // not go through the emulated stack. That is worth asserting rather than
      // working around: with the direct plane up, losing the relay must not stop
      // the conversation. It is the whole point of §13.
      const direktMsg = `bez-przekaźnika-${Date.now().toString(36)}`
      await send(A, direktMsg)
      let survived = true
      try { await B.waitFor('content over the direct channel', seen(direktMsg), 15_000) } catch { survived = false }
      step(survived
        ? 'the relay is gone and messages still flow — content is genuinely P2P'
        : 'WARNING: content stopped with the relay (was the direct channel up?)')

      await B.offline(false)
      await B.waitFor('B is back on its feet',
        `return !/wznawiam|brak połączenia/.test(document.getElementById('peer-status').textContent)`, 40_000)
      await roundTrip(A, B, 'after-outage')
      step('re-dialled by itself and the conversation resumed')
      // The ordered backlog after an outage is pinned at the room level instead
      // (test/room-eh2.test.ts) — reproducing a relay-only outage in a browser
      // would mean tearing down a working DataChannel to prove a point.
    } else {
      step('WARNING: skipped — this driver cannot cut the network (BiDi has no equivalent)')
    }

    scenario('switching to another contact and back')
    await openContact(A, 'ghost')          // a peer that will never answer
    await sleep(2_000)
    // An unconfirmed message says what it is waiting for: here the other side,
    // who is not there -- not an endless "wysylam..." (reported from a phone).
    const toGhost = `do-ducha-${Date.now().toString(36)}`
    await send(A, toGhost)
    await A.waitFor('a message to an absent contact says it waits for them', `
      const row = [...document.querySelectorAll('#messages .mrow.out')].find((r) => (r.textContent || '').includes(${JSON.stringify(toGhost)}));
      const st = row && row.querySelector('.b-state');
      return !!st && /czeka na rozmówcę/.test(st.textContent || '') && !/wysyłam/.test(st.textContent || '');
    `, 10_000)
    step('a message to an absent contact says "czeka na rozmówcę", not "wysyłam"')
    await openContact(A, 'sim-b')          // ...and back to the real conversation
    await A.waitFor('EH-2 after switching back', BADGE_GREEN, 90_000)
    await roundTrip(A, B, 'after-switch')
    step('the original conversation resumed after switching away')

    scenario('an incoming message opens in the background, not in your face')
    // The point of the model: while you read one conversation, a message from
    // ANOTHER contact must light an unread dot on the list — never yank the view
    // (5 people writing must not thrash your windows). A opens `sim-b`'s room in
    // the background to RECEIVE, but stays looking at `ghost`.
    await openContact(A, 'ghost')          // look away at a peer that never answers
    await sleep(500)
    const away = await A.eval<string>(`return document.getElementById('peer-name').textContent`)
    const bgTok = `w-tle-${Date.now().toString(36)}`
    await send(B, bgTok)                    // B writes while A is looking at ghost
    await A.waitFor('unread pill on sim-b', `
      const c = [...document.querySelectorAll('#pane-contacts .contact')].find((x) => x.textContent.includes('sim-b'));
      return !!(c && c.querySelector('.c-unread'));
    `, 25_000)
    const stillAway = await A.eval<string>(`return document.getElementById('peer-name').textContent`)
    const leaked = await A.eval<boolean>(`return document.getElementById('messages').textContent.includes(${JSON.stringify(bgTok)})`)
    if (stillAway !== away) throw new Error(`view was yanked to another conversation (${away} -> ${stillAway})`)
    if (leaked) throw new Error('a background message rendered into the foreground transcript')
    step('message landed in the background — unread dot lit, view unmoved')
    await openContact(A, 'sim-b')           // now go read it
    await A.waitFor('the buffered message shows on switch', seen(bgTok), 10_000)
    const pillGone = await A.eval<boolean>(`
      const c = [...document.querySelectorAll('#pane-contacts .contact')].find((x) => x.textContent.includes('sim-b'));
      return !(c && c.querySelector('.c-unread'));
    `)
    if (!pillGone) throw new Error('unread pill did not clear after opening the conversation')
    step('opening the conversation replayed the buffered message and cleared the dot')

    // A FILE is an arrival too, and that was the bug: the notification banner
    // counted one and the unread pill did not, so a file sent to a background
    // room announced itself and then left the contact list looking untouched
    // (reported 2026-09-18). The two rules sat three lines apart in `record`.
    if (IPFS_RPC) {
      await openContact(A, 'ghost')        // look away again
      await sleep(500)
      const fileTok = `tlo-${Date.now().toString(36)}`
      await B.eval(`
        const dt = new DataTransfer();
        dt.items.add(new File(['x'.repeat(200)], ${JSON.stringify(fileTok + '.txt')}, { type: 'text/plain' }));
        const i = document.getElementById('file-input');
        i.files = dt.files; i.dispatchEvent(new Event('change'));
        return 1;
      `)
      await B.eval(`document.getElementById('send').click(); return 1`)
      await A.waitFor('unread pill on sim-b for a FILE', `
        const c = [...document.querySelectorAll('#pane-contacts .contact')].find((x) => x.textContent.includes('sim-b'));
        return !!(c && c.querySelector('.c-unread'));
      `, 40_000)
      step('a file sent to a background room lights the unread pill, like a sentence does')
      await openContact(A, 'sim-b')
      await sleep(500)
    }

    scenario('returning to a mobile room does not tear it down')
    // Reported from a split-screen phone: tapping the back-arrow to the peer
    // list and then back into the room rebuilt the whole conversation — a
    // presence:leave, a stopped ratchet, a fresh handshake, and one side
    // flipping to Relay while the other stayed on WebRTC — so messages stopped
    // until the ratchet came back N seconds later. Returning to a room that is
    // ALREADY open must just show it.
    await B.resize(390, 780) // phone width -> mobile one-pane layout
    await B.waitFor('the back arrow', `return document.getElementById('btn-back').getBoundingClientRect().height > 0`, 8_000)
    const peerIdBefore = await B.eval<string>(`return document.getElementById('sess-peerid').textContent`)
    await B.eval(`document.getElementById('btn-back').click(); return 1`)   // to the peer list
    await sleep(1_000)
    await openContact(B, 'sim-a')                                          // tap the contact -> back to the room
    await sleep(1_500)
    const peerIdAfter = await B.eval<string>(`return document.getElementById('sess-peerid').textContent`)
    if (peerIdBefore !== peerIdAfter) throw new Error(`returning rebuilt the session (peerId ${peerIdBefore} -> ${peerIdAfter})`)
    if (!(await B.eval(BADGE_GREEN))) throw new Error('EH-2 badge dropped on return — the room was torn down')
    const t0 = Date.now()
    await roundTrip(A, B, 'after-return')
    if (Date.now() - t0 > 8_000) throw new Error(`round-trip after return took ${Date.now() - t0} ms — looks like a rebuild`)
    step('same session, same badge, messages flow at once')
    await B.resize(1200, 800)

    scenario('the unread counter keeps working after you leave and come back')
    // Reported on Android: the counter fired ONCE. The mobile back-arrow leaves
    // the room `activePub` but hides its pane, so a new message rendered into the
    // hidden pane instead of lighting the dot. Back on the peer list, a message
    // from the peer must re-light the unread pill.
    await B.resize(390, 780)
    await B.waitFor('back arrow', `return document.getElementById('btn-back').getBoundingClientRect().height > 0`, 8_000)
    await B.eval(`document.getElementById('btn-back').click(); return 1`) // to the peer list
    await sleep(500)
    const probe = `unread-again-${Date.now().toString(36)}`
    await send(A, probe)
    await B.waitFor('the unread pill re-lights on sim-a', `
      const c = [...document.querySelectorAll('#pane-contacts .contact')].find((x) => x.textContent.includes('sim-a'));
      return !!(c && c.querySelector('.c-unread'));
    `, 20_000)
    step('a message after leaving re-lit the unread dot')
    await openContact(B, 'sim-a')
    await B.waitFor('the message shows on open', seen(probe), 10_000)
    const cleared = await B.eval<boolean>(`
      const c = [...document.querySelectorAll('#pane-contacts .contact')].find((x) => x.textContent.includes('sim-a'));
      return !(c && c.querySelector('.c-unread'));
    `)
    if (!cleared) throw new Error('unread pill did not clear on return')
    step('opening it showed the message and cleared the pill')
    await B.resize(1200, 800)

    scenario('reading older messages is not interrupted by new ones')
    // Fill past one screen so the transcript can actually scroll, then read
    // from the top while the peer keeps talking.
    for (let i = 0; i < 15; i++) await send(A, `wypełniacz ${i}`)
    await B.waitFor('the filler arrived', seen('wypełniacz 14'), 40_000)
    // Both layouts, because the narrow one has its own rules and it is the one
    // that was broken: under 860px the chat panel grew with the transcript, so
    // the messages box never overflowed. Nothing scrolled inside it, the 
    // button could never appear, and the whole page scrolled instead — two
    // browser windows side by side are enough to land in that layout.
    for (const [w, h, label] of [[780, 620, 'narrow'], [1200, 800, 'wide']] as const) {
      await B.resize(w, h)
      await B.eval(`
        const m = document.getElementById('messages');
        if (m.scrollHeight <= m.clientHeight) throw new Error(
          'transcript does not scroll at ${w}px — the page scrolls instead'
          + ' (messages ' + m.scrollHeight + '/' + m.clientHeight
          + ', chat panel ' + document.querySelector('.chat').clientHeight + 'px)');
        m.scrollTop = 0; m.dispatchEvent(new Event('scroll')); return 1;
      `)
      await B.waitFor(`the button (${label})`, `return document.getElementById('to-bottom').hidden === false`, 10_000)
      const tail = `ogon-${label}-${Date.now().toString(36)}`
      await send(A, tail)
      await B.waitFor(`an unread count (${label})`, `return document.getElementById('unread').hidden === false`, 25_000)
      if (!(await B.eval<boolean>(`return document.getElementById('messages').scrollTop < 40`)))
        throw new Error(`the view scrolled away from the reader (${label})`)
      const beforeClick = await B.eval<any>(`
        const m = document.getElementById('messages');
        return { top: m.scrollTop, unreadHidden: document.getElementById('unread').hidden, unread: document.getElementById('unread').textContent };
      `)
      await B.eval(`document.getElementById('to-bottom').click(); return 1`)
      const afterClick = await B.eval<any>(`
        const m = document.getElementById('messages');
        return new Promise((r) => setTimeout(() => r({
          top: m.scrollTop, unreadHidden: document.getElementById('unread').hidden,
          unread: document.getElementById('unread').textContent,
          gap: m.scrollHeight - m.scrollTop - m.clientHeight,
          toBottomHidden: document.getElementById('to-bottom').hidden,
        }), 1200));
      `)
      console.log('   before:', JSON.stringify(beforeClick), 'after:', JSON.stringify(afterClick))
      await B.waitFor(`back at the newest message (${label})`, `
        const m = document.getElementById('messages');
        return m.scrollHeight - m.scrollTop - m.clientHeight < 80 && document.getElementById('to-bottom').hidden;
      `, 10_000)
      if (!(await B.eval<boolean>(seen(tail)))) throw new Error(`the newest message is missing (${label})`)
      step(`${label} layout: the view stays put, counts what arrived, and returns to it`)
    }

    scenario('the phone layout')
    // A phone is not a narrow desktop: a compact viewport shows ONE pane, so the
    // conversation must fill the screen, the composer must be reachable, and the
    // way back to the contact list must exist at all.
    //
    // Both orientations, because width alone was the wrong condition: a phone in
    // LANDSCAPE is 852 wide and 393 tall, sailed past every "phone" breakpoint,
    // and got the old stacked layout — contact list on screen, conversation
    // somewhere below the fold, nothing scrolling. That is what a user reported.
    for (const [w, h, label] of [[390, 780, 'portrait'], [852, 393, 'landscape']] as const) {
    await B.resize(w, h)
    // Enough transcript to overflow at this size. Re-opening a contact clears
    // the messages box, so without this the scroll assertion measures an empty
    // list rather than the layout.
    await B.eval(`
      const box = document.getElementById('messages');
      for (let i = 0; i < 12; i++) {
        const row = document.createElement('div'); row.className = 'mrow ' + (i % 2 ? 'out' : 'in');
        row.dataset.ts = String(Date.now());
        row.innerHTML = '<div class="bubble"><div class="b-text">wypełniacz ' + i + '</div><div class="b-meta">12:00 UTC</div></div>';
        box.appendChild(row);
      }
      box.scrollTop = box.scrollHeight;
      return 1;
    `)
    const phone = await B.eval<any>(`
      const app = document.getElementById('app'), m = document.getElementById('messages');
      const back = document.getElementById('btn-back'), comp = document.querySelector('.composer');
      const cr = comp.getBoundingClientRect();
      return {
        onePane: getComputedStyle(document.querySelector('.sidebar')).display === 'none',
        chatOpen: app.classList.contains('chat-open'),
        backVisible: back.getBoundingClientRect().height > 0,
        composerInView: cr.bottom <= window.innerHeight + 1,
        transcriptScrolls: m.scrollHeight > m.clientHeight,
        appFitsViewport: app.getBoundingClientRect().height <= window.innerHeight + 1,
        appHeight: getComputedStyle(app).height + ' / viewport ' + window.innerHeight,
      };
    `)
    console.log(`   ${label}: ` + JSON.stringify(phone))
    for (const [k, want] of [['onePane', true], ['chatOpen', true], ['backVisible', true], ['composerInView', true], ['transcriptScrolls', true], ['appFitsViewport', true]] as const) {
      if (phone[k] !== want) throw new Error(`phone layout (${label}): ${k} was ${phone[k]}, expected ${want}`)
    }
    await B.eval(`document.getElementById('btn-back').click(); return 1`)
    const backToList = await B.eval<boolean>(`return getComputedStyle(document.querySelector('.sidebar')).display !== 'none'`)
    if (!backToList) throw new Error(`phone layout (${label}): the back button did not return to the contact list`)
    await openContact(B, 'sim-a') // back into the conversation for the next size
    await B.waitFor('the conversation again', `return document.getElementById('app').classList.contains('chat-open')`, 15_000)
    await sleep(400)
    step(`${label}: one pane, a way back, and a composer above the fold`)
    const shortShape = await B.eval<boolean>(`return getComputedStyle(document.querySelector('.chat-head')).paddingTop === '8px'`)
    if (shortShape !== (label === 'landscape')) throw new Error(`phone layout (${label}): the short-screen header is ${shortShape ? 'on' : 'off'}`)
    if (label === 'portrait') {
      // The keyboard, as the Android app sees it since 0.6.32: a field has
      // focus and the window is resized to the part above the keys. A portrait
      // phone typing is not a phone on its side (2026-09-26: the header jumped).
      const head0 = await B.eval<string>(`return getComputedStyle(document.querySelector('.chat-head')).paddingTop`)
      await B.eval(`document.getElementById('msg-input').focus(); return 1`)
      await B.resize(390, 350)
      const typing = await B.eval<any>(`return { pad: getComputedStyle(document.querySelector('.chat-head')).paddingTop, h: innerHeight, w: innerWidth }`)
      if (typing.pad !== head0) throw new Error(`phone layout: the keyboard switched to the landscape shape: ${JSON.stringify(typing)} (was ${head0})`)
      await B.eval(`document.getElementById('msg-input').blur(); return 1`)
      await B.resize(390, 780)
      await sleep(200)
      step('portrait with the keyboard up keeps its header: no landscape shape')
    }
    }

    scenario('Back on a phone closes what is on top, and only then leaves')
    // The Android key/gesture walks the webview's history (Tauri's AppPlugin,
    // no listener) and leaves the app when there is none; in a phone's browser
    // it leaves the page and the session. So: a window over the conversation,
    // Back closes the window; Back again returns to the contact list; the page
    // is still the same signed-in page throughout.
    {
      await B.resize(390, 780)
      if (!(await B.eval<boolean>(`return document.getElementById('app').classList.contains('chat-open')`))) {
        await openContact(B, 'sim-a')
        await B.waitFor('the conversation, for Back', `return document.getElementById('app').classList.contains('chat-open')`, 15_000)
      }
      const pub0 = await B.eval<string>(`return window.__pub`)
      await B.eval(`document.getElementById('btn-add-peer').click(); return 1`)
      await B.waitFor('a window over the conversation', `return document.getElementById('add-modal').classList.contains('open')`, 5_000)
      await sleep(150) // the history entry is armed on the next microtask
      await B.eval(`history.back(); return 1`)
      await B.waitFor('Back closed the window, not the conversation', `
        return !document.getElementById('add-modal').classList.contains('open')
          && document.getElementById('app').classList.contains('chat-open');
      `, 5_000)
      await sleep(150)
      await B.eval(`history.back(); return 1`)
      await B.waitFor('Back again returned to the contact list', `
        return !document.getElementById('app').classList.contains('chat-open')
          && getComputedStyle(document.querySelector('.sidebar')).display !== 'none';
      `, 5_000)
      const still = await B.eval<any>(`return { pub: window.__pub, state: history.state }`)
      if (still.pub !== pub0) throw new Error(`Back left the signed-in page: ${JSON.stringify(still)}`)
      if (still.state?.ecBack) throw new Error('with nothing open, a Back entry is still armed - the next Back would not leave')
      await openContact(B, 'sim-a') // where the next step expects B
      await B.waitFor('the conversation again, after Back', `return document.getElementById('app').classList.contains('chat-open')`, 15_000)
      step('Back closed the window, then the conversation, and the page stayed signed in')
    }

    // The row's hidden actions (2026-09-26: tapping the right of a contact
    // row, where nothing shows, opened "rename"). On a touch phone the
    // invisible pencil must not be hit; after the long-press that reveals it,
    // it must be. elementFromPoint IS the hit test a tap makes.
    await B.resize(390, 780, true)
    await B.eval(`document.getElementById('btn-back').click(); return 1`)
    const hit = await B.eval<any>(`
      const row = [...document.querySelectorAll('#pane-contacts .contact')].find((r) => r.querySelector('.c-edit'));
      if (!row) return { row: false };
      // Measure where the actions are while REVEALED, then tap those same
      // points with them hidden. Since 0.6.42 a hidden action takes no room on
      // touch (display:none, its box is 0x0 at the corner), so its own box
      // says nothing about the spot a finger lands on.
      row.classList.add('show-actions');
      const pt = (sel) => { const r = row.querySelector(sel).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] };
      const pe = pt('.c-edit'), px = pt('.c-x');
      const hitAt = ([x, y]) => document.elementFromPoint(x, y);
      const shown = { edit: !!hitAt(pe)?.closest('.c-edit'), x: !!hitAt(px)?.closest('.c-x') };
      row.classList.remove('show-actions');
      const hidden = { edit: !!hitAt(pe)?.closest('.c-edit'), x: !!hitAt(px)?.closest('.c-x'), row: hitAt(pe)?.closest('.contact') === row && hitAt(px)?.closest('.contact') === row };
      return { row: true, hidden, shown, pe, px };
    `)
    if (!hit.row) throw new Error('no contact row with actions to test')
    if (hit.hidden.edit || hit.hidden.x || !hit.hidden.row) throw new Error(`a tap on an invisible row action hits it: ${JSON.stringify(hit)}`)
    if (!hit.shown.edit || !hit.shown.x) throw new Error(`revealed row actions cannot be tapped: ${JSON.stringify(hit)}`)
    step('a tap where a row action is hidden opens the row; revealed, the action takes the tap')
    await B.resize(1200, 800)

    } // end !GROUP_ONLY

    scenario('a group: create, invite over 1:1, and a broadcast reaches the member')
    // A makes a group with sim-b. The Sender-Key Distribution rides the existing
    // AB 1:1 ratchet; B joins and hands its own key back; then A's broadcast on
    // the group topic reaches B (§8, all-ECDH, deniable).
    await A.eval(`document.getElementById('tab-groups').click(); document.getElementById('btn-new-group').click(); return 1`)
    await A.waitFor('the new-group modal', `return document.getElementById('group-modal').classList.contains('open')`, 6_000)
    await A.eval(`
      document.getElementById('group-name').value = 'Testowa';
      const cb = [...document.querySelectorAll('#group-members .gmember')].find((r) => r.textContent.includes('sim-b'))?.querySelector('input');
      if (!cb) throw new Error('sim-b is not selectable as a member');
      cb.checked = true;
      document.getElementById('group-create').click(); return 1;
    `)
    await A.waitFor('A opened the group view', `return document.getElementById('peer-name').textContent.includes('Testowa')`, 10_000)
    await B.waitFor('B received the group invite', `return !!document.querySelector('#pane-groups .contact')`, 40_000)
    step('group created on A, invite delivered to B over the 1:1 ratchet')

    const gmsg = `grupa-${Date.now().toString(36)}`
    let groupDelivered = false
    for (let i = 0; i < 10 && !groupDelivered; i++) {
      await A.eval(`document.getElementById('msg-input').value = ${JSON.stringify(gmsg)}; document.getElementById('send').click(); return 1`)
      await sleep(4_000)
      groupDelivered = await B.eval<boolean>(`
        const g = document.querySelector('#pane-groups .contact'); if (g) g.click();
        return document.getElementById('messages').textContent.includes(${JSON.stringify(gmsg)});
      `)
    }
    if (!groupDelivered) throw new Error('group broadcast did not reach the member')
    step('a broadcast on the group topic reached the member (with the sender label)')
    // A group broadcast has no acks — it must read "wysłano", never hang on "wysyłam...".
    const groupSent = await A.eval<boolean>(`return document.getElementById('messages').textContent.includes('wysłano') && !document.getElementById('messages').textContent.includes('wysyłam')`)
    if (!groupSent) throw new Error('a group message should show "wysłano", not hang on "wysyłam"')
    step('a sent group message reads "wysłano" (no perpetual "wysyłam")')
    // Editing is 1:1 only (`lib/edits.ts`): a broadcast has no acknowledgements,
    // so the sender could never be told a correction did not land. The control
    // is therefore absent here — not present and failing quietly.
    const groupEdit = await A.eval<boolean>(`
      return [...document.querySelectorAll('#messages .mrow.out')].some((r) => !!r.querySelector('.b-edit'))`)
    if (groupEdit) throw new Error('a group message offers — editing cannot be honest without acks')
    step('no edit control on a group message (no acks to prove a correction landed)')

    // ---- mentions -----------------------------------------------------------
    // The oldest debt in this harness: mentions shipped in August and nothing
    // ever clicked one. Every property worth having is cross-client and cannot
    // be reached by a unit test — the key hint travels, the NAME does not, and
    // each reader resolves the hint against its own roster.
    scenario('a mention resolves on the other side, by key and not by name')
    const picked = await A.eval<any>(`
      const inp = document.getElementById('msg-input');
      inp.value = '@'; inp.dispatchEvent(new Event('input'));
      const pop = document.getElementById('mention-pop');
      if (pop.hidden || !pop.children.length) return { opened: false };
      const names = [...pop.querySelectorAll('.nm')].map((n) => n.textContent);
      pop.querySelector('.mrow-pick').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      return { opened: true, names, field: inp.value };`)
    if (!picked.opened) throw new Error('typing @ in a group offered nobody')
    if (!picked.names.includes('sim-b')) throw new Error(`the picker offered ${JSON.stringify(picked.names)}, not the member`)
    // What the composer shows is a NAME. The four bytes of key are attached at
    // send — an earlier build wrote the whole token into the field and the
    // person editing the sentence had to type around eight characters of hex.
    if (!String(picked.field).startsWith('@sim-b') || String(picked.field).includes('#')) {
      throw new Error(`the composer shows "${picked.field}" — the hint must not be in the field`)
    }
    step('typing @ offers the roster, and the field shows a name, not a key')

    const mentionTok = `wzm-${Date.now().toString(36)}`
    await A.eval(`
      const inp = document.getElementById('msg-input');
      inp.value = inp.value + ' ${mentionTok}';
      document.getElementById('send').click(); return 1`)
    await B.waitFor('the mention arrived at the person named', `
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(mentionTok)}));
      if (!row) return false;
      const c = row.querySelector('.mention');
      return !!c && c.classList.contains('you');`, 25_000)
    const asRead = await B.eval<any>(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(mentionTok)}));
      const c = row.querySelector('.mention');
      return { text: c.textContent, body: row.querySelector('.b-text').textContent, title: c.title };`)
    // B is the one mentioned, so B's own client resolves the hint to itself and
    // prints B's own name for it. The hint never appears as text: it is how the
    // mention was addressed, not part of what was said.
    if (!String(asRead.text).startsWith('@sim-b')) throw new Error(`the chip reads "${asRead.text}"`)
    if (String(asRead.body).includes('#')) throw new Error('the key hint is visible as text in the message')
    step('the mentioned member sees a chip their own client resolved, with no key in the text')

    // A hint that matches nobody in this room stays plain text — a message does
    // not get to stage the presence of somebody who is not in the conversation.
    const strayTok = `obcy-${Date.now().toString(36)}`
    await send(A, `@Nikt#deadbeef ${strayTok}`)
    await B.waitFor('the stray mention arrived', seen(strayTok), 25_000)
    const stray = await B.eval<boolean>(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(strayTok)}));
      return !!row && !row.querySelector('.mention') && row.textContent.includes('@Nikt#deadbeef');`)
    if (!stray) throw new Error('a hint matching nobody was drawn as a mention')
    step('a hint that matches nobody here stays text, and is not drawn as anybody')
    if (process.env.SHOT) { // capture the group view + Network tab at desktop width
      const dir = process.env.SHOT_DIR ?? '/tmp'
      await A.resize(1400, 860)
      await A.eval(`document.getElementById('members-cluster')?.click(); return 1`)
      await sleep(400)
      await A.screenshot(`${dir}/group-view.png`)
      await A.eval(`document.getElementById('members-pop').hidden = true; document.getElementById('btn-settings').click(); return 1`)
      await sleep(2700) // let a refresh tick populate the status
      await A.screenshot(`${dir}/network-view.png`)
      await A.eval(`document.getElementById('btn-close-drawer').click(); return 1`)
      step(`screenshots -> ${dir}/{group-view,network-view}.png`)
    }

    scenario('group membership: admin removes a member (locked out), then re-adds (rejoins)')
    // A is the admin (roster[0], the creator). Removing sim-b rekeys the group to a
    // NEW topic and does NOT send B the new SKD, so B stays on the old topic and
    // stops receiving. Re-adding gives B a newer epoch -> it rejoins and receives again.

    // --- remove ---
    await A.eval(`document.getElementById('members-cluster').click(); return 1`)
    await A.waitFor('the remove button for sim-b', `
      return [...document.querySelectorAll('#members-pop .member-row')].some((r) => r.textContent.includes('sim-b') && r.querySelector('.m-rm'));
    `, 6_000)
    await A.eval(`
      [...document.querySelectorAll('#members-pop .member-row')].find((r) => r.textContent.includes('sim-b')).querySelector('.m-rm').click(); return 1;
    `)
    await A.waitFor('A group shrank to 1 member', `return document.getElementById('peer-status').textContent.trim().startsWith('1 ')`, 12_000)
    step('admin removed sim-b — the group rekeyed to a new topic, A now shows 1 member')

    const afterRm = `removed-${Date.now().toString(36)}`
    await A.eval(`document.getElementById('msg-input').value = ${JSON.stringify(afterRm)}; document.getElementById('send').click(); return 1`)
    await sleep(6_000)
    const leaked = await B.eval<boolean>(`
      const g = document.querySelector('#pane-groups .contact'); if (g) g.click();
      return document.getElementById('messages').textContent.includes(${JSON.stringify(afterRm)});
    `)
    if (leaked) throw new Error('a removed member still received a group message — lockout failed')
    step('a message sent after removal did NOT reach the removed member (locked out)')

    // --- re-add ---
    await A.eval(`document.getElementById('members-cluster').click(); return 1`)
    await A.waitFor('the add-member toggle', `return !!document.querySelector('#members-pop .m-add-toggle')`, 8_000)
    await A.eval(`document.querySelector('#members-pop .m-add-toggle').click(); return 1`)
    await A.waitFor('sim-b in the add picker', `
      return [...document.querySelectorAll('#members-pop .m-add-pub')].some((b) => b.textContent.includes('sim-b'));
    `, 6_000)
    await A.eval(`
      [...document.querySelectorAll('#members-pop .m-add-pub')].find((b) => b.textContent.includes('sim-b')).click(); return 1;
    `)
    await A.waitFor('A group back to 2 members', `return document.getElementById('peer-status').textContent.trim().startsWith('2 ')`, 12_000)
    step('admin re-added sim-b — the group rekeyed again, A shows 2 members')

    const afterAdd = `readded-${Date.now().toString(36)}`
    let rejoined = false
    for (let i = 0; i < 12 && !rejoined; i++) {
      await A.eval(`document.getElementById('msg-input').value = ${JSON.stringify(afterAdd + '-' + i)}; document.getElementById('send').click(); return 1`)
      await sleep(1_500)
      rejoined = await B.eval<boolean>(`
        const g = document.querySelector('#pane-groups .contact'); if (g) g.click();
        return document.getElementById('messages').textContent.includes(${JSON.stringify(afterAdd)});
      `)
    }
    if (!rejoined) throw new Error('re-added member did not receive group messages after rejoining')
    step('re-added member rejoined on the new epoch and received a broadcast again')

    scenario('a SECOND group also works (not just the first)')
    // Reported: only the first group worked. Make a second group with the same
    // member and prove a broadcast in IT reaches B too.
    await A.eval(`document.getElementById('tab-groups').click(); document.getElementById('btn-new-group').click(); return 1`)
    await A.waitFor('the new-group modal (2nd)', `return document.getElementById('group-modal').classList.contains('open')`, 6_000)
    await A.eval(`
      document.getElementById('group-name').value = 'Testowa2';
      const cb = [...document.querySelectorAll('#group-members .gmember')].find((r) => r.textContent.includes('sim-b'))?.querySelector('input');
      if (!cb) throw new Error('sim-b is not selectable');
      cb.checked = true;
      document.getElementById('group-create').click(); return 1;
    `)
    await A.waitFor('A opened the 2nd group view', `return document.getElementById('peer-name').textContent.includes('Testowa2')`, 10_000)
    await B.waitFor('B received the 2nd group invite', `return document.querySelectorAll('#pane-groups .contact').length >= 2`, 40_000)
    step('second group created on A, invite delivered to B')
    const g2msg = `grupa2-${Date.now().toString(36)}`
    let delivered2b = false
    for (let i = 0; i < 10 && !delivered2b; i++) {
      await A.eval(`document.getElementById('msg-input').value = ${JSON.stringify(g2msg)}; document.getElementById('send').click(); return 1`)
      await sleep(4_000)
      delivered2b = await B.eval<boolean>(`
        const g = [...document.querySelectorAll('#pane-groups .contact')].find((c) => c.querySelector('.c-name')?.textContent === 'Testowa2');
        if (g) g.click();
        return document.getElementById('messages').textContent.includes(${JSON.stringify(g2msg)});
      `)
    }
    if (!delivered2b) throw new Error('the SECOND group broadcast did not reach the member')
    step('a broadcast in the second group reached the member too')

    // ---- the search box, on both lists ---------------------------------------
    // It sits above the tabs, so it reads as filtering whatever is on screen —
    // and it filtered contacts only, which made it a control that took input and
    // did nothing on the Groups tab. Cheap to regress, invisible when it does.
    scenario('the search box filters the list that is open')
    const search = await A.eval<any>(`
      const box = document.getElementById('contact-search');
      const names = () => [...document.querySelectorAll('#pane-contacts .contact .c-name')].map((n) => n.textContent);
      const before = names();
      box.value = 'sim-b'; box.dispatchEvent(new Event('input'));
      const narrowed = names();
      box.value = 'zzzz-nie-ma'; box.dispatchEvent(new Event('input'));
      const none = names();
      const empty = (document.querySelector('#pane-contacts .pane-label') || {}).textContent || '';
      box.value = ''; box.dispatchEvent(new Event('input'));
      return { before, narrowed, none, empty, restored: names() };
    `)
    if (!search.before.length) throw new Error('no contacts to filter')
    if (search.narrowed.length !== 1) throw new Error(`filtering left ${search.narrowed.length} contacts, expected 1`)
    if (search.none.length !== 0 || !/dopasowa|match/.test(search.empty)) {
      throw new Error(`a filter matching nothing did not say so: ${JSON.stringify(search.empty)}`)
    }
    if (search.restored.length !== search.before.length) throw new Error('clearing the box did not bring the list back')
    step('contacts narrow, say so when nothing matches, and come back')

    // The presence filter (lib/presencefilter.ts): one button, All -> Online ->
    // Offline -> All, keyed on the row's dot. Pressed with real mouse events.
    {
      await A.send('Page.bringToFront', {}, true)
      // A desktop window: under GROUP_ONLY (the CI job) nothing has resized A
      // yet, and headless Chrome starts at 800x600 - the one-pane layout, where
      // an open group hides the list and this button has no box at all (red
      // CI from 0.8.4 to 0.8.6; the full run passed because it resizes first).
      await A.resize(1200, 800); await sleep(300)
      // The group scenarios before this one leave A on the Groups tab, where the
      // contacts head (and this button) is hidden.
      await A.eval(`document.getElementById('tab-contacts').click(); return 1`)
      const press = async () => {
        const r = JSON.parse(await A.eval<string>(`const r = document.getElementById('contact-presence').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })`))
        await A.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 }, true)
        await sleep(60)
        await A.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 }, true)
        await sleep(150)
      }
      const read = () => A.eval<any>(`
        const btn = document.getElementById('contact-presence');
        const rows = [...document.querySelectorAll('#pane-contacts .contact')].map((b) => ({
          name: b.querySelector('.c-name').textContent,
          lit: !!b.querySelector('.dot.ok, .dot.online'),
          unread: !!b.querySelector('.c-unread') }));
        const label = [...btn.children].find((s) => getComputedStyle(s).visibility === 'visible');
        return { f: btn.dataset.f, w: Math.round(btn.getBoundingClientRect().width), label: label ? label.textContent : '', rows,
                 empty: (document.querySelector('#pane-contacts .pane-label') || {}).textContent || '' };
      `)
      const all = await read()
      if (all.f !== 'all' || !/Wszyscy|All/.test(all.label)) throw new Error(`the filter did not start at "all": ${all.f} / ${all.label}`)
      const lit = all.rows.filter((r: any) => r.lit).map((r: any) => r.name)
      const grey = all.rows.filter((r: any) => !r.lit).map((r: any) => r.name)
      const unread = all.rows.filter((r: any) => r.unread).length
      if (!lit.length) throw new Error('no lit contact on A - the online filter would be tested on nothing')
      await press(); const on = await read()
      await press(); const off = await read()
      await press(); const back = await read()
      const names = (s: any) => s.rows.map((r: any) => r.name)
      if (on.f !== 'online' || off.f !== 'offline' || back.f !== 'all') {
        const hit = await A.eval<string>(`const r = document.getElementById('contact-presence').getBoundingClientRect();
          const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          return JSON.stringify({ rect: [r.x, r.y, r.width, r.height], hit: e ? (e.id || e.className || e.tagName) : null, front: document.hasFocus(), vis: document.visibilityState })`)
        throw new Error(`the button did not step all -> online -> offline -> all: ${on.f} ${off.f} ${back.f}; ${hit}`)
      }
      if (!lit.every((n: string) => names(on).includes(n))) throw new Error(`"online" hid a lit contact: ${JSON.stringify(names(on))}`)
      // unread rows and the open conversation are kept on purpose; nothing else grey
      if (on.rows.filter((r: any) => !r.lit).length > unread + 1) throw new Error(`"online" kept grey contacts: ${JSON.stringify(on.rows)}`)
      if (!grey.every((n: string) => names(off).includes(n))) throw new Error(`"offline" hid a grey contact: ${JSON.stringify(names(off))}`)
      if (off.rows.filter((r: any) => r.lit).length > unread + 1) throw new Error(`"offline" kept lit contacts: ${JSON.stringify(off.rows)}`)
      if (!off.rows.length && !/online/.test(off.empty)) throw new Error(`an empty "offline" list did not say why: ${JSON.stringify(off.empty)}`)
      if (back.rows.length !== all.rows.length) throw new Error('back at "all", the list did not come back whole')
      if (new Set([all.w, on.w, off.w]).size !== 1) throw new Error(`the button changed width as it stepped: ${all.w}/${on.w}/${off.w}`)
      step(`presence filter: ${all.rows.length} all, ${on.rows.length} online, ${off.rows.length} offline, button ${all.w}px wide in every state`)
    }

    // Each list has its own box now, inside its own tab — the single box above
    // the tabs claimed to filter whatever was on screen and filtered one thing.
    const onGroups = await A.eval<any>(`
      document.getElementById('tab-groups').click();
      const box = document.getElementById('group-search');
      const rows = () => document.querySelectorAll('#pane-groups .contact').length;
      const all = rows();
      const contactsBoxHidden = document.getElementById('head-contacts').hidden;
      box.value = 'zzzz-nie-ma'; box.dispatchEvent(new Event('input'));
      const filtered = rows();
      box.value = ''; box.dispatchEvent(new Event('input'));
      const back = rows();
      document.getElementById('tab-invites').click();
      const hiddenOnNetwork = document.getElementById('head-contacts').hidden
                           && document.getElementById('head-groups').hidden;
      document.getElementById('tab-contacts').click();
      return { all, filtered, back, hiddenOnNetwork, contactsBoxHidden,
               shownAgain: !document.getElementById('head-contacts').hidden };
    `)
    if (!onGroups.contactsBoxHidden) throw new Error("the contacts box followed us onto the Groups tab")
    if (onGroups.all === 0) throw new Error('no groups to filter — the scenario is not testing anything')
    if (onGroups.filtered !== 0) throw new Error('the groups box does not filter groups')
    if (onGroups.back !== onGroups.all) throw new Error('clearing the box did not bring the groups back')
    if (!onGroups.hiddenOnNetwork) throw new Error('a search box stayed on the Invites tab, where it filters nothing')
    if (!onGroups.shownAgain) throw new Error('the box did not come back on the Contacts tab')
    step('groups have their own box, and neither follows onto Invites')

    scenario('a group survives a reload (persisted crypto state)')
    // The group is in-memory only until persisted; a reload must bring it back
    // from the cache AND keep the chains, so A can still broadcast to B.
    const groupsBefore = await A.eval<number>(`return document.querySelectorAll('#pane-groups .contact').length`)
    if (groupsBefore === 0) throw new Error('precondition: A has no group to persist')
    await A.reload(A_URL)
    await login(A, 'sim-a')
    await A.waitFor('A restored the group from cache', `return !!document.querySelector('#pane-groups .contact')`, 20_000)
    step('the group reappeared from cache after reload')
    // §10: the group state on disk must be encrypted — an ec-gcache blob, not the
    // readable ec-groups plaintext, and not JSON we can eyeball group_secret out of.
    const cacheShape = await A.eval<{ enc: boolean; plaintext: boolean; readable: boolean; gids: string[] }>(`
      return (async () => {
      const n = window.__storeNames;
      const kv = { keys: () => Object.keys(localStorage), get: (k) => localStorage.getItem(k), set: () => {}, remove: () => {} };
      const gids = await n.groups(kv);
      const blobs = await Promise.all(gids.map(async (g) => localStorage.getItem(await n.scoped('group', g))));
      const encK = blobs.find((b) => !!b);
      return { enc: !!encK, plaintext: Object.keys(localStorage).includes('ec-groups-${idA}'),
               readable: encK ? encK.trim().startsWith('{') : false, gids };
      })();
    `)
    if (!cacheShape.enc) throw new Error('no encrypted ec-gcache blob after reload')
    if (cacheShape.plaintext) throw new Error('a B1 plaintext ec-groups blob is still present')
    if (cacheShape.readable) throw new Error('the group cache blob is readable JSON — not encrypted')
    await noIdentityInNames(A, [idA, pubB, ...cacheShape.gids])
    step('the group cache on disk is §10-encrypted (no plaintext group_secret at rest), and no name says which group')
    const gmsg2 = `po-reload-${Date.now().toString(36)}`
    // A now has two groups; target "Testowa" by exact name on BOTH sides so the two
    // browsers are provably in the same room (a bare .contact could pick different ones).
    const pickTestowa = `const g = [...document.querySelectorAll('#pane-groups .contact')].find((c) => c.querySelector('.c-name')?.textContent === 'Testowa'); if (g) g.click();`
    let delivered2 = false
    for (let i = 0; i < 10 && !delivered2; i++) {
      await A.eval(`${pickTestowa} document.getElementById('msg-input').value = ${JSON.stringify(gmsg2)}; document.getElementById('send').click(); return 1`)
      await sleep(4_000)
      delivered2 = await B.eval<boolean>(`${pickTestowa} return document.getElementById('messages').textContent.includes(${JSON.stringify(gmsg2)})`)
    }
    if (!delivered2) throw new Error('after reload, A could not broadcast to the group (chain state lost?)')
    step('after reload the send chain continued — A still broadcasts to the member')

    // ---- pins: the one thing allowed to survive a reload ---------------------
    scenario('a pinned message comes back as the first one in the room')
    // A transcript is ephemeral by design, so this asserts BOTH halves of the
    // exception: what is kept is encrypted at rest under the identity's own key,
    // and it comes back at the TOP rather than wherever it originally sat.
    const pinText = `przypnij-${Date.now().toString(36)}`
    await A.eval(`${pickTestowa} document.getElementById('msg-input').value = ${JSON.stringify(pinText)}; document.getElementById('send').click(); return 1`)
    await A.waitFor('the message to pin is in the transcript',
      `return document.getElementById('messages').textContent.includes(${JSON.stringify(pinText)})`, 20_000)
    // The pin control lives in the hover bar; a programmatic click does not need
    // the hover, but it DOES need the once-a-session consent answered.
    await A.eval(`
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(pinText)}));
      if (!row) throw new Error('no row to pin');
      row.querySelector('.b-pin').click(); return 1`)
    await A.waitFor('the pin consent dialog opened',
      `return document.getElementById('ask-modal').classList.contains('open')`, 10_000)
    await A.eval(`document.getElementById('ask-yes').click(); return 1`)
    await A.waitFor('the message is marked as pinned', `
      const row = [...document.querySelectorAll('#messages .mrow')].find((r) => r.textContent.includes(${JSON.stringify(pinText)}));
      return !!row && row.classList.contains('pinned')`, 10_000)
    step('a message was pinned, after the once-a-session consent')

    // The key NAME is checked as well as the blob: it used to be
    // `ec-pins-<kid>-<roomId>`, and a 1:1 room id is the contact's public key.
    // This pin is in the group, so the room is one of the group ids in the index.
    const pinShape = await A.eval<{ enc: boolean; readable: boolean; gids: string[] }>(`
      return (async () => {
      const n = window.__storeNames;
      const kv = { keys: () => Object.keys(localStorage), get: (k) => localStorage.getItem(k), set: () => {}, remove: () => {} };
      const gids = await n.groups(kv);
      const blobs = (await Promise.all(gids.map(async (g) => localStorage.getItem(await n.scoped('pin', g))))).filter(Boolean);
      return { enc: blobs.length > 0, readable: blobs.some((b) => b.trim().startsWith('{')), gids };
      })();
    `)
    if (!pinShape.enc) throw new Error(`no pin blob after pinning (nothing was kept) in groups ${JSON.stringify(pinShape.gids)}`)
    if (pinShape.readable) throw new Error('the pin blob is readable JSON — not encrypted at rest')
    await noIdentityInNames(A, [idA, pubB, ...pinShape.gids])
    step('the pin store on disk is encrypted, keyed by the identity, and its name does not say whose room it is')

    // §10 (audit 2026-10-11, 1.3): who was last heard and when is metadata, and
    // it sat on disk as plain JSON. B announced to A long ago in this run, so
    // the record exists; it must not read as JSON.
    const seenShape = await A.eval<{ enc: boolean; readable: boolean }>(`
      const v = localStorage.getItem(window.__storeNames.fixed.seen);
      return { enc: !!v, readable: v ? v.trim().startsWith('{') : false };
    `)
    if (!seenShape.enc) throw new Error('no ec-seen record although a contact announced')
    if (seenShape.readable) throw new Error('the last-seen record is readable JSON — not sealed at rest')
    step('the last-seen record on disk is sealed and keyed by the identity')

    await A.reload(A_URL)
    await login(A, 'sim-a')
    await A.waitFor('A restored the group after the pin reload',
      `return !!document.querySelector('#pane-groups .contact')`, 20_000)
    await A.eval(`${pickTestowa} return 1`)
    await A.waitFor('the pinned message is back, first in the room', `
      const rows = [...document.querySelectorAll('#messages .mrow')];
      return rows.length > 0 && rows[0].classList.contains('pinned')
        && rows[0].textContent.includes(${JSON.stringify(pinText)})
        && !!document.querySelector('#messages .sysline.pinhdr')`, 25_000)
    step('after a reload the pinned message is the first thing in the room')

    // ---- invite: a link carries a key, a fingerprint says it is the right one -
    scenario('an invite link travels from A to B and adds the contact')
    const share = await A.eval<any>(`
      document.getElementById('btn-settings').click();
      document.getElementById('btn-share').click();
      return new Promise((res) => setTimeout(() => res({
        link: document.getElementById('share-link').value,
        fp: document.getElementById('share-fp').textContent,
      }), 400));
    `)
    if (!share.link.includes('#i=')) throw new Error(`the share link carries no invite: ${share.link}`)
    // The payload MUST be in the fragment. In the path or the query the web host
    // would log who invited whom, which is the one record this design refuses to
    // create — so it is asserted rather than assumed.
    if (share.link.split('#')[0].includes('i=')) throw new Error('the invite escaped the fragment')
    if (!/^[0-9A-F:]{23}$/.test(share.fp)) throw new Error(`no fingerprint on the share dialog: ${share.fp}`)
    // Close both, or the "was A offered a reply?" check at the end of this
    // scenario reads a share dialog that has been open since this line.
    await A.eval(`
      document.getElementById('share-close').click();
      document.getElementById('btn-close-drawer').click();
      return 1;
    `)
    step(`A produced an invite link, fingerprint ${share.fp}`)

    // First the LIVE case, because it is the likely one: someone already signed
    // in clicks the link. Changing only the fragment is a same-document
    // navigation — no script runs — so this passes only because the app listens
    // for hashchange. It did not, and this is how that was found.
    await B.eval(`location.hash = ${JSON.stringify(share.link.slice(share.link.indexOf('#') + 1))}; return 1`)
    await B.waitFor('the invite is noticed by an already-open app', `
      return document.getElementById('import-modal').classList.contains('open');
    `, 10_000)
    await B.eval(`document.getElementById('import-cancel').click(); return 1`)
    step('a signed-in B notices an invite that only changed the fragment')

    // The same link arriving IN A MESSAGE, which is how it came on 2026-09-25:
    // the arrow opened a new tab like any other link, and on an iPhone that
    // cost the conversation. An invite to this app opens here instead.
    await send(A, `Tu masz zaproszenie ${share.link}`)
    await B.waitFor('the invite message arrived', `
      return [...document.querySelectorAll('#messages .b-text a.lnk')].some((a) => a.dataset.invite === '1');
    `, 25_000)
    const inMsg = await B.eval<any>(`
      window.__opened = 0; const wo = window.open; window.open = (...a) => { window.__opened++; return null };
      const before = location.href, rows = document.querySelectorAll('#messages .mrow').length;
      const a = [...document.querySelectorAll('#messages .b-text a.lnk')].reverse().find((x) => x.dataset.invite === '1');
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
      a.dispatchEvent(ev);
      window.open = wo;
      return { prevented: ev.defaultPrevented, opened: window.__opened, same: location.href === before,
               ask: document.getElementById('ask-modal').classList.contains('open'),
               rowsKept: document.querySelectorAll('#messages .mrow').length === rows && rows > 0 };
    `)
    await B.waitFor('the invite in a message opens the add-contact window', `
      return document.getElementById('import-modal').classList.contains('open');
    `, 10_000)
    if (!inMsg.prevented || inMsg.opened || !inMsg.same) throw new Error(`an invite link in a message left the page: ${JSON.stringify(inMsg)}`)
    if (inMsg.ask) throw new Error('an invite to this app asked about leaving it')
    if (!inMsg.rowsKept) throw new Error(`the conversation did not survive the click: ${JSON.stringify(inMsg)}`)
    await B.eval(`document.getElementById('import-cancel').click(); return 1`)
    step('an invite link in a message opens the add-contact window in place, the conversation stays')

    // The desktop app has NO ADDRESS BAR, so a link sent by any other channel
    // can only get in by being pasted — until this existed, invites were a
    // web-only feature there. Pasted with the sentence around it, because that
    // is how a link arrives out of a messenger, and from an origin that is not
    // this window's, because the sender's app wrote it.
    await B.eval(`
      document.getElementById('btn-add-peer').click();
      document.getElementById('add-name').value = 'wklejony';
      document.getElementById('add-pub').value =
        'ktoś Ci przysyła: https://onchato.com/i' + ${JSON.stringify(share.link.slice(share.link.indexOf('#')))} + ' — dodaj mnie';
      document.getElementById('add-save').click();
      return 1;
    `)
    await B.waitFor('a pasted link opens the import window', `
      return document.getElementById('import-modal').classList.contains('open');
    `, 10_000)
    const pasted = await B.eval<any>(`return {
      fp: document.getElementById('import-fp').textContent,
      name: document.getElementById('import-name').value,
      stores: [...document.querySelectorAll('#import-store input')].map((i) => i.value),
      hemShown: !document.querySelector('#import-store input[value="hem"]').closest('.store-opt').hidden,
      addOpen: document.getElementById('add-modal').classList.contains('open'),
    }`)
    // The whole point of routing through this window rather than adding the
    // contact directly: a pasted link gets the same fingerprint check a clicked
    // one does. If these ever differ, the paste path has become the soft way in.
    if (pasted.fp !== share.fp) throw new Error(`a pasted link produced a different fingerprint: ${share.fp} -> ${pasted.fp}`)
    if (pasted.name !== 'wklejony') throw new Error(`the typed name lost to the sender's: ${pasted.name}`)
    if (pasted.addOpen) throw new Error('the add window stayed open behind the import window')
    if (!pasted.stores.includes('none')) throw new Error('an imported invite still cannot be kept ephemerally')
    // These identities are software profiles, which have no HEM at all — so the
    // HEM row must not be on offer. `display:flex` beats [hidden], so this is
    // asserted rather than assumed; without the CSS rule it silently reappears.
    if (pasted.hemShown) throw new Error('a software profile was offered to store the key in a HEM')
    await B.eval(`document.getElementById('import-cancel').click(); return 1`)
    step('a pasted link lands in the same import window, with a choice of where to keep it')

    // The same journey from the tab where invites are MINTED. Someone handed an
    // invite looks where invites live, not under "add a peer by key" -- and in
    // the packaged app, which has no address bar, this is the only door that
    // does not mean retyping a key.
    await B.eval(`document.getElementById('tab-invites').click(); return 1`)
    await B.waitFor('the invites tab', `return !document.getElementById('head-invites').hidden`, 10_000)
    const redeem = async (what: string, text: string) => {
      await B.eval(`
        document.getElementById('btn-have-invite').click();
        document.getElementById('paste-input').value = ${JSON.stringify(text)};
        document.getElementById('paste-go').click();
        return 1;
      `)
      await B.waitFor(what, `return document.getElementById('import-modal').classList.contains('open')`, 10_000)
      const got = await B.eval<any>(`return {
        fp: document.getElementById('import-fp').textContent,
        pasteOpen: document.getElementById('paste-modal').classList.contains('open'),
      }`)
      // The point of the whole detour: this door reaches the SAME check. If a
      // fingerprint ever differs between the doors, one of them is the soft way in.
      if (got.fp !== share.fp) throw new Error(`${what}: fingerprint ${got.fp} != ${share.fp}`)
      if (got.pasteOpen) throw new Error(`${what}: the paste window stayed open behind the import window`)
      await B.eval(`document.getElementById('import-cancel').click(); return 1`)
    }
    await redeem('a whole link redeemed from the invites tab', share.link)
    // Nothing is trusted for its shape. This is the identical decoder, handed
    // the payload with the `#i=` worn off -- what someone reads out loud.
    await redeem('a BARE code redeemed from the invites tab', share.link.slice(share.link.indexOf('#i=') + 3))
    // ...and a refusal happens where the text is, with the window still open to
    // fix. The import window cannot say this: it has no fingerprint to show.
    const junk = await B.eval<any>(`
      document.getElementById('btn-have-invite').click();
      document.getElementById('paste-input').value = 'i=to-nie-jest-zaproszeniem';
      document.getElementById('paste-go').click();
      return {
        stillOpen: document.getElementById('paste-modal').classList.contains('open'),
        importOpen: document.getElementById('import-modal').classList.contains('open'),
        msg: document.getElementById('paste-msg').textContent,
        kept: document.getElementById('paste-input').value,
      };
    `)
    if (junk.importOpen) throw new Error('rubbish reached the import window')
    if (!junk.stillOpen) throw new Error('the paste window closed on rubbish, taking the text with it')
    if (!junk.msg) throw new Error('rubbish was refused silently')
    if (!junk.kept) throw new Error('a refusal cleared the field, so a truncated paste has to be retyped')
    await B.eval(`
      document.getElementById('paste-cancel').click();
      document.getElementById('tab-contacts').click();
      return 1;
    `)
    step('an invite is redeemed where invites live -- whole link or bare code, same fingerprint check')

    // Now the cold case: a genuinely fresh document, which is what happens when
    // the link is opened from mail. about:blank first — navigating straight to a
    // URL differing only by fragment would not reload at all.
    // The FRAGMENT is what the link contributes; the harness keeps its own query
    // flags, which a real invite has no business carrying and does not.
    await B.reload('about:blank')
    await B.reload(APP_URL + share.link.slice(share.link.indexOf('#')))
    await B.waitFor('B back at the login form', `return !!document.getElementById('go-soft')`, 20_000)
    await softProfile(B, 'sim-b')
    await B.waitFor('the invite survived the login screen', `
      return document.getElementById('import-modal').classList.contains('open');
    `, 30_000)
    const imp = await B.eval<any>(`return {
      fp: document.getElementById('import-fp').textContent,
      name: document.getElementById('import-name').value,
      url: location.href,
    }`)
    if (imp.fp !== share.fp) throw new Error(`fingerprint changed in transit: ${share.fp} -> ${imp.fp}`)
    // Read once, then dropped: a public key left in the address bar outlives the
    // dialog, survives into history, and re-asks on every reload.
    if (imp.url.includes('#i=')) throw new Error('the invite stayed in the address bar')
    step(`B was shown the invite after logging in — same fingerprint, URL cleaned`)

    await B.eval(`document.getElementById('import-add').click(); return 1`)
    await B.waitFor('the contact appeared', `
      return [...document.querySelectorAll('#pane-contacts .contact')]
        .some((c) => c.textContent.includes(${JSON.stringify(imp.name)}));
    `, 20_000)
    // The return dialog is not a courtesy: the pair topic is ECDH(IK_a, IK_b),
    // so until A holds B's key too there is no topic either of them can reach.
    // Since 0.5.63 it is OFFERED rather than sprung — the code appearing
    // unbidden read as a non-sequitur (reported 2026-09-10) — so the sentence
    // comes first and the modal follows a yes.
    await B.waitFor('B is asked whether to send its key back', `
      const m = document.getElementById('ask-modal');
      return m.classList.contains('open') && /klucz|key/i.test(document.getElementById('ask-body').textContent || '');
    `, 15_000)
    const offered = await B.eval<boolean>(`return document.getElementById('share-modal').classList.contains('open')`)
    if (offered) throw new Error('the share modal opened before the question was answered')
    await B.eval(`document.getElementById('ask-yes').click(); return 1`)
    const back = await B.eval<any>(`
      const open = document.getElementById('share-modal').classList.contains('open');
      return { open, link: document.getElementById('share-link').value };
    `)
    if (!back.open) throw new Error('after saying yes, B was not offered its own link back')
    step('the contact was added, B was asked, and saying yes offers its key in return')

    // The return leg has to TERMINATE. Importing a reply used to offer another
    // reply, so the two sides bounced dialogs at each other for ever.
    await A.eval(`location.hash = ${JSON.stringify(back.link.slice(back.link.indexOf('#') + 1))}; return 1`)
    await A.waitFor('A is shown the reply', `
      return document.getElementById('import-modal').classList.contains('open');
    `, 15_000)
    await A.eval(`document.getElementById('import-add').click(); return 1`)
    await A.waitFor('A finished importing the reply', `
      return !document.getElementById('import-modal').classList.contains('open');
    `, 20_000)
    const looped = await A.eval<boolean>(`return document.getElementById('share-modal').classList.contains('open')`)
    if (looped) throw new Error('importing a reply offered another reply — the exchange loops')
    step('A imported the reply and was NOT asked to send its key again')

    // ---- a published invite, and the knock that answers it --------------------
    // The one path no screenshot can reach: it takes a second machine to knock
    // from. What it proves is the whole loop - A publishes, B knocks, A sees a
    // REQUEST rather than a contact, and only accepting makes one (§4.4).
    //
    // B gets a THIRD identity for it. A already holds `sim-b` from the seeding
    // and from the reply above, so on that key "accepting is what creates the
    // contact" cannot be told apart from "it was there all along" - the
    // assertion would pass against an app that added the contact on the knock.
    scenario('a published invite is answered by a knock, and a knock is a request')
    await B.reload('about:blank')
    await B.reload(B_URL)
    await B.waitFor('B back at the login form', `return !!document.getElementById('go-soft')`, 20_000)
    await softProfile(B, 'sim-c')
    await B.waitFor('B signed in as a stranger to A', `
      return !document.getElementById('app').hidden;
    `, 30_000)

    // Minting goes through a window now: the name and the lifetime are decided
    // BEFORE anything exists. That nothing is written until Save is the point of
    // the change, so it is asserted rather than stepped over.
    await A.eval(`
      document.getElementById('tab-invites').click();
      document.getElementById('btn-new-invite').click();
      return 1;
    `)
    await A.waitFor('the invite window opens instead of minting on the press', `
      return document.getElementById('invite-modal').classList.contains('open');
    `, 10_000)
    // The store is sealed, so nothing here reads localStorage: the pane IS the
    // evidence of what exists.
    const early = await A.eval<number>(`return document.querySelectorAll('#pane-invites .inv-row').length`)
    if (early !== 0) throw new Error(`an invite was written before Save: ${early}`)

    // "Kopiuj link" is how a person gets the link out, and the clipboard is
    // caught the way the export scenario catches a download. Reading the secret
    // off localStorage is no longer possible — §10 reached that key, and this
    // scenario broke on it, which is the storage-format lesson arriving again.
    // The proposed title names the profile, in the app's language (2026-09-29).
    const proposed = await A.eval<string>(`return document.getElementById('invite-label').value`)
    if (proposed !== 'Zaproszenie – sim-a') throw new Error(`a new invite is proposed as "${proposed}", not after the profile`)
    const inv = await A.eval<any>(`
      document.getElementById('invite-label').value = 'dla informatorów';
      document.getElementById('invite-save').click();
      return new Promise((res) => setTimeout(() => {
        // Creating an invite FINISHES the errand, so no window may survive it.
        // It did: the window that offered the invite came back, because the
        // save and the cancel shared one exit and both stepped back (reported
        // from onboarding, 2026-09-23 -- "dałem utwórz i wróciło na modal
        // onboardingu"). Read first, before the clipboard work below can open
        // anything of its own.
        window.__stillOpen = [...document.querySelectorAll('.modal.open')].map((m) => m.id);
        window.__copied = null;
        // Headless does not always expose a clipboard, and the app's own copy
        // path swallows that — so the stand-in is installed rather than assumed.
        if (!navigator.clipboard) Object.defineProperty(navigator, 'clipboard', { value: {}, configurable: true });
        try { navigator.clipboard.writeText = (t) => { window.__copied = t; return Promise.resolve(); }; }
        catch (e) { Object.defineProperty(navigator, 'clipboard', { value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } }, configurable: true }); }
        const row = document.querySelector('#pane-invites .inv-row');
        if (row) row.querySelector('.inv-acts button').click();
        setTimeout(() => res({
          stillOpen: window.__stillOpen,
          link: window.__copied,
          shown: document.querySelectorAll('#pane-invites .inv-row').length,
          label: (document.querySelector('#pane-invites .inv-label') || {}).textContent,
          // No end was the default, so the row shows the creation date rather
          // than a deadline. The DOM is where that fact is readable now.
          when: (document.querySelector('#pane-invites .inv-when') || {}).textContent || '',
        }), 300);
      }, 700));
    `)
    if (inv.stillOpen?.length)
      throw new Error(`creating an invite left ${JSON.stringify(inv.stillOpen)} on screen`
        + ' — a finished errand closes the windows it came through, it does not step back into them')
    if (inv.shown !== 1) throw new Error(`the invite was not created: ${JSON.stringify(inv)}`)
    if (inv.label !== 'dla informatorów') throw new Error(`the typed name did not survive: ${inv.label}`)
    if (/^do /.test(inv.when)) throw new Error(`an invite expired without anybody asking for it: ${inv.when}`)
    if (!inv.link || !inv.link.includes('#i=')) throw new Error(`no invite link was copied: ${inv.link}`)
    if (inv.link.split('#')[0].includes('i=')) throw new Error('the invite escaped the fragment')

    // Decoded rather than trusted: the fragment must carry the key, a name and
    // 32 bytes of inbox secret, or the other side has nothing to knock on.
    const frag = inv.link.slice(inv.link.indexOf('#') + 1)
    const payload = JSON.parse(Buffer.from(frag.slice(2), 'base64url').toString('utf8'))
    if (!payload.p || !payload.n) throw new Error(`the invite fragment is missing a field: ${JSON.stringify(payload)}`)
    if (!payload.s || Buffer.from(payload.s, 'base64').length !== 32)
      throw new Error(`the invite carries no usable inbox secret: ${JSON.stringify(payload.s)}`)
    step('A published an invite, and its link carries 32 bytes of inbox secret')

    // The QR of that invite, opened BEFORE the knock: across a table this window
    // is what is on screen when the other phone scans, so the knock must land
    // in it -- and be accepted from it, with one tap next to the fingerprint.
    const qrOpen = await A.eval<any>(`
      const btn = document.querySelector('#pane-invites .inv-row .inv-qr');
      if (!btn) return { btn: false };
      btn.click();
      const m = document.getElementById('invqr-modal');
      return { btn: true, open: m.classList.contains('open'),
               rects: document.querySelectorAll('#invqr-qr svg rect, #invqr-qr svg path').length,
               title: document.getElementById('invqr-title').textContent,
               waiting: (document.getElementById('invqr-knocks').textContent || '') };
    `)
    if (!qrOpen.btn) throw new Error('the invite row offers no "Pokaż QR"')
    if (!qrOpen.open || !qrOpen.rects) throw new Error(`the invite QR did not open with a code in it: ${JSON.stringify(qrOpen)}`)
    if (qrOpen.title !== 'dla informatorów') throw new Error(`the QR window names another invite: ${qrOpen.title}`)
    step('A shows the invite as a QR, waiting for a scan')

    await B.eval(`location.hash = ${JSON.stringify(frag)}; return 1`)
    await B.waitFor('B is shown the published invite', `
      return document.getElementById('import-modal').classList.contains('open');
    `, 15_000)
    await B.eval(`document.getElementById('import-add').click(); return 1`)

    await B.waitFor('B shows the contact as waiting, not as merely new', `
      const row = [...document.querySelectorAll('#pane-contacts .contact')]
        .find((c) => (c.textContent || '').includes('sim-a'));
      return !!row && !!row.querySelector('.c-new.waiting');
    `, 30_000)
    // B is NOT asked to send its key back: the knock already did that, and the
    // question would read as the app not knowing what it had just done.
    await sleep(1_500)
    const asked = await B.eval<boolean>(`
      const m = document.getElementById('ask-modal');
      return m.classList.contains('open') && /kod|code/i.test(document.getElementById('ask-body').textContent || '');
    `)
    if (asked) throw new Error('B was asked to send a key the knock had already sent')
    step('B knocked, and its contact says so instead of claiming nothing happened')

    // A is listening on that invite's topic, so the knock arrives as a request.
    // The window is wide because a knock is sent once and then retried on the
    // 90 s timer - a first frame lost to a cold mesh must not fail the run.
    const knockDiag = async () => A.eval<any>(`
      document.getElementById('tab-invites').click();
      return { paneHtml: document.getElementById('pane-invites').innerHTML.slice(0, 400),
               paneHidden: document.getElementById('pane-invites').hidden,
               badge: document.getElementById('inv-badge').textContent,
               badgeHidden: document.getElementById('inv-badge').hidden };
    `)
    // The gate is the load-bearing half of §4.4: a knock became a REQUEST, not a
    // contact. Those facts are synchronous - the row, the name, the badge - so
    // this does NOT touch the tab (a click re-renders the pane, which restarts
    // the async fingerprint and would make any read in the same tick see the
    // placeholder). The invites tab is already open from minting.
    await A.waitFor('the knock reached A as a pending request', `
      const row = document.querySelector('#pane-invites .knock-row');
      return !!row && (row.textContent || '').includes('sim-c')
        && document.getElementById('inv-badge').textContent === '1';
    `, 100_000).catch(async (e) => { throw new Error(`${e.message} :: ${JSON.stringify(await knockDiag())}`) })
    // The fingerprint is computed off-thread (SHA-256) and fills the row a beat
    // later. It is asserted on its own so the gate above does not race it - the
    // point of showing it is that a person decides on the KEY, not the name.
    await A.waitFor('the request shows a fingerprint to check', `
      const fp = document.querySelector('#pane-invites .knock-row .k-fp');
      return !!fp && /[0-9A-F]{2}:[0-9A-F]{2}/.test(fp.textContent || '');
    `, 15_000)
    const req = await A.eval<any>(`
      const row = document.querySelector('#pane-invites .knock-row');
      return { fp: (row.querySelector('.k-fp') || {}).textContent || '',
               contacts: [...document.querySelectorAll('#pane-contacts .contact')]
                 .filter((c) => (c.textContent || '').includes('sim-c')).length };
    `)
    if (req.contacts !== 0) throw new Error('a knock added a contact by itself')
    step(`A sees a request with a fingerprint, and no contact was created: ${req.fp}`)

    // Accepted from the QR window, which is still on screen: the knock landed
    // under the code, with its fingerprint, and one tap there is the whole thing.
    await A.waitFor('the knock also landed under the QR, with its fingerprint', `
      const row = document.querySelector('#invqr-knocks .knock-row');
      return document.getElementById('invqr-modal').classList.contains('open') && !!row
        && (row.textContent || '').includes('sim-c')
        && /[0-9A-F]{2}:[0-9A-F]{2}/.test((row.querySelector('.k-fp') || {}).textContent || '');
    `, 15_000)
    if (process.env.SHOT) { // the invite QR with a knock under it, desktop and phone
      const dir = process.env.SHOT_DIR ?? '/tmp'
      await A.screenshot(`${dir}/invite-qr-desktop.png`)
      await A.resize(390, 780, true)
      await sleep(400)
      await A.screenshot(`${dir}/invite-qr-phone.png`)
      await A.resize(1280, 800, false)
      await sleep(400)
      step(`screenshots -> ${dir}/invite-qr-{desktop,phone}.png`)
    }
    await A.eval(`
      document.querySelector('#invqr-knocks .knock-row .inv-acts button').click(); return 1;
    `)
    await A.waitFor('accepting makes the contact', `
      return [...document.querySelectorAll('#pane-contacts .contact')]
        .some((c) => (c.textContent || '').includes('sim-c'));
    `, 20_000)
    // After the accept, with nobody else waiting, the code gives way to "connected
    // with X" -- a code left on screen after a pairing read as "not done yet"
    // (the user's first live test). Then "Otwórz rozmowę" goes straight there.
    await A.waitFor('the code gives way to "connected with sim-c"', `
      return document.getElementById('invqr-qr').hidden
        && !document.getElementById('invqr-done').hidden
        && (document.getElementById('invqr-who').textContent || '').includes('sim-c')
        && /[0-9A-F]{2}:[0-9A-F]{2}/.test(document.getElementById('invqr-fp').textContent || '');
    `, 10_000)
    if (process.env.SHOT) {
      const dir = process.env.SHOT_DIR ?? '/tmp'
      await A.resize(390, 780, true); await sleep(400)
      await A.screenshot(`${dir}/invite-qr-success-phone.png`)
      await A.resize(1280, 800, false); await sleep(400)
    }
    await A.eval(`document.getElementById('invqr-open').click(); return 1`)
    await A.waitFor('"Otwórz rozmowę" closes the window and opens the conversation with sim-c', `
      return !document.querySelector('.modal.open')
        && (document.getElementById('peer-name').textContent || '') === 'sim-c';
    `, 15_000)
    step('accepting under the QR creates the contact; the code gives way to "connected", and one tap opens the conversation')

    // And the wait ends by itself, with no reply channel: A now holds B's key,
    // so A can reach the pair topic, and an Announce there is the whole answer.
    await B.waitFor('B stops waiting once A can reach the pair topic', `
      const row = [...document.querySelectorAll('#pane-contacts .contact')]
        .find((c) => (c.textContent || '').includes('sim-a'));
      return !!row && !row.querySelector('.c-new.waiting');
    `, 60_000)
    await A.eval(`document.getElementById('tab-contacts').click(); return 1`)
    step('B stopped waiting when A appeared - no reply channel was needed')

    // ---- moving a profile out, and refusing to move it back on top of itself ---
    // A software identity is a RANDOM key sealed with a password, so losing a
    // browser's storage loses the identity itself — the same name and password
    // afterwards mint a different key while every contact still holds the old
    // one. The file is the only way out of that, which makes two things worth
    // proving on a real page rather than only in unit tests: that the file the
    // browser actually writes can be opened again, and that a name already in
    // use is REFUSED rather than overwritten.
    scenario('a profile can be carried out to a file, and will not overwrite one that is here')
    const exported = await A.eval<any>(`
      // Catch the blob instead of letting the browser save it: what is under
      // test is the bytes, not the download.
      const real = URL.createObjectURL;
      let caught = null;
      URL.createObjectURL = (b) => { caught = b; return real(b); };
      document.getElementById('btn-export').click();
      document.getElementById('mig-pass').value = ${JSON.stringify(SOFT_PASS)};
      document.getElementById('mig-go').click();
      return new Promise((done) => {
        const t0 = Date.now();
        const tick = () => {
          if (caught) {
            caught.text().then((txt) => {
              URL.createObjectURL = real;
              window.__migFile = txt;
              done({ ok: true, size: txt.length, namesOwner: txt.includes('sim-a'),
                     msg: document.getElementById('mig-msg').textContent });
            });
            return;
          }
          if (Date.now() - t0 > 15000) {
            URL.createObjectURL = real;
            done({ ok: false, msg: document.getElementById('mig-msg').textContent });
            return;
          }
          setTimeout(tick, 100);
        };
        tick();
      });
    `)
    if (!exported.ok) throw new Error(`the export produced no file — ${exported.msg || 'no message'}`)
    if (exported.size < 200) throw new Error(`the exported file is suspiciously small: ${exported.size} B`)
    // The name is inside the seal, not beside it: a file that names its owner
    // says who it belongs to while it travels.
    if (exported.namesOwner) throw new Error('the exported file names its profile in the clear')
    step('the profile came out as one sealed file that does not name its owner')

    // Import lives on the login card, which a signed-in page has left behind —
    // so the window is driven directly here. What is under test is the RULE,
    // and a second browser would meet exactly the same one.
    const conflict = await A.eval<any>(`
      // The login card is hidden after signing in but still in the document, so
      // its entry point is the honest way in — the alternative was flipping the
      // window's fields by hand, which tested the fields and not the flow.
      document.getElementById('go-migrate').click();
      const dt = new DataTransfer();
      dt.items.add(new File([window.__migFile], 'p.ocmig', { type: 'application/json' }));
      const input = document.getElementById('mig-file');
      input.files = dt.files;
      document.getElementById('mig-pass').value = ${JSON.stringify(SOFT_PASS)};
      document.getElementById('mig-go').click();
      return new Promise((done) => setTimeout(() => done({
        msg: document.getElementById('mig-msg').textContent,
        identity: localStorage.getItem('ec-soft-id-sim-a') ? 'intact' : 'GONE',
      }), 2500));
    `)
    if (conflict.identity !== 'intact') throw new Error('importing over an existing profile destroyed it')
    if (!/już tu jest|already here/.test(conflict.msg)) {
      throw new Error(`a name already in use was not refused — the window said: ${JSON.stringify(conflict.msg)}`)
    }
    step('and importing it over the profile it came from is refused, with the identity untouched')

    await A.eval(`document.getElementById('mig-cancel').click(); return 1`)

    // ---- the connection diary ------------------------------------------------
    // A packaged app has no console anybody can open, so what happened to the
    // link overnight is written down (lib/diag.ts). The property worth testing
    // is NEGATIVE and cannot be seen in the module alone: after a whole session
    // of real messages, files, corrections and voice notes, not one word
    // anybody said is in it. This runs late on purpose - by now the diary has
    // the entire conversation behind it.
    scenario('the connection diary records the link, and nothing that was said')
    const diaryTok = `sekret-${Date.now().toString(36)}`
    await send(A, diaryTok)
    await A.waitFor('the secret is on screen', seen(diaryTok), 20_000)
    const diary = await A.eval<any>(`
      if (!window.__diag) return { missing: true };
      const lines = window.__diag.all();
      return { lines, text: lines.join(String.fromCharCode(10)) };
    `)
    if (diary.missing) throw new Error('the diary is not exposed — ?debug=1 should reach it')
    if (!diary.lines.length) throw new Error('the diary recorded nothing at all')
    // A wall clock on every line: an uptime is useless the morning after.
    for (const l of diary.lines) {
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /.test(l)) throw new Error(`a line with no clock: ${l}`)
    }
    if (!/ (vis|radio|link|log) /.test(diary.text)) throw new Error('the diary holds no connection events')
    if (diary.text.includes(diaryTok)) throw new Error('the diary leaked the text of a message')
    if (diary.text.includes('"')) throw new Error('a quoted string reached the diary — that is how content travels here')
    step(`${diary.lines.length} lines, all clocked, none of them anybody's words`)

    scenario('wipeout clears local state and returns to login')
    // The §10 WIPE: a device reset. It must delete every ec-* key (identity +
    // contacts) and drop back to the login form — nothing local survives.
    const beforeKeys = await B.eval<number>(`return Object.keys(localStorage).filter((k) => k.startsWith('ec-')).length`)
    if (beforeKeys === 0) throw new Error('precondition: B has no ec-* state to wipe')
    await B.eval(`document.getElementById('btn-settings').click(); return 1`)
    await B.waitFor('the settings drawer', `return document.getElementById('drawer').classList.contains('open')`, 5_000)
    // confirm() is auto-accepted; the handler then wipes and reloads, so this eval
    // may lose its context to the navigation — tolerate that, the waitFor confirms it.
    await B.eval(`window.confirm = () => true; document.getElementById('btn-wipeout').click(); return 1`).catch(() => {})
    await B.waitFor('B back at the login form', `return !!document.getElementById('go-soft') && document.getElementById('app').hidden`, 15_000)
    // `ec-idkey-swept` is not state, it is a boot marker: the reload that follows
    // the wipe runs the legacy sweep, finds the flag gone and writes it again. So
    // whether it is here depends on how fast the check lands after the reload —
    // which is why this used to fail as "1 key left behind" once every so often,
    // naming nothing. Everything ELSE surviving is a real leak, and the message
    // now says what it was.
    const afterKeys = await B.eval<string[]>(`
      return Object.keys(localStorage).filter((k) => k.startsWith('ec-') && k !== 'ec-idkey-swept')`)
    if (afterKeys.length) throw new Error(`wipeout left ${afterKeys.length} ec-* key(s) behind: ${afterKeys.join(', ')}`)
    step(`wipeout cleared ${beforeKeys} ec-* key(s) and returned to login`)

    // ---- creating a profile from the login card ------------------------------
    // B is at the login card over a wiped store — the clean stage this needs.
    const createProfile = async (profName: string, pass = SOFT_PASS) => {
      // WARNING: The post-wipeout reload parses the DOM long before the 1.3 MB bundle
      // finishes executing — `go-soft` exists while its listener does not yet,
      // and a click in that window lands on a deaf button (found the hard way:
      // readyState was "interactive" at the timeout). 'complete' guarantees the
      // synchronous bundle has run and every module-level handler is attached.
      await B.waitFor('B finished booting', `return document.readyState === 'complete'`, 15_000)
      const opened = await B.eval<any>(`
        document.getElementById('go-soft').click();
        return { modal: document.getElementById('soft-modal').classList.contains('open'),
                 pass2: !document.getElementById('soft-pass2-wrap').hidden }`)
      if (!opened.pass2) throw new Error(`creation mode did not open for ${profName}: ${JSON.stringify(opened)}`)
      return B.eval<any>(`
        document.getElementById('soft-name').value = ${JSON.stringify(profName)};
        document.getElementById('soft-pass').value = ${JSON.stringify(pass)};
        document.getElementById('soft-pass2').value = ${JSON.stringify(pass)};
        document.getElementById('soft-go').click();
        return new Promise((done) => setTimeout(() => done({
          msg: document.getElementById('soft-msg').textContent,
          entered: !document.getElementById('app').hidden,
        }), 2500));
      `)
    }

    // The password floor (lib/passmeter.ts ENFORCE_MIN), where it is actually
    // enforced: the creation form. A unit test can say what the estimator
    // thinks of `haslo123`; only this can say that the form refuses it, keeps
    // the window open and writes nothing.
    scenario('a weak password does not become a profile')
    const weak = await createProfile('za-slabe', 'haslo123')
    if (weak.entered) throw new Error('a weak password created a profile and signed straight in')
    if (!/miernik|meter/i.test(weak.msg ?? '')) {
      throw new Error(`the refusal did not name the rule — the window said: ${JSON.stringify(weak.msg)}`)
    }
    const leftover = await B.eval<number>(`return Object.keys(localStorage).filter((k) => k.includes('za-slabe')).length`)
    if (leftover) throw new Error(`a refused profile still left ${leftover} keys behind`)
    step('refused inline, nothing written, the form still open')

    // ---- renaming the identity you are signed in as --------------------------
    // The claim being tested is not "the label changed" -- it is that NOTHING
    // ELSE did. Per-identity state is keyed by the KID, and the KID is
    // SHA-1(pub), so a rename must leave every one of those keys where it was.
    // If that ever stops holding, a rename silently orphans someone's contacts.
    // ---- the first screen -----------------------------------------------
    // The moment the product is most often lost: an identity exists, and the
    // person is looking for a "find a user" box that does not exist because
    // there is no directory. Every door the card names has to actually open.
    scenario('the first screen names the three ways in, and each one opens')
    const made = await createProfile('stara-nazwa')
    if (!made.entered) throw new Error(`the profile to rename was not created: ${JSON.stringify(made)}`)
    await B.waitFor('the first-run card', `
      return document.getElementById('welcome-modal').classList.contains('open')`, 15_000)
    const card = await B.eval<any>(`
      const ways = [...document.querySelectorAll('#welcome-modal .ways .way')];
      return {
        n: ways.length,
        ids: ways.map((w) => w.id),
        // Every row has to SAY something. A title-only row is a mechanism name,
        // which is exactly what a first run cannot use.
        described: ways.every((w) => (w.querySelector('small')?.textContent ?? '').length > 30),
      };
    `)
    if (card.n !== 3) throw new Error(`the card offers ${card.n} ways in, not 3: ${JSON.stringify(card.ids)}`)
    if (!card.described) throw new Error('a way in is offered with no description of when to use it')
    // Each door, one at a time, back to the card in between. What is asserted is
    // the DESTINATION: onboarding points at the surface that owns the job, and a
    // button that quietly stopped pointing anywhere would still look fine.
    //
    // Each door is opened AND backed out of through the app's own controls. It
    // used to put the card back by setting classes by hand, which tested the
    // button and nothing else — and stepping back is now half the promise: this
    // card is the only orientation a new profile has, so withdrawing from what
    // it opened has to return here rather than empty the screen.
    const door = async (id: string, opens: string, cancel: string) => {
      await B.eval(`document.getElementById(${JSON.stringify(id)}).click(); return 1`)
      await B.waitFor(`${id} opens ${opens}`, `
        return document.getElementById(${JSON.stringify(opens)}).classList.contains('open')`, 10_000)
      await B.eval(`document.getElementById(${JSON.stringify(cancel)}).click(); return 1`)
      await B.waitFor(`backing out of ${opens} returns to the card`, `
        return document.getElementById('welcome-modal').classList.contains('open')
          && !document.getElementById(${JSON.stringify(opens)}).classList.contains('open')`, 10_000)
    }
    await door('welcome-share', 'share-modal', 'share-close')
    await door('welcome-invite', 'invite-modal', 'invite-cancel')
    await door('welcome-have', 'paste-modal', 'paste-cancel')
    step('each way in comes back to the card when you withdraw from it')

    // And FINISHING one closes everything, including the card that offered it.
    // Reported from onboarding: creating an invite came back to the card,
    // because save and cancel shared one exit. Only reproducible from HERE —
    // started from the invites tab the window is alone in the stack, and
    // stepping back and finishing look identical.
    await B.eval(`document.getElementById('welcome-invite').click(); return 1`)
    await B.waitFor('the card opens the invite window again',
      `return document.getElementById('invite-modal').classList.contains('open')`, 10_000)
    await B.eval(`
      document.getElementById('invite-label').value = 'z onboardingu';
      document.getElementById('invite-save').click(); return 1`)
    await sleep(700)
    const afterCreate = await B.eval<string[]>(`
      return [...document.querySelectorAll('.modal.open')].map((m) => m.id)`)
    if (afterCreate.length)
      throw new Error(`creating an invite from the first-run card left ${JSON.stringify(afterCreate)} on screen`
        + ' — finishing an errand closes the windows it came through, it does not step back into them')
    step('finishing one closes the card too, instead of stepping back into it')

    await B.eval(`document.getElementById('welcome-modal').classList.add('open'); return 1`) // the dismissal check below needs it
    await B.eval(`document.getElementById('welcome-close').click(); return 1`)
    const gone = await B.eval<boolean>(`
      return !document.getElementById('welcome-modal').classList.contains('open')`)
    if (!gone) throw new Error('the first-run card cannot be dismissed')

    // ---- "open" is a class; VISIBLE is a box -------------------------------
    // 0.6.18 shipped with an unclosed <div> on this very card, which nested the
    // Settings drawer and every modal after it INSIDE a display:none element.
    // Everything still reported `classList.contains('open')`, so every
    // assertion in this file passed while the drawer rendered at 0x0 and
    // Settings was unusable. A class says what we intended; only a rectangle
    // says what the user got.
    const box = async (id: string, what: string) => {
      const r = await B.eval<any>(`
        const el = document.getElementById(${JSON.stringify(id)});
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { w: Math.round(b.width), h: Math.round(b.height) };
      `)
      if (!r) throw new Error(`${what}: #${id} is not in the document`)
      if (r.w < 80 || r.h < 60) {
        throw new Error(`${what}: #${id} reports open but renders ${r.w}x${r.h}`
          + ' — something above it in the DOM is hidden (an unclosed tag will do it)')
      }
    }
    await B.eval(`document.getElementById('btn-settings').click(); return 1`)
    await B.waitFor('the settings drawer', `
      return document.getElementById('drawer').classList.contains('open')`, 10_000)
    await box('drawer', 'settings')
    await B.eval(`document.getElementById('btn-close-drawer').click(); return 1`)
    step('settings opens as a panel with a real size, not just a class')

    // EVERY sign-in with an empty book, not just the first. The name "first-run
    // card" is what invites somebody to add a seen-once flag, and that flag is
    // exactly wrong: a person returning to a profile they have not used still
    // has nobody to write to. Re-entered here rather than argued about.
    await B.reload(B_URL)
    await B.waitFor('B back at the login form', `return !!document.getElementById('go-soft')`, 20_000)
    await softProfile(B, 'stara-nazwa')
    await B.waitFor('the card on a REPEAT sign-in', `
      return document.getElementById('welcome-modal').classList.contains('open')`, 20_000)
    await B.eval(`document.getElementById('welcome-close').click(); return 1`)

    // ...and an empty book on its own never opens it. The card lives in the
    // sign-in path only, so re-rendering the contact list — which is what a
    // delete does — must leave it shut. A window that reappears on an ordinary
    // delete is a window that punishes tidying up; it returns at the next
    // sign-in instead (the user's call, 2026-09-22).
    const afterRender = await B.eval<any>(`
      document.getElementById('tab-contacts').click();
      return new Promise((done) => setTimeout(() => done({
        card: document.getElementById('welcome-modal').classList.contains('open'),
        pane: (document.getElementById('pane-contacts').textContent || '').trim(),
      }), 500));
    `)
    if (afterRender.card) throw new Error('an empty contact list opened the card without a sign-in')
    if (!afterRender.pane) throw new Error('an empty contact list says nothing at all')
    step('shown on every sign-in with an empty book, and never on a delete')

    scenario('an identity can be renamed, and takes nothing with it')
    await B.waitFor('the header', `return !!document.getElementById('me-handle').textContent`, 10_000)
    const before = await B.eval<any>(`return {
      handle: document.getElementById('me-handle').textContent,
      fp: document.getElementById('me-fp').textContent,
      pencil: !!document.getElementById('btn-rename-me'),
      keys: Object.keys(localStorage).filter((k) => k.startsWith('ec-')).sort(),
    }`)
    if (!before.pencil) throw new Error('there is no way to rename an identity in the header')

    // Two windows, one after the other: the new name, then the password that
    // the sealed profile costs.
    const renameTo = async (name: string, pass: string) => {
      await B.eval(`document.getElementById('btn-rename-me').click(); return 1`)
      await B.waitFor('the rename window', `
        return document.getElementById('rename-modal').classList.contains('open')
          && document.getElementById('rename-input').type === 'text';
      `, 10_000)
      await B.eval(`
        document.getElementById('rename-input').value = ${'PLACEHOLDER_NAME'};
        document.getElementById('rename-save').click();
        return 1;
      `.replace('PLACEHOLDER_NAME', JSON.stringify(name)))
      // The SAME window comes back asking for the password, with what is typed
      // hidden -- that type flip is the assertion, or a password could be shown
      // in clear on screen.
      await B.waitFor('the password window', `
        return document.getElementById('rename-modal').classList.contains('open')
          && document.getElementById('rename-input').type === 'password';
      `, 10_000)
      await B.eval(`
        document.getElementById('rename-input').value = ${'PLACEHOLDER_PASS'};
        document.getElementById('rename-save').click();
        return 1;
      `.replace('PLACEHOLDER_PASS', JSON.stringify(pass)))
      await sleep(1500)
    }

    // A wrong password must change NOTHING -- not the header, not the store.
    await renameTo('po-zlym-hasle', 'to-nie-jest-haslo')
    const afterBad = await B.eval<any>(`return {
      handle: document.getElementById('me-handle').textContent,
      keys: Object.keys(localStorage).filter((k) => k.startsWith('ec-')).sort(),
    }`)
    if (afterBad.handle !== before.handle) throw new Error(`a wrong password renamed the identity anyway: ${afterBad.handle}`)
    if (afterBad.keys.join('|') !== before.keys.join('|')) {
      throw new Error(`a refused rename still touched the store: ${JSON.stringify(afterBad.keys)}`)
    }
    step('a wrong password leaves the identity and the store exactly as they were')

    await renameTo('nowa-nazwa', SOFT_PASS)
    const after = await B.eval<any>(`return {
      handle: document.getElementById('me-handle').textContent,
      fp: document.getElementById('me-fp').textContent,
      last: localStorage.getItem('ec-last-profile'),
      hasNew: !!localStorage.getItem('ec-soft-id-nowa-nazwa'),
      hasOld: !!localStorage.getItem('ec-soft-id-stara-nazwa'),
      keys: Object.keys(localStorage).filter((k) => k.startsWith('ec-')).sort(),
    }`)
    if (after.handle !== 'nowa-nazwa') throw new Error(`the header still says ${after.handle}`)
    if (!after.hasNew || after.hasOld) throw new Error('the sealed profile did not move to the new name')
    if (after.last !== 'nowa-nazwa') throw new Error(`the last-profile marker still points at ${after.last}`)
    // The identity is the KEY, and the key did not change -- so neither did the
    // fingerprint anybody compares against.
    if (after.fp !== before.fp) throw new Error(`the fingerprint moved: ${before.fp} -> ${after.fp}`)
    // ...and every OTHER ec-* key is the same one it was. Only the profile blob
    // is named after the handle; if a second key ever is, this catches it before
    // somebody's contacts go missing.
    const moved = (ks: string[]) => ks.filter((k) => !k.startsWith('ec-soft-id-') && k !== 'ec-last-profile')
    if (moved(after.keys).join('|') !== moved(before.keys).join('|')) {
      throw new Error(`a rename moved per-identity state: ${JSON.stringify(before.keys)} -> ${JSON.stringify(after.keys)}`)
    }
    step('renamed, same key, same fingerprint, and no per-identity record moved with it')

    // ---- deleting a profile takes its state with it --------------------------
    // Everything an identity owns hangs off its KID, and "Usun profil" used to
    // remove `prefix + NAME` - which matched nothing but the sealed blob, so the
    // contact book, groups, invites and pins stayed behind for good. The profile
    // deleted here is NOT the open one, the case that needs its password.
    scenario('deleting a profile takes everything under its key, and only that')
    const victim = await B.eval<{ kid: string; prefix: string }>(`return { kid: window.__storeNames.kid, prefix: window.__storeNames.prefix }`)
    const victimKid = victim.kid
    if (!victimKid || Object.keys(await B.eval<Record<string, 1>>(`return Object.fromEntries(Object.keys(localStorage).filter((k) => k.startsWith(${JSON.stringify(victim.prefix)})).map((k) => [k, 1]))`)).length < 2) {
      throw new Error('precondition: the renamed profile has no state under its storage names')
    }
    // Stand-ins for what a lived-in profile holds: two more records under its
    // names. (A KID-named record of a build before 0.7.34 is nobody's since
    // 0.8.2 - not read, not exported, not deleted with a profile.)
    await B.eval(`
      localStorage.setItem(${JSON.stringify(victim.prefix + 'a'.repeat(32))}, 'x');
      localStorage.setItem(${JSON.stringify(victim.prefix + 'b'.repeat(32))}, 'x');
      return 1;`)
    await B.eval(`location.reload(); return 1`).catch(() => {})
    await B.waitFor('B back at the login form', `return !!document.getElementById('go-soft') && document.getElementById('app').hidden`, 15_000)
    const second = await createProfile('drugi-profil')
    if (!second.entered) throw new Error(`the second profile was not created: ${JSON.stringify(second)}`)
    const keptKeys = await B.eval<string[]>(`
      return Object.keys(localStorage).filter((k) => k.startsWith('ec-') && !k.includes('${victimKid}') && !k.startsWith(${JSON.stringify(victim.prefix)}) && k !== 'ec-soft-id-nowa-nazwa').sort()`)
    const deleteVictim = async (pass: string) => {
      await B.eval(`if (!document.getElementById('drawer').classList.contains('open')) document.getElementById('btn-settings').click(); return 1`)
      await B.waitFor('the profile list', `
        return [...document.querySelectorAll('#profiles-list .prof-row')].some((r) => r.querySelector('.p-name').textContent === 'nowa-nazwa')`, 10_000)
      await B.eval(`
        const row = [...document.querySelectorAll('#profiles-list .prof-row')].find((r) => r.querySelector('.p-name').textContent === 'nowa-nazwa');
        row.querySelector('.p-del').click(); return 1;`)
      await B.waitFor('the confirmation', `return document.getElementById('ask-modal')?.classList.contains('open')`, 5_000)
      await B.eval(`document.getElementById('ask-yes').click(); return 1`)
      await B.waitFor('the password window', `
        return document.getElementById('rename-modal').classList.contains('open')
          && document.getElementById('rename-input').type === 'password';`, 10_000)
      await B.eval(`
        document.getElementById('rename-input').value = ${'PLACEHOLDER_PASS'};
        document.getElementById('rename-save').click();
        return 1;`.replace('PLACEHOLDER_PASS', JSON.stringify(pass)))
      await sleep(2000)
      return B.eval<any>(`return {
        victim: Object.keys(localStorage).filter((k) => k.includes('${victimKid}') || k.startsWith(${JSON.stringify(victim.prefix)}) || k === 'ec-soft-id-nowa-nazwa'),
        kept: Object.keys(localStorage).filter((k) => k.startsWith('ec-') && !k.includes('${victimKid}') && !k.startsWith(${JSON.stringify(victim.prefix)}) && k !== 'ec-soft-id-nowa-nazwa').sort(),
        signedIn: !document.getElementById('app').hidden,
      }`)
    }
    const wrong = await deleteVictim('to-nie-jest-haslo')
    if (!wrong.victim.includes('ec-soft-id-nowa-nazwa') || wrong.victim.length < 4) {
      throw new Error(`a wrong password deleted something anyway: ${JSON.stringify(wrong.victim)}`)
    }
    step('a wrong password deletes nothing')
    const deleted = await deleteVictim(SOFT_PASS)
    if (deleted.victim.length) throw new Error(`the deleted profile left ${deleted.victim.length} key(s) behind: ${deleted.victim.join(', ')}`)
    if (deleted.kept.join('|') !== keptKeys.join('|')) {
      throw new Error(`deleting one profile touched another: ${JSON.stringify(keptKeys)} -> ${JSON.stringify(deleted.kept)}`)
    }
    if (!deleted.signedIn) throw new Error('deleting another profile signed the open one out')
    step('its sealed identity and every key under its KID are gone; the open profile is untouched')

    // ---- a passkey as the second way into a software profile ---------------
    // SPEC 4.5, Unlock slot (lib/unlockslot.ts, web/src/passkey.ts). Chromium's
    // virtual authenticator stands in for Touch ID / Windows Hello: it does UV
    // and PRF (hmac-secret) for real, so the slot is sealed and opened with a
    // secret that exists only inside the authenticator. On localhost, a fresh
    // origin: 127.0.0.1 is an IP address, which no passkey can belong to - and
    // that keeps B's profiles there out of it. B comes back signed in.
    if (NO_PASSKEY) step('passkey scenario SKIPPED (NO_PASSKEY=1)')
    if (B instanceof Browser && SERVE_LOCAL && !NO_PASSKEY) {
      scenario('a passkey opens a software profile; the password stays, and is asked for every 14 days')
      const PK = 'ec-soft-unlock-pk-profil'
      const authn = async (backup: boolean) => (await B.send('WebAuthn.addVirtualAuthenticator', { options: {
        protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true,
        hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true,
        defaultBackupEligibility: backup, defaultBackupState: false,
      } }, true)).authenticatorId as string
      await B.reload(B_URL.replace('127.0.0.1', 'localhost'))
      await B.send('WebAuthn.enable', { enableUI: false }, true)
      let authId = await authn(false)
      const made = await createProfile('pk-profil')
      if (!made.entered) throw new Error(`the passkey profile was not created: ${JSON.stringify(made)}`)
      // A platform authenticator is present: the passkey is offered right
      // after creation, and "not now" writes nothing.
      await B.waitFor('the passkey offer after creation', `return document.getElementById('bio-offer-modal').classList.contains('open')`, 10_000)
      await B.eval(`document.getElementById('bio-offer-no').click(); return 1`)
      await sleep(300)
      if (await B.eval<boolean>(`return document.getElementById('bio-offer-modal').classList.contains('open') || !!localStorage.getItem(${JSON.stringify(PK)})`)) {
        throw new Error('"not now" on the passkey offer left the window up or wrote a slot')
      }
      step('a new profile is offered the passkey once; "not now" writes nothing')
      const fp = await B.eval<string>(`return document.getElementById('me-fp').textContent`)

      const settings = async () => {
        await B.eval(`if (!document.getElementById('drawer').classList.contains('open')) document.getElementById('btn-settings').click(); return 1`)
        return B.waitFor<string>('the passkey line in Settings', `const s = document.getElementById('bio-sec'); return !!s && !s.hidden && document.getElementById('btn-bio').textContent`, 10_000)
      }
      const enable = async (pass: string, device: boolean) => {
        await B.eval(`document.getElementById('btn-bio').click(); return 1`)
        await B.waitFor('the passkey window', `return document.getElementById('bio-modal').classList.contains('open')`, 5_000)
        await B.eval(`
          document.getElementById(${JSON.stringify(device ? 'bio-kind-device' : 'bio-kind-synced')}).checked = true;
          document.getElementById('bio-pass').value = ${JSON.stringify(pass)};
          document.getElementById('bio-save').click(); return 1`)
        return B.waitFor<any>('the passkey window to answer', `
          const m = document.getElementById('bio-modal'), msg = document.getElementById('bio-msg').textContent;
          if (m.classList.contains('open') && !msg) return '';
          return { open: m.classList.contains('open'), msg, slot: localStorage.getItem(${JSON.stringify(PK)}) }`, 30_000)
      }
      const toCard = async () => {
        await B.eval(`location.reload(); return 1`).catch(() => {})
        await sleep(500)
        await B.waitFor('the sign-in card', `return document.readyState === 'complete' && !!document.getElementById('go-soft') && document.getElementById('app').hidden`, 20_000)
        await B.waitFor('the profile window', `
          const row = [...document.querySelectorAll('#login-profiles .pick')].find((r) => r.textContent.includes('pk-profil'));
          if (!row) return false;
          const m = document.getElementById('soft-modal');
          if (!m.classList.contains('open')) row.click();
          return m.classList.contains('open');`, 20_000)
        return B.eval<any>(`return { bio: !document.getElementById('soft-bio-wrap').hidden, note: document.getElementById('soft-bio-note').hidden ? '' : document.getElementById('soft-bio-note').textContent }`)
      }
      const inWithPassword = async (pass: string) => {
        await B.eval(`document.getElementById('soft-pass').value = ${JSON.stringify(pass)}; document.getElementById('soft-go').click(); return 1`)
        await B.waitFor('signed in with the password', `return !document.getElementById('app').hidden`, 30_000)
      }

      if (!/Włącz/.test(await settings())) throw new Error('Settings does not offer to turn the passkey on')
      const bad = await enable('to-nie-jest-haslo', true)
      if (!bad.open || !/Złe hasło/.test(bad.msg) || bad.slot) throw new Error(`a wrong password got a passkey anyway: ${JSON.stringify(bad)}`)
      await B.eval(`document.getElementById('bio-cancel').click(); return 1`)
      const good = await enable(SOFT_PASS, true)
      if (good.open || !good.slot) throw new Error(`the passkey was not turned on: ${JSON.stringify(good)}`)
      const slot = JSON.parse(good.slot)
      if (slot.v !== 1 || slot.kind !== 'webauthn-prf' || slot.synced !== false || slot.rpId !== 'localhost') {
        throw new Error(`the slot is not what was asked for: ${good.slot}`)
      }
      if (!/Wyłącz/.test(await settings())) throw new Error('Settings does not say the passkey is on')
      step('turned on with the password, as device-bound; a wrong password makes no passkey')

      const offer = await toCard()
      if (!offer.bio || offer.note) throw new Error(`the sign-in window does not offer the passkey: ${JSON.stringify(offer)}`)
      await B.eval(`document.getElementById('soft-bio').click(); return 1`)
      await B.waitFor('signed in with the passkey', `return !document.getElementById('app').hidden`, 30_000)
      const who = await B.eval<any>(`return { h: document.getElementById('me-handle').textContent, fp: document.getElementById('me-fp').textContent }`)
      if (who.h !== 'pk-profil' || who.fp !== fp) throw new Error(`the passkey opened something else: ${JSON.stringify(who)} vs ${fp}`)
      step('the sign-in window offers the passkey, and the passkey alone opens the same identity')

      await B.eval(`const s = JSON.parse(localStorage.getItem(${JSON.stringify(PK)})); s.pwAt = Date.now() - 15 * 86400000; localStorage.setItem(${JSON.stringify(PK)}, JSON.stringify(s)); return 1`)
      const due = await toCard()
      if (due.bio || !/14 dni/.test(due.note)) throw new Error(`after 15 days the passkey is still offered: ${JSON.stringify(due)}`)
      await inWithPassword(SOFT_PASS)
      const pwAt = await B.eval<number>(`return JSON.parse(localStorage.getItem(${JSON.stringify(PK)})).pwAt`)
      if (Math.abs(Date.now() - pwAt) > 120_000) throw new Error(`the password did not restart the clock: ${pwAt}`)
      step('after 14 days the passkey steps aside for the password, and the password restarts the clock')

      // Another PRF input: the authenticator answers with other bytes, as a
      // different passkey would, and the AEAD refuses them.
      await B.eval(`const s = JSON.parse(localStorage.getItem(${JSON.stringify(PK)})); s.prfSalt = btoa(String.fromCharCode(...new Uint8Array(32).fill(9))); localStorage.setItem(${JSON.stringify(PK)}, JSON.stringify(s)); return 1`)
      await toCard()
      await B.eval(`document.getElementById('soft-bio').click(); return 1`)
      const refused = await B.waitFor<any>('the refusal', `
        const m = document.getElementById('soft-msg').textContent;
        return m ? { msg: m, slot: localStorage.getItem(${JSON.stringify(PK)}), bio: !document.getElementById('soft-bio-wrap').hidden, app: !document.getElementById('app').hidden } : ''`, 30_000)
      if (refused.app || refused.slot || refused.bio || !/nie otwiera/.test(refused.msg)) throw new Error(`a passkey that does not open the slot: ${JSON.stringify(refused)}`)
      step('a passkey whose secret does not open the slot turns it off and sends the person to the password')

      // A passkey that can sync: refused when the person asked for this device
      // only, taken when they allowed syncing (the user's call, P2).
      await inWithPassword(SOFT_PASS)
      await B.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: authId }, true)
      authId = await authn(true)
      await settings()
      const syncedRefused = await enable(SOFT_PASS, true)
      if (!syncedRefused.open || !/synchronizuje/.test(syncedRefused.msg) || syncedRefused.slot) {
        throw new Error(`a syncable passkey was taken as device-bound: ${JSON.stringify(syncedRefused)}`)
      }
      await B.eval(`document.getElementById('bio-cancel').click(); return 1`)
      const syncedOk = await enable(SOFT_PASS, false)
      if (syncedOk.open || !syncedOk.slot || JSON.parse(syncedOk.slot).synced !== true) throw new Error(`a syncable passkey was not taken when allowed: ${JSON.stringify(syncedOk)}`)
      step('a syncable passkey is refused for "this device only" and taken when syncing is allowed')

      // Changing the password keeps the slot unless asked (P3).
      await B.eval(`document.getElementById('btn-passwd').click(); return 1`)
      await B.waitFor('the password window', `return document.getElementById('passwd-modal').classList.contains('open') && !document.getElementById('pw-bio-wrap').hidden`, 5_000)
      await B.eval(`
        document.getElementById('pw-old').value = ${JSON.stringify(SOFT_PASS)};
        document.getElementById('pw-new').value = ${JSON.stringify(SOFT_PASS + '-2')};
        document.getElementById('pw-new2').value = ${JSON.stringify(SOFT_PASS + '-2')};
        document.getElementById('pw-bio-off').checked = true;
        document.getElementById('pw-save').click(); return 1`)
      await B.waitFor('the password changed', `return !document.getElementById('passwd-modal').classList.contains('open')`, 30_000)
      if (await B.eval<boolean>(`return !!localStorage.getItem(${JSON.stringify(PK)})`)) throw new Error('"also turn off the passkey" left the slot')
      step('a password change with "also turn off" removes the slot')

      // The offer, accepted: the creation password is not asked again.
      await B.eval(`location.reload(); return 1`).catch(() => {})
      await sleep(500)
      await B.waitFor('the sign-in card', `return document.readyState === 'complete' && !!document.getElementById('go-soft') && document.getElementById('app').hidden`, 20_000)
      const second = await createProfile('pk-drugi')
      if (!second.entered) throw new Error(`the second passkey profile was not created: ${JSON.stringify(second)}`)
      await B.waitFor('the passkey offer after creation', `return document.getElementById('bio-offer-modal').classList.contains('open')`, 10_000)
      await B.eval(`document.getElementById('bio-offer-yes').click(); return 1`)
      const accepted = await B.waitFor<string>('the offer to make a slot', `
        return !document.getElementById('bio-offer-modal').classList.contains('open') && localStorage.getItem('ec-soft-unlock-pk-drugi')`, 30_000)
      if (!JSON.parse(accepted).ct) throw new Error(`the offer wrote no usable slot: ${accepted}`)
      step('accepting the offer makes the slot without asking for the password again')

      await B.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: authId }, true)
      await B.send('WebAuthn.disable', {}, true)
      await B.reload(B_URL)
      await login(B, 'drugi-profil', false)
      // drugi-profil has nobody in its book, so every sign-in opens the
      // first-run card; left open, it stood in front of every later scenario.
      await B.waitFor('the first-run card after signing back in', `
        return document.getElementById('welcome-modal').classList.contains('open')`, 20_000)
      await B.eval(`document.getElementById('welcome-close').click(); return 1`)
      await B.waitFor('the card closed', `return !document.getElementById('welcome-modal').classList.contains('open')`, 5_000)
    }

    // ---- the published node list, fetched by the CID the manifest names -----
    // LAST, on A, and only with a node to read from: it replaces the relay list
    // and re-dials, so anything after it would be running against production
    // relays instead of the test one. Parsing is unit-tested; what this covers
    // is the part that fails silently — the CID being wrong, or /f not serving
    // it — which no unit test can see.
    if (IPFS_RPC) {
      scenario('the official node list loads by CID')
      await A.eval(`document.getElementById('btn-settings').click(); return 1`)
      await A.waitFor('the network panel in Settings', `return !!document.getElementById('net-nodes-official')`, 10_000)
      await A.eval(`document.getElementById('net-nodes-official').click(); return 1`)
      await A.waitFor('the replace confirm', `
        return document.getElementById('ask-modal').classList.contains('open');
      `, 20_000)
      await A.eval(`document.getElementById('ask-yes').click(); return 1`)
      const loaded = await A.eval<any>(`
        return new Promise((res) => setTimeout(() => res({
          rows: document.querySelectorAll('#net-nodes-list .node-row, #net-nodes-list label').length,
          stored: localStorage.getItem('ec-nodes'),
        }), 600));
      `)
      const nodes = JSON.parse(loaded.stored ?? '[]')
      if (!Array.isArray(nodes) || nodes.length < 2) throw new Error(`the published list did not land: ${loaded.stored}`)
      for (const n of nodes) {
        if (!n.addr?.startsWith('/') || !n.addr.includes('/p2p/')) throw new Error(`a published entry is not a multiaddr: ${n.addr}`)
      }
      // All of them, as a fresh client's compiled-in list has them: failover
      // and the weighted first pick only ever choose among ENABLED nodes, so a
      // list loaded with one ticked pinned everybody to its first entry.
      const off = nodes.filter((n: any) => !n.enabled).map((n: any) => n.name)
      if (off.length) throw new Error(`the loaded list left node(s) disabled: ${off.join(', ')} - no failover to them`)
      step(`loaded ${nodes.length} published node(s) by CID, first is ${nodes[0].name}`)
    }

    // The header said "reconnecting" in red while messages flowed (Android,
    // 2026-10-17): a browser 'online' event set it, the engine was already online
    // and fires onLink only on a change. The header now takes the engine's word.
    scenario('a header out of step with the engine comes back by itself')
    {
      await B.eval(`window.__linkDesync('reconnecting'); return 1`)
      if (!(await B.eval<boolean>(`return document.getElementById('peer-dot').classList.contains('bad')`))) throw new Error('the desync did not show - the check below would prove nothing')
      await B.waitFor('the header back to the engine\'s "online"', `return !document.getElementById('peer-dot').classList.contains('bad')`, 15_000)
      step('a stale "reconnecting" in the header went back to the engine\'s state within 10 s')
    }

    // Last, because it ends B's session. The header's sign-out asks in a window
    // first; closing that window disarmed the Back stack, and its history.back()
    // cancelled the reload: "the window shows, nothing happens" (0.7.40-0.7.46,
    // reported on Android 2026-10-17). Driven by REAL input (CDP mouse events)
    // on a phone layout: with element.click() the old code passed this too.
    scenario('Sign-out from the header: confirmed, the page reloads to the sign-in screen')
    {
      await B.eval(`if (document.getElementById('drawer').classList.contains('open')) document.getElementById('btn-close-drawer').click(); return 1`)
        await B.waitFor('nothing open', `return !document.getElementById('drawer').classList.contains('open') && !document.querySelector('.modal.open')`, 5_000)
      await B.resize(390, 780, true)
      if (await B.eval<boolean>(`return document.getElementById('app').classList.contains('chat-open')`)) {
        await B.eval(`document.getElementById('btn-back').click(); return 1`); await sleep(600)
      }
      const tap = async (id: string) => {
        const r = JSON.parse(await B.eval<string>(`const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })`))
        // Real input, not element.click(): a script click carries no user
        // activation, and without it the history entry is handled differently -
        // the bug did not show with .click(). (Touch input hung in the full run.)
        await B.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 }, true)
        await sleep(60)
        await B.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 }, true)
      }
      // Input goes only to the page in front; an earlier scenario may have left B behind.
      await B.send('Page.bringToFront', {}, true)
      await B.eval(`window.__notReloaded = 1; return 1`)
      await tap('btn-signout')
      await B.waitFor('the sign-out question', `return document.getElementById('ask-modal').classList.contains('open')`, 5_000)
      await sleep(500)
      await tap('ask-yes')
      await B.waitFor('the page reloaded to the sign-in screen', `
        // Mid-reload the element may not exist yet: that is "not yet", not an error.
        const app = document.getElementById('app');
        return !!app && !window.__notReloaded && !window.__pub && getComputedStyle(app).display === 'none';
      `, 10_000)
      step('header sign-out, confirmed: the page reloaded and shows the sign-in screen')
    }

    // Another network, end to end (lib/netprofile.ts, lib/activenet.ts). A made-
    // up operator's profile, signed here, names the same relays under its OWN
    // network id: both browsers join it from the sign-in card, each makes a NEW
    // identity there, they swap invite links and talk. If any part of the page
    // still derived for the built-in network - topics, invite address, store -
    // the two would never meet. Local only: the profile names this server's origin.
    if (!GROUP_ONLY && SERVE_LOCAL) {
      scenario('another network: both join it from a signed profile, make new identities there, and talk')
      const origin = `http://127.0.0.1:${LOCAL_PORT}`
      const netId = 'harness-' + Date.now().toString(36)
      const relays: string[] = process.env.RELAY_NODE ? [process.env.RELAY_NODE]
        : JSON.parse(readFileSync(new URL('../../infra/nodes.json', import.meta.url), 'utf8')).nodes.map((n: any) => n.addr)
      const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')
      const at = Date.now()
      const signed = (seq: number) => JSON.stringify(signNetwork({
        v: 1, networkId: netId, operator: 'Harness Net', rootPub: rootPubFor(KEY), seq, made: at - 60_000, expires: at + 86_400_000,
        nodes: relays.map((addr, i) => ({ name: `n${i + 1}`, addr })), stores: [origin], app: { origin, path: '/' },
        profileUrls: [`${origin}/network.json`], feedback: null, home: `${origin}/`, policy: {},
      }, KEY))
      const text = signed(1)
      // A joins from the whole profile (a file, a paste); B from the short link a
      // phone scans: the file is fetched and must hash to the CID in the link.
      SERVED.set('/network.json', text)
      const pointer = await pointerFor(`${origin}/network.json`, new TextEncoder().encode(text))
      for (const [b, handle, given] of [[A, 'siec-a', text], [B, 'siec-b', pointer]] as [Page, string, string][]) {
        // To the sign-in card: a reload is enough, a password stands between it and the app.
        await b.eval(`location.reload(); return 1`)
        await sleep(500)
        await b.waitFor('the sign-in card', `const a = document.getElementById('app'); return !!a && a.hidden && !!document.getElementById('go-network')`, 20_000)
        await b.waitFor('the join window', `
          const m = document.getElementById('net-modal');
          if (!m.classList.contains('open')) document.getElementById('go-network').click();
          return m.classList.contains('open');`, 20_000)
        if (given === pointer) {
          // The same address with another file behind it: refused on the hash.
          // One byte more: still a valid file, a different CID (the name is base64 inside, so editing it would change nothing).
          SERVED.set('/network.json', text + '\n')
          await b.eval(`document.getElementById('net-paste').value = ${JSON.stringify(given)}; document.getElementById('net-go').click(); return 1`)
          await b.waitFor('a swapped file refused on its CID', `return /NIE zgadza/.test(document.getElementById('net-msg').textContent)`, 10_000)
          SERVED.set('/network.json', text)
        }
        await b.eval(`document.getElementById('net-paste').value = ${JSON.stringify(given)}; document.getElementById('net-go').click(); return 1`)
        await b.waitFor('the consent page', `return !document.getElementById('net-step-confirm').hidden || /NIE|Nie /.test(document.getElementById('net-msg').textContent)`, 10_000)
        const shown = await b.eval<any>(`return { facts: document.getElementById('net-facts').textContent, msg: document.getElementById('net-msg').textContent }`)
        if ((given === pointer && !shown.facts.includes('127.0.0.1')) || /NIE|Nie /.test(shown.msg) || !shown.facts.includes('Harness Net') || !shown.facts.includes(netId) || !/([0-9a-f]{4}\s){7}[0-9a-f]{4}/.test(shown.facts)) {
          throw new Error(`${b.name}: the consent page does not name the operator, the network and the key: ${JSON.stringify(shown)}`)
        }
        await b.eval(`document.getElementById('net-go').click(); return 1`)
        // Joined: the page reloads INTO that network and opens its first identity's window by itself.
        await sleep(500)
        await b.waitFor('the new identity window, in the joined network', `
          const m = document.getElementById('soft-modal'), n = document.getElementById('soft-net');
          return !!m && m.classList.contains('open') && !!n && !n.hidden && n.textContent.includes('Harness Net')`, 20_000)
        if (given === pointer) {
          // The network can be changed from this window: a reload into the chosen
          // one, and the window opens again there by itself - there and back.
          // Real mouse input, not element.click(): without user activation the
          // Back stack's history.back() does not cancel the reload, and this
          // passed while the switch did nothing for a person (0.7.62-0.7.63).
          const tapAt = async (expr: string) => {
            const r = JSON.parse(await b.eval<string>(`const e = ${expr}; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })`))
            await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 }, true)
            await sleep(60)
            await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 }, true)
          }
          await b.send('Page.bringToFront', {}, true)
          const flip = async (toMain: boolean) => {
            await tapAt(`document.getElementById('soft-net-change')`)
            await b.waitFor('the network picker', `return document.getElementById('netpick-modal').classList.contains('open')`, 10_000)
            await b.eval(`window.__notReloaded = 1; return 1`)
            await tapAt(`[...document.querySelectorAll('#netpick-list .pick')].find((p) => ${toMain} ? !p.textContent.includes('Harness Net') : p.textContent.includes('Harness Net'))`)
            await sleep(500)
            await b.waitFor(`the new identity window, reopened in ${toMain ? 'the main network' : 'the joined network'} after a reload`, `
              const m = document.getElementById('soft-modal'), n = document.getElementById('soft-net-name');
              const t = n ? n.textContent : '';
              return !window.__notReloaded && !!m && m.classList.contains('open') && (${toMain} ? !t.includes('Harness Net') && t.length > 0 : t.includes('Harness Net'))`, 20_000)
          }
          await flip(true)
          if (await b.eval<string | null>(`return localStorage.getItem('ec-last-net')`) !== null) throw new Error(`${b.name}: "change" did not move the page to the main network`)
          await flip(false)
          if (await b.eval<string>(`return localStorage.getItem('ec-last-net')`) !== netId) throw new Error(`${b.name}: "change" did not move the page back`)
        }
        await b.eval(`
          document.getElementById('soft-name').value = ${JSON.stringify(handle)};
          document.getElementById('soft-pass').value = ${JSON.stringify(SOFT_PASS)};
          document.getElementById('soft-pass2').value = ${JSON.stringify(SOFT_PASS)};
          return 1;`)
        // The operator publishes version 2 while B is joining: signing in asks
        // for it by itself, nobody presses "refresh" (activenet.ts, autoRefreshNetwork).
        if (given === pointer) SERVED.set('/network.json', signed(2))
        const made = await pressSoftGo(b, `the identity ${handle} in the joined network`)
        if (made !== 'done') throw new Error(`${b.name}: no identity in the joined network - ${await softError(b)}`)
        if (given === pointer) {
          const t0 = Date.now()
          while (!b.console.some((l) => l.includes('network profile: now version 2'))) {
            if (Date.now() - t0 > 20_000) throw new Error(`${b.name}: signing in did not take the newer network profile by itself`)
            await sleep(200)
          }
        }
        const where = await b.eval<any>(`return { last: localStorage.getItem('ec-last-net'), bound: localStorage.getItem('ec-soft-net-' + ${JSON.stringify(handle)}) }`)
        if (where.last !== netId || where.bound !== netId) throw new Error(`${b.name}: the identity is not bound to the joined network: ${JSON.stringify(where)}`)
        if (!b.console.some((l) => l.includes(`network=${netId}`))) throw new Error(`${b.name}: the page did not start in the joined network`)
        await b.waitFor('the first-run card', `return document.getElementById('welcome-modal').classList.contains('open')`, 20_000)
        await b.eval(`document.getElementById('welcome-close').click(); return 1`)
      }
      step(`both joined "${netId}" - A from the whole signed profile, B from the short link with its CID (a swapped file behind it refused), B changed the network from the new-identity window there and back - and made new identities bound to it; B's sign-in took the operator's newer profile by itself`)
      // Each one's invite link, and each imports the other's: the link must name
      // the network's own app, and the import goes through the usual window.
      const linkOf = (b: Page) => b.eval<string>(`
        document.getElementById('btn-settings').click();
        document.getElementById('btn-share').click();
        return new Promise((res) => setTimeout(() => {
          const l = document.getElementById('share-link').value;
          document.getElementById('share-close').click();
          document.getElementById('btn-close-drawer').click();
          res(l);
        }, 400));`)
      const aLink = await linkOf(A), bLink = await linkOf(B)
      for (const l of [aLink, bLink]) if (!l.startsWith(origin + '/#i=')) throw new Error(`an invite in the joined network names another app: ${l}`)
      for (const l of [aLink, bLink]) {
        const t = JSON.parse(Buffer.from(l.slice(l.indexOf('#i=') + 3), 'base64url').toString()).t
        if (t !== netId) throw new Error(`an invite in the joined network does not say so: t=${t}`)
      }
      // The other way round: the public network's link (from the invite scenario
      // above) reaches an identity of the joined network. It must be said to be
      // from another network, and it must not be addable.
      await B.eval(`location.hash = ${JSON.stringify(share.link.slice(share.link.indexOf('#') + 1))}; return 1`)
      await B.waitFor('a public invite opens in the joined network', `return document.getElementById('import-modal').classList.contains('open')`, 10_000)
      const cross = await B.eval<any>(`return { msg: document.getElementById('import-msg').textContent, off: document.getElementById('import-add').disabled }`)
      if (!cross.off || !cross.msg.includes('publiczna sieć onchato')) throw new Error(`a public invite was addable in another network: ${JSON.stringify(cross)}`)
      await B.eval(`document.getElementById('import-cancel').click(); return 1`)
      step('a link from the public network is named as such and cannot be added in the joined one')
      for (const [b, link, name] of [[B, aLink, 'siec-a'], [A, bLink, 'siec-b']] as [Page, string, string][]) {
        await b.eval(`location.hash = ${JSON.stringify(link.slice(link.indexOf('#') + 1))}; return 1`)
        await b.waitFor(`${name}'s invite opens`, `return document.getElementById('import-modal').classList.contains('open')`, 10_000)
        await b.eval(`document.getElementById('import-name').value = ${JSON.stringify(name)}; document.getElementById('import-add').click(); return 1`)
        await b.waitFor(`${name} in the contact list`, `return [...document.querySelectorAll('#pane-contacts .contact')].some((c) => c.textContent.includes(${JSON.stringify(name)}))`, 15_000)
      }
      await openContact(A, 'siec-b')
      await openContact(B, 'siec-a')
      await roundTrip(A, B, 'another network')
      // Meeting is not enough: two pages that both fell back to the built-in
      // network would meet too. The engine must have derived for the joined one.
      for (const b of [A, B]) if (!b.console.some((l) => l.includes(`opening conversation: network=${netId}`))) {
        throw new Error(`${b.name}: the conversation was not opened in the joined network`)
      }
      step('two identities of the joined network found each other and talked, on topics of that network')
      // Settings -> Network says which network this is, who runs it, and its key.
      await A.eval(`document.getElementById('btn-settings').click(); return 1`)
      await A.waitFor('the network named in Settings', `
        const w = document.getElementById('net-which'); const t = w ? w.textContent : '';
        return t.includes('Harness Net') && t.includes(${JSON.stringify(netId)}) && /([0-9a-f]{4}\\s){7}[0-9a-f]{4}/.test(t);`, 15_000)
      // Diagnostics says it too: a bug report from this network must not read as ours.
      await A.waitFor('the network in Diagnostics', `
        const t = document.getElementById('diag-caps')?.textContent ?? '';
        return t.includes('network: ' + ${JSON.stringify(netId)} + ' (Harness Net, seq ');`, 15_000)
      await A.eval(`document.getElementById('btn-close-drawer').click(); return 1`)
      step('Settings -> Network names the joined network, its operator and the key fingerprint; Diagnostics names it too')
    }

    // A network that starts admitting devices by list while one of its devices
    // is in use (access tier B; relay --allow-peers, relay/enroll.mjs). Found on
    // blbx.pl: the profile carrying the new rule was fetched only once
    // connected, and the node refuses a device that dials under the old rule -
    // so the device never learned it. Then: "not now" and a revocation must land
    // on the sign-in card with the reason, not in a chat stuck on "connecting".
    // The enrolment URL is https://<first node host>/onchato/enroll; the page's
    // requests to it are answered here, from the real service on loopback (CDP
    // Fetch, so Chromium only).
    if (!GROUP_ONLY && SERVE_LOCAL && B instanceof Browser) {
      scenario('a network turns to devices admitted by list: the device learns it at sign-in, "not now" goes back to the sign-in card, the code lets it in')
      const origin = `http://127.0.0.1:${LOCAL_PORT}`
      const RELAY_DIR = join(import.meta.dirname, '..', '..', 'relay')
      const dir = mkdtempSync(join(tmpdir(), 'ec-allow-bt-'))
      const LIST = join(dir, 'peers.txt'); writeFileSync(LIST, '')
      const netId = 'harness-allow-' + Date.now().toString(36)
      const SEED = Buffer.from('harness-browser-totp')
      writeFileSync(join(dir, 'totp.seed'), toBase32(SEED) + '\n')
      const RPORT = 9995, EPORT = 9994
      const procs: ChildProcess[] = []
      let log = ''
      const started = (args: string[], env: Record<string, string>, ready: (l: string) => boolean) => new Promise<void>((ok, fail) => {
        const p = spawn('node', args, { cwd: RELAY_DIR, env: { ...process.env, ...env } }); procs.push(p)
        const t = setTimeout(() => fail(new Error(`did not start: node ${args[0]}\n${log.slice(-600)}`)), 20_000)
        const read = (d: Buffer) => { log += d; if (ready(log)) { clearTimeout(t); ok() } }
        p.stdout!.on('data', read); p.stderr!.on('data', read)
      })
      const b = B
      try {
        await started(['relay.mjs', '--key-file', join(dir, 'node.key'), '--port', String(RPORT), '--pick', '--quiet-msgs', '--allow-peers', LIST], {},
          (l) => /PeerId: 12D3\w+/.test(l) && l.includes('Relay uruchomiony'))
        await started(['enroll.mjs'], { ALLOW_PEERS: LIST, NETWORK_ID: netId, ENROLL_PORT: String(EPORT) }, (l) => l.includes('[ok] enroll on'))
        const relayId = log.match(/PeerId: (12D3\w+)/)![1]
        const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')
        const at = Date.now()
        const signed = (seq: number, policy: any) => JSON.stringify(signNetwork({
          v: 1, networkId: netId, operator: 'Harness Allow', rootPub: rootPubFor(KEY), seq, made: at - 60_000, expires: at + 86_400_000,
          nodes: [{ name: 'n1', addr: `/dns4/localhost/tcp/${RPORT}/ws/p2p/${relayId}` }], stores: [origin], app: { origin, path: '/' },
          profileUrls: [`${origin}/allow.json`], feedback: null, home: `${origin}/`, policy,
        }, KEY))
        SERVED.set('/allow.json', signed(1, {}))
        // https://localhost/onchato/enroll... -> the service on loopback.
        b.events.push(async (m: any) => {
          if (m.method !== 'Fetch.requestPaused') return
          const { requestId, request } = m.params
          const path = new URL(request.url).pathname
          const cors = [{ name: 'access-control-allow-origin', value: '*' }, { name: 'access-control-allow-headers', value: 'content-type' }, { name: 'access-control-allow-methods', value: 'GET, POST' }]
          if (request.method === 'OPTIONS') { await b.send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: cors }, true); return }
          const r = await fetch(`http://127.0.0.1:${EPORT}${path}`, { method: request.method, headers: { 'content-type': 'application/json' }, body: request.method === 'POST' ? request.postData : undefined })
          const body = Buffer.from(await r.arrayBuffer()).toString('base64')
          await b.send('Fetch.fulfillRequest', { requestId, responseCode: r.status, responseHeaders: [...cors, { name: 'content-type', value: 'application/json' }], body }, true)
        })
        await b.send('Fetch.enable', { patterns: [{ urlPattern: 'https://localhost/onchato/enroll*' }] }, true)
        const tapAt = async (expr: string) => {
          const r = JSON.parse(await b.eval<string>(`const e = ${expr}; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })`))
          await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 }, true)
          await sleep(60)
          await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 }, true)
        }
        await b.send('Page.bringToFront', {}, true)
        // Joined while the network is open, an identity made in it.
        await b.eval(`location.reload(); return 1`); await sleep(500)
        await b.waitFor('the sign-in card', `const a = document.getElementById('app'); return !!a && a.hidden && !!document.getElementById('go-network')`, 20_000)
        await b.waitFor('the join window', `const m = document.getElementById('net-modal'); if (!m.classList.contains('open')) document.getElementById('go-network').click(); return m.classList.contains('open');`, 20_000)
        await b.eval(`document.getElementById('net-paste').value = ${JSON.stringify(signed(1, {}))}; document.getElementById('net-go').click(); return 1`)
        await b.waitFor('the consent page', `return !document.getElementById('net-step-confirm').hidden`, 10_000)
        await b.eval(`document.getElementById('net-go').click(); return 1`); await sleep(500)
        await b.waitFor('the new identity window', `const m = document.getElementById('soft-modal'); return !!m && m.classList.contains('open')`, 20_000)
        await b.eval(`
          document.getElementById('soft-name').value = 'allow-b';
          document.getElementById('soft-pass').value = ${JSON.stringify(SOFT_PASS)};
          document.getElementById('soft-pass2').value = ${JSON.stringify(SOFT_PASS)}; return 1;`)
        if (await pressSoftGo(b, 'the identity in the open network') !== 'done') throw new Error(`${b.name}: no identity in the open network - ${await softError(b)}`)
        await b.waitFor('the first-run card', `return document.getElementById('welcome-modal').classList.contains('open')`, 20_000)
        await b.eval(`document.getElementById('welcome-close').click(); return 1`)
        // The operator turns the network to devices admitted by list.
        SERVED.set('/allow.json', signed(2, { access: 'allowlist' }))
        const signIn = async (what: string) => {
          await b.waitFor(`the soft window (${what})`, `
            const m = document.getElementById('soft-modal');
            if (!m.classList.contains('open')) { const row = [...document.querySelectorAll('#login-profiles .pick')].find((r) => r.textContent.includes('allow-b')); row && row.click() }
            return m.classList.contains('open');`, 20_000)
          await b.eval(`document.getElementById('soft-pass').value = ${JSON.stringify(SOFT_PASS)}; document.getElementById('soft-go').click(); return 1`)
        }
        await b.eval(`location.reload(); return 1`); await sleep(500)
        await b.eval(`window.__notReloaded = 1; return 1`)
        await signIn('signing in under the old rule')
        // The sign-in fetches the new profile before dialling, reloads into the
        // rule and reopens the same profile; signed in again, the code is asked.
        await b.waitFor('the reload into the new rule, the same profile reopened', `
          const m = document.getElementById('soft-modal');
          return !window.__notReloaded && m.classList.contains('open') && document.getElementById('soft-name').value === 'allow-b' && !document.getElementById('soft-pass').value`, 30_000)
        await signIn('signing in under the new rule')
        await b.waitFor('the administrator\'s code asked', `return document.getElementById('enroll-modal').classList.contains('open')`, 30_000)
        step('a profile turned to devices admitted by list is learnt at sign-in, before dialling: the page reloads into it, and the code is asked')
        // "Not now": back to the sign-in card, with the reason.
        await b.eval(`window.__notReloaded = 1; return 1`)
        await tapAt(`document.getElementById('enroll-cancel')`)
        await b.waitFor('the sign-in card with the reason, after a reload', `
          const n = document.getElementById('login-notice'), a = document.getElementById('app');
          // Defensive: mid-reload the document may not have #app yet - that is "not yet", not a failure.
          return !window.__notReloaded && !!a && a.hidden && !!n && !n.hidden && n.textContent.includes('Harness Allow') && /kodu od administratora/.test(n.textContent)`, 20_000)
        step('"not now" leaves for the sign-in card, which says why - not a chat stuck on "connecting"')
        // The code: on the list, and in.
        await signIn('signing in with the code at hand')
        await b.waitFor('the code asked again', `return document.getElementById('enroll-modal').classList.contains('open')`, 30_000)
        await b.eval(`document.getElementById('enroll-code').value = ${JSON.stringify(totpAt(SEED, Math.floor(Date.now() / 30000)))}; document.getElementById('enroll-go').click(); return 1`)
        await b.waitFor('enrolled', `return !document.getElementById('enroll-modal').classList.contains('open')`, 15_000)
        if (!readFileSync(LIST, 'utf8').trim()) throw new Error(`${b.name}: the code was accepted but the device is not on the node's list`)
        await b.waitFor('the app', `return !document.getElementById('app').hidden`, 20_000)
        // NOT covered here: a revocation going back to the card. The page never
        // dials a plain ws:// (the browser transport takes wss only), so this
        // local node cannot be reached without TLS - checked live on a real node.
        step('the code puts the device on the node\'s list and opens the app')
      } finally {
        await b.send('Fetch.disable', {}, true).catch(() => {})
        b.events.length = 0
        for (const p of procs) p.kill('SIGKILL')
        rmSync(dir, { recursive: true, force: true })
      }
    }

    if (GROUP_ONLY) {
      console.log(`\nPASS — group scenario (GROUP_ONLY: the WebRTC/other scenarios were skipped)`)
      process.exitCode = 0
    } else {
      console.log(`\nPASS — all scenarios${direct ? ' (content over WebRTC Direct)' : ' — but WebRTC never came up, see above'}`)
      if (!direct) {
        // Staying on the relay is a result, not a crash, so nothing would have
        // printed — and then the one question worth answering ("why?") needs a
        // whole rerun. The signalling trace is what answers it.
        for (const b of [A, B]) {
          const lines = b.console.filter((l) => /webrtc|rtc|signal|ice|probe/i.test(l))
          console.log(`\n--- ${b.name}: signalling trace ---`)
          console.log(lines.slice(-25).join('\n') || '(nothing — the plane never said a word)')
        }
      }
      process.exitCode = direct ? 0 : 1
    }
  } catch (e: any) {
    console.log(`\nFAIL — ${e?.message ?? e}`)
    for (const b of [A, B]) {
      console.log(`\n--- ${b.name} console (last 40 lines) ---`)
      console.log(b.console.slice(-40).join('\n') || '(empty)')
    }
    process.exitCode = 1
  } finally {
    await Promise.all([A.stop(), B.stop()])
    server?.close()
  }
}

await main()

// A test harness must not outlive its own verdict. This one did: it printed
// PASS and then sat there for as long as it was left running, which in CI is a
// green result inside a job that eventually gets killed for timing out.
// Closing the CDP socket and the local server was not enough — by the time we
// get here the process holds no sockets at all — so the exit is explicit, and
// whatever is still registered gets named rather than silently forced away.
const held = [...new Set(process.getActiveResourcesInfo())].filter((r) => r !== 'TTYWrap' && r !== 'FileHandle')
if (held.length) console.log(`(forced exit — event loop still held by: ${held.join(', ')})`)
await new Promise((r) => process.stdout.write('', r)) // let the verdict reach a pipe first
process.exit(process.exitCode ?? 0)
