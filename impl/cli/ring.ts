/**
 * ring.ts - the bell from the terminal (SPEC 7.6, WAKE-PLAN.md): the CLI rings,
 * it is never rung (no Firebase here).
 *
 * Holds the grants contacts gave this identity - the sealed `ring` record, the
 * same record the app keeps, so a profile moved between app and terminal keeps
 * them - and rings one through the network's broker. The `given` half of the
 * record (a phone's side) is carried through untouched.
 *
 * The daemon, `chat` and a one-shot `onchato-cli ring` each build one. With a
 * daemon running the one-shot goes through it: the daemon rewrites store.json
 * whole, so a second writer beside it would lose its change.
 */

import type { KV } from '../lib/migrate.ts'
import type { Names } from '../lib/storenames.ts'
import { loadRingBook, saveRingBook, heldFrom, bellState, ringBody, ringOutcome, type RingBook, type RingOutcome } from '../lib/ringbook.ts'
import { nowMs } from '../lib/time.ts'

/**
 * What a ring did: the broker's answers (lib/ringbook.ts `ringOutcome`), plus
 * `none` - this contact gave us no grant, or it ran out - and `off` - the
 * network has no broker. `soon` is also our own 2-minute spacing, asked of
 * nobody.
 */
export type RingResult = RingOutcome | 'none' | 'off'

/** The line a person reads for each result; the bot reads the word. */
export const RING_TEXT: Record<RingResult, string> = {
  sent: 'zadzwoniono - telefon pokaże „Ktoś dzwoni”',
  soon: 'dzwonek był przed chwilą - można znowu za 2 minuty',
  expired: 'pozwolenie na dzwonienie wygasło - odnowi się, gdy porozmawiacie',
  gone: 'rozmówca wyłączył dzwonek',
  failed: 'nie udało się zadzwonić - spróbuj za chwilę',
  none: 'ten kontakt nie pozwala do siebie dzwonić (zgodę daje w aplikacji na telefonie)',
  off: 'ta sieć nie ma dzwonka',
}

export class RingDesk {
  private book: RingBook | null = null
  private last = new Map<string, number>()
  private o: {
    kv: KV; base: Uint8Array | null; names: Names
    /** The broker (`NET.ring.url`); absent: the network has no bell. */
    url?: string
    fetchImpl?: typeof fetch
    now?: () => number
    log?: (m: string) => void
  }

  constructor(o: RingDesk['o']) { this.o = o }

  private now() { return (this.o.now ?? nowMs)() }

  async load(): Promise<void> {
    this.book = await loadRingBook(this.o.kv, this.o.base, this.o.names, this.o.log)
  }

  private async save() {
    if (this.book) await saveRingBook(this.o.kv, this.o.base, this.o.names, this.book, this.o.log)
  }

  /** May we ring this contact now (a grant that has not run out)? */
  holds(pub: string): boolean {
    return bellState(this.book?.held[pub], this.now(), 0) !== 'none'
  }

  /**
   * A grant arrived over the 1:1. 'new' the first time (worth a line), 'renewed'
   * after that, 'bad' for one that cannot be a capability (ignored).
   */
  async granted(pub: string, env: { cap: unknown; rk: unknown; exp: unknown }): Promise<'new' | 'renewed' | 'bad'> {
    if (!this.book) return 'bad'
    const held = heldFrom(env)
    if (!held) return 'bad'
    const had = !!this.book.held[pub]
    this.book.held[pub] = held
    await this.save()
    return had ? 'renewed' : 'new'
  }

  /** They no longer allow it. True when we held a grant. */
  async revoked(pub: string): Promise<boolean> {
    if (!this.book?.held[pub]) return false
    delete this.book.held[pub]
    await this.save()
    return true
  }

  /** Ring them: their capability and a fresh note, to the broker. */
  async ring(pub: string): Promise<RingResult> {
    if (!this.o.url) return 'off'
    const held = this.book?.held[pub]
    const now = this.now()
    const st = bellState(held, now, this.last.get(pub) ?? 0)
    if (st === 'none') return 'none'
    if (st === 'wait') return 'soon'
    this.last.set(pub, now)
    let status = 0
    try {
      const r = await (this.o.fetchImpl ?? fetch)(this.o.url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await ringBody(held!, now)),
      })
      status = r.status
    } catch { status = 0 }
    const out = ringOutcome(status)
    if (out === 'expired' || out === 'gone') { delete this.book!.held[pub]; await this.save() }
    if (out === 'failed') this.last.delete(pub) // nothing happened, so the turn is not used up
    return out
  }
}
