/**
 * ringhost.ts — the page's handle on the phone's half of the ring (SPEC.md 7.6,
 * src-tauri/plugins/onchato-ring).
 *
 * Only a phone can be rung. Here that means: a packaged app whose host answers
 * `plugin:onchato-ring|status` with `available: true` (Android with Google Play
 * services, or iOS). Everywhere else - a browser, the desktop, an Android
 * phone without Play services - `ringHost()` gives null and the page offers
 * no device switch; it can still RING others. On iOS `keys` is accepted and
 * nothing is kept: the system shows the alert, no code of ours checks a note.
 *
 * The host keeps the device switch itself: `on` survives the page, the profile
 * and a restart, because the push service has to know it with no page at all.
 */

import type { RingConfig } from '../../lib/network.ts'

export interface RingStatus { available: boolean; on: boolean; token?: string }

export interface RingHost {
  status(): Promise<RingStatus>
  /** Start Firebase with the network's client config; resolves to the token. */
  enable(fcm: RingConfig['fcm']): Promise<string>
  /** Token deleted at Google, Firebase installation deleted, ring keys wiped. */
  disable(): Promise<void>
  /** Replace this profile's ring keys on the phone. */
  keys(slot: string, keys: string[]): Promise<void>
  /** What happened to the last pushes ("<UTC> push: shown, ..."), drained; [] from a host without the record. */
  log(): Promise<string[]>
  /** The rings shown in the last 24 h: each note and when it arrived; [] from a host without them. */
  rings(): Promise<Array<{ id: string; note: string; at: number }>>
  /** Drop the rings this profile recognised (by `id`). */
  forget(ids: string[]): Promise<void>
}

const tauriInvoke = (): ((cmd: string, args?: any) => Promise<any>) | null => {
  const i = (globalThis as any).__TAURI_INTERNALS__
  return typeof i?.invoke === 'function' ? i.invoke.bind(i) : null
}

let probed: Promise<RingHost | null> | null = null

/** The host, when this device can be rung; asked once per page. */
export function ringHost(): Promise<RingHost | null> {
  return (probed ??= (async () => {
    const inv = tauriInvoke()
    if (!inv) return null
    try {
      const st = await inv('plugin:onchato-ring|status')
      if (st?.available !== true) return null
    } catch { return null } // no plugin (desktop), or the ring is on and no token came
    const host: RingHost = {
      status: async () => {
        const r = await inv('plugin:onchato-ring|status')
        return { available: r?.available === true, on: r?.on === true, ...(typeof r?.token === 'string' ? { token: r.token } : {}) }
      },
      enable: async (fcm) => {
        const r = await inv('plugin:onchato-ring|enable', { fcm })
        if (typeof r?.token !== 'string' || !r.token) throw new Error('no token')
        return r.token
      },
      disable: async () => { await inv('plugin:onchato-ring|disable') },
      keys: async (slot, keys) => { await inv('plugin:onchato-ring|keys', { slot, keys }) },
      log: async () => {
        try {
          const r = await inv('plugin:onchato-ring|log')
          // Printable ASCII only, short: it goes into the diary as it is.
          return Array.isArray(r?.lines) ? r.lines.filter((l: unknown): l is string => typeof l === 'string').slice(-40).map((l: string) => l.replace(/[^\x20-\x7e]/g, '?').slice(0, 160)) : []
        } catch { return [] }
      },
      rings: async () => {
        try {
          const r = await inv('plugin:onchato-ring|rings')
          return Array.isArray(r?.rings)
            ? r.rings.filter((x: any) => typeof x?.id === 'string' && typeof x?.note === 'string' && Number.isFinite(x?.at))
              .map((x: any) => ({ id: x.id, note: x.note, at: Number(x.at) }))
            : []
        } catch { return [] }
      },
      forget: async (ids) => { try { await inv('plugin:onchato-ring|forget', { ids }) } catch {} },
    }
    return host
  })())
}
