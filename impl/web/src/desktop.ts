/**
 * desktop.ts — the three things the packaged shell can do and a browser tab
 * cannot, behind one interface so `app.ts` does not grow a fork per platform.
 *
 * ## Why this file exists at all
 *
 * The desktop build is the SAME bundle as the web build, running in a webview.
 * That is deliberate and it is not going to change. But a webview is not a
 * browser: it has no browser UI to ask the user anything, so a call like
 * `Notification.requestPermission()` is passed to the HOST — and a host that
 * does not answer it means a permanent `denied`. That is what shipped in
 * 0.3.1: a notification feature that was built, tested and impossible to turn
 * on, with nothing anywhere saying why.
 *
 * So the platform decides the mechanism and nothing else. `lib/notify.ts` still
 * decides WHETHER a notification happens and how much it may say — one policy,
 * one set of tests, two ways of drawing the banner.
 *
 * ## The shape of the seam
 *
 * `isDesktopShell()` is the only branch. Everything else answers the same in
 * both worlds, so the calling code reads as if there were one platform. In a
 * browser this module is a thin pass-through to the Web Notification API and
 * the desktop-only settings simply report themselves unavailable.
 *
 * Nothing here is allowed to know what a message says: `notifyShow` takes the
 * title and body that `planNotification` produced, and those never contain
 * message text in any mode.
 */
import { b64 } from '../../lib/wc.ts'
import type { HostFile } from '../../lib/saveas.ts'

export type Perm = 'granted' | 'denied' | 'default'

/** A shown notification, in whatever the platform gave us. */
export interface Banner { close(): void }

type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<any> }
const internals = (): Internals | undefined => (globalThis as any).__TAURI_INTERNALS__

/**
 * Are we inside the packaged shell? Tauri injects this before any of our code
 * runs, so it is answerable synchronously from the first line — which matters,
 * because the notification permission has to be known before the settings
 * drawer is painted.
 */
export const isDesktopShell = (): boolean => typeof internals()?.invoke === 'function'

const invoke = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
  const i = internals()
  if (!i) return Promise.reject(new Error('not the desktop shell'))
  return i.invoke(cmd, args ?? {}) as Promise<T>
}

/**
 * The host answers about permission asynchronously, and every caller here is
 * synchronous (`planNotification` is a pure function called on the message
 * path). So the answer is cached at startup and refreshed whenever we ask for
 * it. `default` until `initDesktop()` has run — the honest value, and the one
 * that shows nothing rather than assuming a yes.
 */
let deskPerm: Perm = 'default'

/**
 * Can this desktop DISPLAY a tray icon?
 *
 * GNOME has no built-in tray — an extension draws it — so the icon can be
 * created successfully and seen by nobody. Assumed false until the shell says
 * otherwise, because the failure of hiding a window into an invisible tray is
 * a window you cannot get back.
 */
let deskTray = false
export const trayAvailable = (): boolean => deskTray

/**
 * Which shell is answering.
 *
 * Asked rather than inferred from the user agent: on Android the webview looks
 * enough like a browser to fool a sniff, and the settings that follow from
 * getting it wrong are a tray switch on a phone and a missing one on a desktop.
 */
let deskKind: 'desktop' | 'mobile' = 'desktop'
export const isMobileShell = (): boolean => isDesktopShell() && deskKind === 'mobile'

/**
 * A tag is a string on the web and an integer on the host, and it does the same
 * job in both: one banner per conversation, replaced rather than stacked.
 * FNV-1a, kept inside the positive half of an i32 because that is what the
 * platform takes.
 */
function tagId(tag: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < tag.length; i++) {
    h ^= tag.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 1) % 2147483647
}

export const notifySupported = (): boolean =>
  isDesktopShell() || typeof Notification === 'function'

export const notifyPermission = (): Perm =>
  isDesktopShell() ? deskPerm : (typeof Notification === 'function' ? Notification.permission as Perm : 'denied')

/** Ask, from the gesture that turned the setting on. */
export async function notifyRequest(): Promise<Perm> {
  if (isDesktopShell()) {
    try { deskPerm = await invoke<Perm>('desk_notify_request') } catch { deskPerm = 'denied' }
    return deskPerm
  }
  try { return await Notification.requestPermission() as Perm } catch { return 'denied' }
}

/**
 * Draw one banner. Returns something that can be closed, or null if the
 * platform refused — the caller keeps it per conversation so a stale banner can
 * be dismissed when the window comes back.
 *
 * WARNING: The click handler runs on the web and NOT in the packaged shell: a
 * libnotify banner with no actions reports nothing back, so there is nothing to
 * listen to. The tray icon is the way back to the window there, which is one of
 * the reasons the tray is part of this change rather than a nicety.
 */
export function notifyShow(o: { title: string; body: string; tag: string; onClick?: () => void }): Banner | null {
  if (isDesktopShell()) {
    void invoke('desk_notify', { title: o.title, body: o.body, id: tagId(o.tag) }).catch(() => {})
    // Nothing to close: the platform owns the banner and replaces it by id.
    return { close() {} }
  }
  try {
    const n = new Notification(o.title, { body: o.body, tag: o.tag, silent: false })
    if (o.onClick) n.addEventListener('click', () => { window.focus(); n.close(); o.onClick!() })
    return { close() { try { n.close() } catch {} } }
  } catch { return null }
}

// ---- shell settings (packaged build only) ----------------------------------

/**
 * Closing the window hides it instead of ending the process.
 *
 * On by default, and the reason is the product rather than taste: onchato has
 * no store-and-forward. A closed window is not "I will read it later", it is a
 * conversation that cannot happen and a contact who sees a grey dot. People
 * close windows all day without meaning to go offline.
 */
export const CLOSE_TRAY_KEY = 'ec-close-tray'

export const closeToTray = (): boolean => {
  try { return localStorage.getItem(CLOSE_TRAY_KEY) !== '0' } catch { return true }
}

export function setCloseToTray(on: boolean) {
  try { localStorage.setItem(CLOSE_TRAY_KEY, on ? '1' : '0') } catch {}
  if (isDesktopShell()) void invoke('desk_close_to_tray', { on }).catch(() => {})
}

/**
 * The login item. Read from the SYSTEM rather than from a setting of ours —
 * a desktop can refuse it, and a toggle that shows what we asked for instead of
 * what happened is a toggle that lies.
 */
export async function autostartEnabled(): Promise<boolean> {
  if (!isDesktopShell()) return false
  try { return await invoke<boolean>('desk_autostart', { on: null }) } catch { return false }
}

export async function setAutostart(on: boolean): Promise<boolean> {
  if (!isDesktopShell()) return false
  try { return await invoke<boolean>('desk_autostart', { on }) } catch { return false }
}

/** Bring the window forward. */
export function showWindow() {
  if (isDesktopShell()) void invoke('desk_show').catch(() => {})
  else window.focus()
}

/**
 * Open a URL outside the app. In a browser that is a new tab; in the packaged
 * shell it is the SYSTEM browser — the webview forwards `target="_blank"` to
 * the host as a new-window request, no handler is installed for those (a
 * messenger opens no second webviews), and the click dies silently. The host
 * command re-checks the scheme; a shell too old to know it swallows the click
 * exactly as before, never navigates the app itself.
 */
export function openExternal(url: string) {
  if (isDesktopShell()) void invoke('desk_open_url', { url }).catch(() => {})
  else window.open(url, '_blank', 'noopener,noreferrer')
}

/**
 * Whether the packaged shell's click catcher (app.ts) takes this anchor to the
 * system browser: an http(s) `target="_blank"` link, except two that decide
 * for themselves. An invite to this app (`data-invite`) opens add-contact in
 * place. The arrow beside a URL in a message (`data-ask`) asks first: the
 * catcher runs in the CAPTURE phase, before the arrow's own listener, so
 * taking it opened the page at once and left the warning waiting behind it -
 * on every packaged shell from 2026-08-31 to 0.8.22 (reported on Android
 * 2026-12-11). The warning's "Open" is a plain anchor and IS taken.
 */
export function shellTakesLink(a: { href: string; dataset: DOMStringMap } | null | undefined): boolean {
  if (!a?.href || !/^https?:/i.test(a.href)) return false
  return !a.dataset.invite && !a.dataset.ask
}

/** A company sign-in that came back as onchato://oidc?... (lib.rs `keep_oidc`), once; null while none has. */
export const takeOidc = () => invoke<string | null>('desk_take_oidc').catch(() => null)

/**
 * Hand the shell every string it shows, in the app's language, and tell it the
 * close-to-tray setting the webview is holding.
 *
 * The tray menu is the only part of onchato drawn outside the webview, so it is
 * the only part that can end up in a different language than the rest — which
 * is exactly the seam that makes a packaged web app feel packaged.
 */
export async function initDesktop(s: {
  show: string; quit: string; hiddenTitle: string; hiddenBody: string; saveTitle: string
}) {
  if (!isDesktopShell()) return
  try { deskPerm = await invoke<Perm>('desk_notify_permission') } catch { deskPerm = 'default' }
  try { deskTray = await invoke<boolean>('desk_tray_ok') } catch { deskTray = false }
  try { deskKind = await invoke<'desktop' | 'mobile'>('desk_platform') } catch { deskKind = 'desktop' }
  try { await invoke('desk_strings', { show: s.show, quit: s.quit, hiddenTitle: s.hiddenTitle, hiddenBody: s.hiddenBody, saveTitle: s.saveTitle }) } catch {}
  try { await invoke('desk_close_to_tray', { on: closeToTray() }) } catch {}
}

// ---- AppImage self-integration ---------------------------------------------
/**
 * An AppImage run from Downloads is in no menu and wears a generic gear icon:
 * GNOME draws both from an INSTALLED .desktop file, and the AppImage carries
 * its own inside, where the system never looks. The host can install it —
 * move the file to ~/Applications, write the entry and the icon — but whether
 * to ask, and in what words, is the webview's job like every other string.
 *
 *   `none`      — not an AppImage; say nothing.
 *   `installed` — a desktop entry already answers for us; say nothing.
 *   `offer`     — ask, once per launch, and install on a yes.
 */
export type AppimageStatus = 'none' | 'installed' | 'offer'

export async function appimageStatus(): Promise<AppimageStatus> {
  if (!isDesktopShell()) return 'none'
  // An older shell (or the mobile one) has no such command; the safe reading
  // of "no answer" is the one that asks nothing.
  try { return await invoke<AppimageStatus>('desk_appimage_status') } catch { return 'none' }
}

export const appimageInstall = () => invoke<void>('desk_appimage_install')

// ---- updating in place -----------------------------------------------------
/**
 * What this copy of the app can do about a newer version.
 *
 * WARNING: Not every install can update itself, and offering it where it cannot is
 * worse than not offering: the download runs, somebody waits, and it fails at
 * the last step. The updater replaces a self-contained bundle — an AppImage, an
 * installer's .exe, an .app — and a `.deb` belongs to the package manager, not
 * to us.
 *
 *   `self`   — replace it and relaunch. AppImage, Windows, macOS.
 *   `system` — a distro package. Say there is a new version, link to it, stop.
 *   `store`  — Android. A new APK is installed, not swapped in.
 *   `web`    — a browser tab, which updates by being reloaded.
 *
 * The host answers, because it is the only side that knows: `APPIMAGE` in the
 * environment is the AppImage runtime saying so, and everything else — a user
 * agent, a path — is a guess.
 */
export type UpdateKind = 'self' | 'system' | 'store' | 'web'

export async function updateKind(): Promise<UpdateKind> {
  if (!isDesktopShell()) return 'web'
  // An older shell has no such command, and the safe reading of "no answer" is
  // the one that offers a link instead of a swap.
  try { return await invoke<UpdateKind>('desk_update_kind') } catch { return 'system' }
}

export interface UpdateInfo { version: string; notes?: string | null }

/** `null` means asked, and this IS the newest. A rejection means we could not
 *  ask — no network, or a release nobody has published yet — and the caller
 *  must then say nothing rather than invent news. */
export const updateCheck = () => invoke<UpdateInfo | null>('desk_update_check')

/**
 * The download and the restart are SEPARATE calls, because they deserve
 * separate consents: the download is the slow part (a person watches a bar,
 * fed by polling `updateProgress`), the restart is the disruptive one (a
 * person picks the moment). 0.5.16 did both behind one click, and the first
 * live test named the cost precisely: nothing visibly happened, then a sudden
 * restart. Only ever after `updateKind()` said `self`.
 */
/** Resolves to the version that was ACTUALLY fetched — the release can move
 *  between the dialog and the click, and the dialog must not name a version
 *  the disk does not hold. */
/**
 * The release manifest the host checks before it downloads or installs
 * (lib.rs `update_allowed`): the exact bytes, base64, and the signature. The
 * webview fetches them (it fetches the node list the same way); the host
 * verifies and decides, so a webview that lies can only withhold an update.
 */
export interface ManifestBlob { manifest: string; sig: string }
export const updateDownload = (m: ManifestBlob) => invoke<string>('desk_update_download', m)
export const updateProgress = () => invoke<{ got: number; total: number | null }>('desk_update_progress')
export const updateApply = (m: ManifestBlob) => invoke<void>('desk_update_apply', m)

// ---- the camera, on the phone ----------------------------------------------
/**
 * The QR scanner, as the packaged Android shell does it.
 *
 * A browser scans with `getUserMedia` + `BarcodeDetector` and paints the frames
 * into a `<video>`. The Android webview can do neither well: the camera it
 * hands to `getUserMedia` comes back as the wide lens at whatever resolution it
 * likes, with no zoom control, and a QR code at arm's length is then a patch of
 * pixels too small to decode (reported 2026-09-07: "no zoom, 1:1, impractical").
 *
 * So on the phone the picture comes from CameraX instead, through the vendored
 * `barcode-scanner` plugin: ML Kit decodes the frames, the lens has a real
 * optical/digital zoom the slider can drive, and the preview is drawn BEHIND
 * the webview — which is why the caller must make the page transparent while
 * it runs (`html.scanning` in index.html) or the user aims a camera at a card
 * they cannot see through.
 *
 * The plugin is invoked directly rather than through its npm package: the
 * package is a thin wrapper over exactly these four commands, and one fewer
 * dependency in the web bundle is worth the four lines.
 */
export interface ScanZoom { min: number; max: number; current: number }

/**
 * "Save as" through the host, for the phone app (lib/saveas.ts explains why the
 * webview cannot do it there). `undefined` where the webview can save by
 * itself, so the browser's own routes stay in charge everywhere else.
 */
export function hostSaveRoute(): ((name: string) => Promise<HostFile | null>) | undefined {
  if (!isMobileShell()) return undefined
  return async (name) => {
    const id = await invoke<number | null>('desk_save_begin', { name })
    if (id == null) return null
    return {
      // Base64 text, never a raw body: raw IPC bodies arrive as JSON arrays.
      write: (chunk) => invoke<void>('desk_save_write', { id, data: b64(chunk) }),
      // The host answers with the size the file has on disk once closed.
      close: () => invoke<number | null>('desk_save_end', { id, keep: true }),
      abort: () => invoke<void>('desk_save_end', { id, keep: false }),
    }
  }
}

/** Can this build scan natively? Only the packaged phone shell can. */
export const nativeScanAvailable = (): boolean => isMobileShell()

type PermMap = { camera?: string } | string

const permOf = (p: PermMap): string => (typeof p === 'string' ? p : (p?.camera ?? 'prompt'))

/**
 * Scan one code. Resolves with its content, or `null` when the user backed out
 * — cancelling is not an error, and the plugin reports it as one. Rejects only
 * when the camera genuinely cannot be used, which the caller shows.
 */
export async function nativeScan(zoom?: number): Promise<string | null> {
  let p = permOf(await invoke<PermMap>('plugin:barcode-scanner|check_permissions'))
  if (p !== 'granted' && p !== 'denied') {
    p = permOf(await invoke<PermMap>('plugin:barcode-scanner|request_permissions'))
  }
  if (p !== 'granted') throw new Error('camera permission denied')
  try {
    const r = await invoke<{ content: string }>('plugin:barcode-scanner|scan', {
      // `windowed` keeps our own UI on top of the preview instead of replacing
      // the screen with the plugin's; `back` because a QR code is held out, not
      // shown to oneself.
      formats: ['QR_CODE'], windowed: true, cameraDirection: 'back', zoom,
    })
    return r.content
  } catch (e) {
    if (String(e).toLowerCase().includes('cancel')) return null
    throw e
  }
}

export async function nativeScanCancel(): Promise<void> {
  try { await invoke<void>('plugin:barcode-scanner|cancel') } catch { /* nothing was running */ }
}

/**
 * The lens's zoom range, or `null` while there is not one yet.
 *
 * CameraX binds the lens some way into the scan, so the honest answer for the
 * first few hundred milliseconds is "not known" — the caller polls rather than
 * showing a slider whose ends are a guess.
 */
export async function nativeScanZoom(): Promise<ScanZoom | null> {
  try { return await invoke<ScanZoom>('plugin:barcode-scanner|zoom_range') } catch { return null }
}

/** Ask for a zoom ratio; answers with what the lens actually did. */
export async function nativeScanSetZoom(ratio: number): Promise<number | null> {
  try { return (await invoke<{ ratio: number }>('plugin:barcode-scanner|set_zoom', { ratio })).ratio }
  catch { return null }
}

// ---- the connection diary --------------------------------------------------
/**
 * Where the recorder's lines go on a desktop, and where to find them.
 *
 * A packaged app has no console to open, so the one witness to what happened
 * overnight has to be a file. See `lib/diag.ts` for what is allowed into it
 * (the connection, never the conversation) and `desk_diag_append` for the
 * rotation that keeps it from growing without end.
 *
 * A browser keeps its diary in memory only. There is nowhere honest to put a
 * file, and a tab that is closed at night is not the case being investigated.
 */
export const diagFileAvailable = (): boolean => isDesktopShell() && deskKind === 'desktop'

export async function diagPath(): Promise<string> {
  if (!diagFileAvailable()) return ''
  try { return await invoke<string>('desk_diag_path') } catch { return '' }
}

/** Append; a failure is not worth telling anyone about — this is diagnostics,
 *  and losing a line of it must never interrupt what the app is doing. */
export async function diagAppend(text: string): Promise<void> {
  if (!text || !diagFileAvailable()) return
  try { await invoke<void>('desk_diag_append', { text }) } catch {}
}

/** Remove the diary and its rotated half: part of a wipeout (SPEC.md 10). */
export async function diagWipe(): Promise<void> {
  if (!diagFileAvailable()) return
  try { await invoke<void>('desk_diag_wipe') } catch {}
}
