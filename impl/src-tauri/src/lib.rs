// onchato shell (Tauri 2). The frontend is the SAME webpack bundle the web
// app serves (../web/dist) — this only wraps it in a native window. No app logic
// lives here: identity (HEM/software), EH-2 + ratchet, rendezvous and the
// WebRTC/relay transport all run in the webview, exactly as on the web.
//
// This is a LIBRARY, not just a binary, because mobile needs it to be. Android
// loads the Rust side as a shared object from Java and calls into it — there is
// no `main` to run — so the app has to exist as a `cdylib` with an entry point
// the platform can find. `main.rs` is now a three-line shim that calls the same
// `run()` on desktop, which keeps the two from drifting: one startup path,
// wrapped differently.
//
// The desktop half below is the exception to "no app logic here", and it is
// there because the webview cannot do these three things by itself:
//
//   * **Notifications.** `Notification.requestPermission()` in a packaged app
//     asks the HOST, and a host that does not answer means a permanent `denied`
//     — which is exactly what shipped: the toggle in Settings could not be
//     turned on at all. The web build is untouched; the packaged build routes
//     the same `NotifyPlan` through the host instead.
//   * **A tray icon.** This product has no store-and-forward. A closed window
//     is not "offline later", it is a conversation that cannot happen — so
//     closing hides to the tray and the process stays reachable.
//   * **A login item.** Same reason, one step earlier.
//
// Every string the user reads comes from the WEBVIEW (`desk_strings`), because
// the app's language lives there and a tray menu in the wrong language is the
// kind of seam that gives a packaged build away.

#[cfg(desktop)]
mod rtc;

// core-rs in the host (T15 stage 2): EH-2 + ratchet in this process, the webview
// drives it over IPC (core_native.rs). Desktop and mobile both.
mod core_native;

/// A company sign-in (OIDC, relay/oidc.mjs) coming back from the system
/// browser as `onchato://oidc?code=..&state=..` - oidc.html sends it there, the
/// system hands it to us (deep-link plugin; on the desktop a second launch is
/// forwarded by single-instance, on a phone the one activity gets it). Only that
/// shape is kept, and only the last one, until the webview's short poll takes
/// it: the code in it is worthless without the PKCE verifier the webview holds
/// and the client secret the network's node holds, so a stray link costs nothing.
mod oidc_link {
    use std::sync::Mutex;
    use tauri::{AppHandle, Manager, Runtime};
    use tauri_plugin_deep_link::DeepLinkExt;

    #[derive(Default)]
    pub struct Inbox(Mutex<Option<String>>);

    fn keep<R: Runtime>(app: &AppHandle<R>, urls: impl IntoIterator<Item = String>) -> bool {
        let mut got = false;
        for u in urls {
            if u.starts_with("onchato://oidc?") && u.len() < 4096 {
                *app.state::<Inbox>().0.lock().unwrap() = Some(u);
                got = true;
            }
        }
        got
    }

    /// The link the app was started with, and every one after; `then` runs
    /// when one was kept (the desktop brings its window forward).
    pub fn listen<R: Runtime>(app: &tauri::App<R>, then: impl Fn(&AppHandle<R>) + Send + Sync + 'static) {
        if let Ok(Some(urls)) = app.deep_link().get_current() {
            if keep(app.handle(), urls.iter().map(|u| u.to_string())) {
                then(app.handle());
            }
        }
        let h = app.handle().clone();
        app.deep_link().on_open_url(move |e| {
            if keep(&h, e.urls().iter().map(|u| u.to_string())) {
                then(&h);
            }
        });
    }

    #[tauri::command]
    pub fn desk_take_oidc(inbox: tauri::State<'_, Inbox>) -> Option<String> {
        inbox.0.lock().unwrap().take()
    }
}

#[cfg(desktop)]
mod desk {
    use std::sync::Mutex;
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
        AppHandle, Builder, Manager, Runtime, State, WindowEvent, Wry,
    };
    use tauri_plugin_notification::{NotificationExt, PermissionState};

    /// The tray icon: the mark on transparency, never the app tile.
    ///
    /// Reported from macOS at 0.5.50: the menu-bar icon turned into a white
    /// rectangle. The tray was built from `default_window_icon()`, which used
    /// to be a transparent speech bubble and is now the TILE - opaque, corner
    /// to corner. A macOS template icon is drawn from the alpha channel alone,
    /// so an opaque square is precisely a white square. The window keeps the
    /// tile; the tray gets a silhouette.
    ///
    /// Raw RGBA rather than a PNG because `Image::from_bytes` sits behind
    /// tauri's `image-png` feature - a decoder and a dependency in every
    /// desktop build, for one 44 px icon. `Image::new` is `const` and takes
    /// RGBA as it is. Both files are generated (`scripts/build-icons.mjs`);
    /// `tray.png` is the one to look at.
    const TRAY_SIDE: u32 = 44;
    const TRAY_RGBA: &[u8] = include_bytes!("../icons/tray.rgba");
    /// A regenerated icon of a different size would otherwise ship as garbage
    /// pixels or a panic at startup; this fails the BUILD instead.
    const _: () = assert!(TRAY_RGBA.len() == (TRAY_SIDE * TRAY_SIDE * 4) as usize);

    /// What the shell remembers between calls. All of it is a MIRROR of state the
    /// webview owns (it lives in `localStorage` there); the Rust side is told on
    /// startup and on every change, and never persists a copy of its own. Two
    /// stores that can disagree about a preference is how a setting starts
    /// lying, and the webview is the one the user actually changes.
    pub struct Shell {
        /// Does closing the window hide it instead of ending the process?
        close_to_tray: Mutex<bool>,
        /// Said "I am still running, in the tray" once. Saying it every time
        /// trains people to dismiss it, and it is only news the first time.
        told: Mutex<bool>,
        /// Quit was chosen from the tray — the close handler must NOT catch that
        /// one and hide the window, or the app becomes impossible to exit.
        quitting: Mutex<bool>,
        /// Tray labels + the one-off "hidden to tray" notice, in the app's
        /// language. English until the webview reports in.
        show_item: Mutex<Option<MenuItem<Wry>>>,
        quit_item: Mutex<Option<MenuItem<Wry>>>,
        /// Update download progress, read by the webview on a short poll while
        /// the bar is up. Atomics because the download's chunk callback writes
        /// from the updater's task; `upd_total` 0 = length unknown.
        upd_got: std::sync::atomic::AtomicU64,
        upd_total: std::sync::atomic::AtomicU64,
        /// The downloaded-but-not-installed bundle. Held so the person gets to
        /// say WHEN the restart happens — the download is the slow part, the
        /// install is the disruptive one, and they deserve different consents.
        pending_update: Mutex<Option<Vec<u8>>>,
        hidden_title: Mutex<String>,
        hidden_body: Mutex<String>,
        /// Title of the host's own "save as" dialog (`on_download`), in the
        /// app's language. English until the webview reports in.
        save_title: Mutex<String>,
        /// The window has been revealed at least once — the webview said
        /// "painted", or a person asked for it. Setup's watchdog checks this
        /// before forcing the hidden-at-start window onto the screen, so it
        /// can never resurrect a window somebody already hid to the tray.
        booted: std::sync::atomic::AtomicBool,
        /// Where the window stood when close-to-tray hid it. An X11 window
        /// manager places a re-mapped window by its own heuristic (glued to a
        /// screen corner, in the live report) unless it asks for its old spot
        /// back — so the spot is saved at hide and spent at reveal.
        hidden_at: Mutex<Option<tauri::PhysicalPosition<i32>>>,
        /// The session bus, held open for the life of the process. See
        /// `deliver` — this field IS the fix for the vanishing banners.
        #[cfg(target_os = "linux")]
        bus: Mutex<Option<zbus::Connection>>,
        /// Is there anything on this desktop that can DISPLAY a tray icon?
        /// Kept current by `watch_tray_host`. See `CloseRequested`.
        #[cfg(target_os = "linux")]
        tray_ok: std::sync::atomic::AtomicBool,
    }

    impl Default for Shell {
        fn default() -> Self {
            Self {
                // Hiding is the default because the alternative default is
                // "quit", and quitting silently makes every contact see you
                // vanish. The setting exists for people who disagree.
                close_to_tray: Mutex::new(true),
                told: Mutex::new(false),
                quitting: Mutex::new(false),
                show_item: Mutex::new(None),
                quit_item: Mutex::new(None),
                upd_got: std::sync::atomic::AtomicU64::new(0),
                upd_total: std::sync::atomic::AtomicU64::new(0),
                pending_update: Mutex::new(None),
                hidden_title: Mutex::new("onchato".into()),
                hidden_body: Mutex::new("Still running in the tray.".into()),
                save_title: Mutex::new("Save file".into()),
                booted: std::sync::atomic::AtomicBool::new(false),
                hidden_at: Mutex::new(None),
                #[cfg(target_os = "linux")]
                bus: Mutex::new(None),
                // Assumed absent until proven present: the failure of hiding a
                // window into a tray that cannot show it is unrecoverable
                // without a terminal, and the failure of quitting is a relaunch.
                #[cfg(target_os = "linux")]
                tray_ok: std::sync::atomic::AtomicBool::new(false),
            }
        }
    }

    /// Run under XWayland when a Wayland session offers it.
    ///
    /// Not a prejudice — three window behaviours this shell depends on are
    /// absent from the Wayland protocol BY DESIGN: a client cannot
    /// un-minimize itself, cannot place its own window, and cannot take focus
    /// without an activation token nobody hands to a tray menu. Each absence
    /// was paid for in a live report: "Show onchato" doing nothing, then the
    /// window coming back glued to a corner of the screen instead of where it
    /// was. Under X11 all three are ordinary calls that simply work, which is
    /// why desktop Electron apps shipped on XWayland for years.
    ///
    /// `DISPLAY` present means XWayland is there to catch us; a session
    /// without it (rare) stays on Wayland and keeps the remap fallback in
    /// `reveal`. An explicit `GDK_BACKEND` in the environment is the person's
    /// own decision and is never overridden — which is also the no-rebuild
    /// rollback: `GDK_BACKEND=wayland onchato` brings the native path back.
    ///
    /// The known cost: under fractional scaling (125%/150%) an XWayland
    /// window is scaled as a bitmap and can look slightly soft. At 100% and
    /// at whole factors there is no difference.
    pub fn prefer_x11() {
        #[cfg(target_os = "linux")]
        if std::env::var_os("GDK_BACKEND").is_none() && std::env::var_os("DISPLAY").is_some() {
            std::env::set_var("GDK_BACKEND", "x11");
        }
    }

    /// Are we actually drawing through Wayland — the one case where a
    /// minimized window can only be brought back by remapping it?
    #[cfg(target_os = "linux")]
    fn pure_wayland() -> bool {
        std::env::var_os("WAYLAND_DISPLAY").is_some()
            && std::env::var("GDK_BACKEND").map(|b| b != "x11").unwrap_or(true)
    }

    /// Bring the window back from wherever it went — hidden, minimised, or just
    /// behind something. All three happen, and only doing one of them is why
    /// "clicking the tray does nothing" is a common complaint about tray apps.
    /// Where a download goes: the platform's own "save as" dialog.
    ///
    /// The webview saves by clicking an anchor with `download`. On WebView2 the
    /// page asks for a location itself (`showSaveFilePicker`) and this hook
    /// rarely fires; WebKitGTK and WKWebView have no such API, so every save
    /// there arrives here, with the folder and name wry proposes (Downloads +
    /// the anchor's name). The dialog starts from those; the person decides;
    /// closing it cancels the download — nothing is written anywhere. Runs on
    /// the main thread (WebKit's decide-destination / WKDownload delegate),
    /// which is where a blocking native dialog has to run on macOS.
    fn on_download(webview: tauri::Webview<Wry>, ev: tauri::webview::DownloadEvent<'_>) -> bool {
        use tauri::webview::DownloadEvent;
        match ev {
            DownloadEvent::Requested { destination, .. } => {
                let name = destination
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "file".into());
                let title = webview.state::<Shell>().save_title.lock().unwrap().clone();
                let mut dialog = rfd::FileDialog::new().set_title(title).set_file_name(name);
                if let Some(dir) = destination.parent() {
                    dialog = dialog.set_directory(dir);
                }
                match dialog.save_file() {
                    Some(path) => {
                        *destination = path;
                        true
                    }
                    None => false,
                }
            }
            DownloadEvent::Finished { url, path, success } => {
                if !success {
                    let _ = diag_append(
                        webview.app_handle(),
                        &format!("host: download failed: {} -> {:?}\n", url, path),
                    );
                }
                true
            }
            _ => true,
        }
    }

    /// Keep the window off screen until the page has painted — DESKTOP ONLY.
    ///
    /// The reason is a desktop one: WebKitGTK paints its own white before the
    /// page does, and on a dark desktop that is a flash of the wrong colour at
    /// every launch. Android has no such flash, and applying the trick there
    /// cost the whole app — the window is hidden by this, and the only things
    /// that bring it back are a ping from module-level JS (line ~6514 of
    /// app.ts, after six thousand lines that must all evaluate without
    /// throwing) and a 4 s watchdog. On Android BOTH failed and 0.6.0 started
    /// to a black screen with the service notification running, while the very
    /// same bundle ran fine in Chrome on the same phone.
    ///
    /// So mobile never hides. Visibility there does not depend on the bundle
    /// reaching a particular line, which is not something a window should ever
    /// have depended on.
    #[cfg(desktop)]
    fn hide_until_painted<R: Runtime>(app: &AppHandle<R>) {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.hide();
        }
        let h = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(4));
            if !h
                .state::<Shell>()
                .booted
                .load(std::sync::atomic::Ordering::Relaxed)
            {
                reveal(&h);
            }
        });
    }

    #[cfg(not(desktop))]
    fn hide_until_painted<R: Runtime>(_app: &AppHandle<R>) {}

    fn reveal<R: Runtime>(app: &AppHandle<R>) {
        let shell = app.state::<Shell>();
        shell
            .booted
            .store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(w) = app.get_webview_window("main") {
            // Wayland has no "unminimize": xdg-shell offers set_minimized and
            // nothing in the other direction, so deiconify() is a no-op there,
            // and present() without an xdg-activation token is refused by
            // GNOME's focus-stealing guard — the user sees an "onchato is
            // ready" notification instead of the window. The one road back is
            // remapping the surface: a hide/show cycle sheds the minimized
            // state and a freshly mapped window is focused normally.
            //
            // Only on PURE Wayland, though (no XWayland — `prefer_x11` was not
            // able to catch us): a remapped window is placed by the compositor
            // as if it were new, so this path trades position for existence.
            // On X11 deiconify() works and the window keeps its place.
            #[cfg(target_os = "linux")]
            if pure_wayland() && w.is_minimized().unwrap_or(false) {
                let _ = w.hide();
            }
            // Put the window back where close-to-tray took it from — asked
            // BEFORE the map so the wish rides the initial hints, and again
            // after, for window managers that only honour a move once the
            // window is mapped. Without this the WM places the re-mapped
            // window itself, glued to a corner. On pure Wayland both calls
            // are no-ops, which is the protocol's answer, not ours.
            let back = shell.hidden_at.lock().unwrap().take();
            if let Some(p) = back {
                let _ = w.set_position(p);
            }
            let _ = w.show();
            if let Some(p) = back {
                let _ = w.set_position(p);
            }
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }

    /// The session bus, opened once and kept.
    #[cfg(target_os = "linux")]
    async fn bus(app: &AppHandle) -> Result<zbus::Connection, String> {
        // Taken in its own statement so no lock is held across an await.
        let held = app.state::<Shell>().bus.lock().unwrap().clone();
        if let Some(c) = held { return Ok(c) }
        let c = zbus::Connection::session().await.map_err(|e| e.to_string())?;
        *app.state::<Shell>().bus.lock().unwrap() = Some(c.clone());
        Ok(c)
    }

    /// The name an app registers its tray icon WITH — and the thing that has to
    /// exist for the icon to be seen by anyone.
    #[cfg(target_os = "linux")]
    const TRAY_WATCHER: &str = "org.kde.StatusNotifierWatcher";

    /// Is there a tray to hide into?
    ///
    /// This is not a detail. GNOME has no built-in tray: the icon is drawn by an
    /// extension, and when that extension is not running, `TrayIconBuilder`
    /// still succeeds, the icon still "exists", and it is visible to nobody. A
    /// window hidden into that is a window with no way back — you have to kill
    /// the process from a terminal to get your messenger open again. Shipped
    /// exactly that way, and found by the person it happened to.
    ///
    /// So the close-to-tray behaviour asks first, and the answer is kept live:
    /// an extension can come and go while the app runs, and a stale yes is the
    /// dangerous direction.
    #[cfg(target_os = "linux")]
    async fn watch_tray_host(app: AppHandle) {
        use futures_util::StreamExt;
        let Ok(conn) = bus(&app).await else { return };
        let Ok(dbus) = zbus::fdo::DBusProxy::new(&conn).await else { return };
        let set = |on: bool| {
            app.state::<Shell>()
                .tray_ok
                .store(on, std::sync::atomic::Ordering::Relaxed);
            eprintln!("onchato: tray host {}", if on { "present" } else { "ABSENT — closing the window will quit" });
        };
        if let Ok(name) = TRAY_WATCHER.try_into() {
            set(dbus.name_has_owner(name).await.unwrap_or(false));
        }
        let Ok(mut changes) = dbus.receive_name_owner_changed().await else { return };
        while let Some(sig) = changes.next().await {
            let Ok(args) = sig.args() else { continue };
            if args.name.as_str() == TRAY_WATCHER {
                set(args.new_owner.is_some());
            }
        }
    }

    /// Measure how long the UI thread is unavailable, and say so.
    ///
    /// Reported as "the window sometimes ignores close or minimise, then comes
    /// back" — which is not a swallowed event (it recovers) but a main loop that
    /// stopped pumping. Under Wayland the titlebar is drawn by the app itself,
    /// so a stalled main thread IS a frozen set of window buttons.
    ///
    /// Reading it needs no reproduction and no debugger: a helper thread asks to
    /// run a closure on the main thread every half second and times how long
    /// that takes. On an idle loop it is microseconds; a line here is the number
    /// of milliseconds the window was unable to answer anybody, with a timestamp
    /// to line up against whatever the app was doing.
    ///
    /// It costs one wake-up per half second and prints nothing while things are
    /// well, which is why it can ship rather than live behind a flag: the fault
    /// is intermittent, and an instrument you have to enable first is an
    /// instrument that is off when it matters.
    fn watch_main_thread(app: AppHandle) {
        use std::sync::mpsc;
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(500));
            let (tx, rx) = mpsc::channel();
            let asked = std::time::Instant::now();
            if app.run_on_main_thread(move || { let _ = tx.send(()); }).is_err() { return }
            // A wait, not a timeout: the point is the size of the stall, and a
            // closure that is late still arrives. The app is closing if the
            // channel dies, and then so does this thread.
            if rx.recv().is_err() { return }
            let waited = asked.elapsed();
            if waited > std::time::Duration::from_millis(400) {
                eprintln!("onchato: UI thread was busy for {} ms", waited.as_millis());
            }
        });
    }

    /// Deliver one banner on Linux, over a connection we keep open.
    ///
    /// ## Why this does not use the plugin
    ///
    /// Reported as "the notification appears for a tenth of a second and
    /// vanishes", which is a mechanism and not a mood. The plugin's desktop
    /// path is:
    ///
    /// ```ignore
    /// tauri::async_runtime::spawn(async move { let _ = notification.show(); });
    /// ```
    ///
    /// `show()` returns a handle that OWNS the zbus connection it sent on, and
    /// `let _ =` drops it on the spot. The session-bus connection closes a
    /// moment after the Notify call — and a notification daemon withdraws the
    /// notifications of a sender that has left the bus, precisely so that a
    /// crashed app does not leave banners behind. Ours had not crashed; it had
    /// hung up. The banner is drawn and pulled, every time, for everyone.
    ///
    /// So the connection is opened once, kept in `Shell` for the life of the
    /// process, and every notification goes over it. Nothing else changes:
    /// `lib/notify.ts` still decides whether a banner happens and how much it
    /// may say, and it still never carries message text.
    ///
    /// Two hints are worth the four lines they cost. `desktop-entry` points at
    /// the installed `onchato.desktop`, so the banner carries the app's real
    /// name and icon instead of a generic one; `urgency` normal keeps it out of
    /// the "critical" class, which on GNOME does not time out at all.
    #[cfg(target_os = "linux")]
    async fn deliver(app: AppHandle, title: String, body: String, id: i32) -> Result<(), String> {
        use std::collections::HashMap;
        use zbus::zvariant::Value;

        let conn = bus(&app).await?;

        let hints: HashMap<&str, Value> = HashMap::from([
            ("desktop-entry", Value::from("onchato")),
            ("urgency", Value::from(1u8)),
        ]);
        let reply = conn.call_method(
            Some("org.freedesktop.Notifications"),
            "/org/freedesktop/Notifications",
            Some("org.freedesktop.Notifications"),
            "Notify",
            // app_name, replaces_id, app_icon, summary, body, actions, hints, timeout
            &(
                "onchato",
                id.unsigned_abs(),
                "onchato",
                title.as_str(),
                body.as_str(),
                Vec::<&str>::new(),
                hints,
                -1i32, // the server's own default; we are not the ones to decide
            ),
        )
        .await
        .map_err(|e| e.to_string())?;

        // What the server did with it, in the app's own log.
        //
        // "It appears for a tenth of a second and vanishes" is a report nobody
        // can act on, because every cause looks the same from the outside: the
        // banner was never drawn, or it expired, or the desktop dismissed it,
        // or a person swiped it away. The protocol answers this exactly —
        // `NotificationClosed` carries a REASON — and until now we threw that
        // answer away. Now it lands in `journalctl --user -t onchato`, with the
        // milliseconds it survived.
        //
        // Bounded: one watcher per notification, and it gives up after ten
        // seconds. A banner still on screen after that was not the complaint.
        let id_sent: u32 = reply.body().deserialize::<u32>().unwrap_or(0);
        tauri::async_runtime::spawn(async move {
            let _ = watch_closed(conn, id_sent).await;
        });
        Ok(())
    }

    /// Wait for this notification's obituary and print it.
    #[cfg(target_os = "linux")]
    async fn watch_closed(conn: zbus::Connection, id: u32) -> Result<(), String> {
        use futures_util::StreamExt;
        let rule = zbus::MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .interface("org.freedesktop.Notifications")
            .map_err(|e| e.to_string())?
            .member("NotificationClosed")
            .map_err(|e| e.to_string())?
            .build();
        let mut stream = zbus::MessageStream::for_match_rule(rule, &conn, Some(8))
            .await
            .map_err(|e| e.to_string())?;
        let started = std::time::Instant::now();
        let deadline = std::time::Duration::from_secs(10);
        while let Some(Ok(msg)) = stream.next().await {
            let Ok((closed, reason)) = msg.body().deserialize::<(u32, u32)>() else { continue };
            if closed != id {
                if started.elapsed() > deadline { break }
                continue
            }
            // 1 expired | 2 dismissed by the person | 3 closed by an app | 4 unspecified
            let why = match reason {
                1 => "expired",
                2 => "dismissed by the user",
                3 => "closed by a CloseNotification call",
                _ => "unspecified",
            };
            eprintln!(
                "onchato: notification {id} closed after {} ms — reason {reason} ({why})",
                started.elapsed().as_millis()
            );
            return Ok(());
        }
        Ok(())
    }

    /// Everywhere else the plugin is fine: the fault above is specific to the
    /// D-Bus notification protocol, where the sender's presence on the bus is
    /// what keeps a banner alive.
    #[cfg(not(target_os = "linux"))]
    async fn deliver(app: AppHandle, title: String, body: String, id: i32) -> Result<(), String> {
        app.notification()
            .builder()
            .id(id)
            .title(title)
            .body(body)
            .show()
            .map_err(|e| e.to_string())
    }

    /// Show a system notification.
    ///
    /// `title` and `body` are decided by `lib/notify.ts` on the web side and
    /// carry NO message text in any mode — the whole point of that module is
    /// that a notification is the one part of a conversation that leaves the
    /// app. This command does not get to widen that.
    ///
    /// `id` is the web's notification tag, hashed to the integer the platform
    /// uses: the same conversation replaces its own banner instead of stacking
    /// ten of them, which is the `tag` behaviour the browser gives us for free.
    #[tauri::command]
    async fn desk_notify(app: AppHandle, title: String, body: String, id: i32) -> Result<(), String> {
        deliver(app, title, body, id).await
    }

    /// `granted` / `denied` / `default`, in the words the web side already uses.
    #[tauri::command]
    fn desk_notify_permission(app: AppHandle) -> String {
        state_word(app.notification().permission_state().unwrap_or(PermissionState::Prompt))
    }

    /// Ask the platform. On Linux this is a formality; on macOS it is a real
    /// prompt, which is why it is asked from the toggle and not at startup.
    #[tauri::command]
    fn desk_notify_request(app: AppHandle) -> Result<String, String> {
        app.notification()
            .request_permission()
            .map(state_word)
            .map_err(|e| e.to_string())
    }

    fn state_word(s: PermissionState) -> String {
        match s {
            PermissionState::Granted => "granted",
            PermissionState::Denied => "denied",
            _ => "default",
        }
        .into()
    }

    /// Mirror the webview's setting. Called once at startup and on every change.
    #[tauri::command]
    fn desk_close_to_tray(shell: State<Shell>, on: bool) {
        *shell.close_to_tray.lock().unwrap() = on;
    }

    /// Read (`None`) or set (`Some`) the login item. Returns what is true after
    /// the call, so the toggle paints what the SYSTEM says rather than what we
    /// asked for — the two differ on a locked-down desktop.
    #[tauri::command]
    fn desk_autostart(app: AppHandle, on: Option<bool>) -> Result<bool, String> {
        use tauri_plugin_autostart::ManagerExt;
        let m = app.autolaunch();
        if let Some(want) = on {
            let r = if want { m.enable() } else { m.disable() };
            r.map_err(|e| e.to_string())?;
        }
        m.is_enabled().map_err(|e| e.to_string())
    }

    /// Every user-visible string in the shell, from the app's own catalogue.
    #[tauri::command]
    fn desk_strings(
        shell: State<Shell>,
        show: String,
        quit: String,
        hidden_title: String,
        hidden_body: String,
        save_title: String,
    ) {
        if let Some(i) = shell.show_item.lock().unwrap().as_ref() {
            let _ = i.set_text(&show);
        }
        if let Some(i) = shell.quit_item.lock().unwrap().as_ref() {
            let _ = i.set_text(&quit);
        }
        *shell.hidden_title.lock().unwrap() = hidden_title;
        *shell.hidden_body.lock().unwrap() = hidden_body;
        *shell.save_title.lock().unwrap() = save_title;
    }

    /// Can this desktop show a tray icon at all? The web side hides the
    /// close-to-tray option where the answer is no, rather than offering a
    /// switch whose only effect would be to lose the window.
    #[tauri::command]
    fn desk_tray_ok(_shell: State<Shell>) -> bool {
        #[cfg(target_os = "linux")]
        { _shell.tray_ok.load(std::sync::atomic::Ordering::Relaxed) }
        #[cfg(not(target_os = "linux"))]
        { true }
    }

    /// Which half of the seam is answering. The webview shows different settings
    /// for a window and for a phone, and inferring that from a user agent is how
    /// it goes wrong quietly.
    #[tauri::command]
    fn desk_platform() -> String { "desktop".into() }

    /// Where the connection diary lives. Shown in Settings, because a file
    /// nobody can find is a file nobody reads.
    fn diag_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
        let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir.join("connection.log"))
    }

    #[tauri::command]
    fn desk_diag_path(app: AppHandle) -> Result<String, String> {
        Ok(diag_file(&app)?.to_string_lossy().into_owned())
    }

    /// Append what the recorder has collected (lib/diag.ts).
    ///
    /// The file is the only part of this that survives a restart, which is the
    /// whole point: the question is what happened at three in the morning, and
    /// by breakfast an in-memory ring may have been through a relaunch.
    ///
    /// Rotated by SIZE and by hand: past the cap the file becomes `.1` and a
    /// fresh one starts, so an app left running for a month cannot quietly fill
    /// a disk, and the previous night is still there to read.
    #[tauri::command]
    fn desk_diag_append(app: AppHandle, text: String) -> Result<(), String> {
        diag_append(&app, &text)
    }

    /// A wipeout takes the diary with it (SPEC.md 10): the file names
    /// contacts by key prefix beside a clock, and "every ec-* key" would be a
    /// half-truth on a desktop if this stayed.
    #[tauri::command]
    fn desk_diag_wipe(app: AppHandle) -> Result<(), String> {
        diag_wipe_at(&diag_file(&app)?)
    }

    fn diag_wipe_at(path: &std::path::Path) -> Result<(), String> {
        for p in [path.to_path_buf(), path.with_extension("log.1")] {
            match std::fs::remove_file(&p) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        Ok(())
    }

    /// The app's directories are its user's alone.
    ///
    /// WebKitGTK writes localStorage - sealed stores, but also the key NAMES
    /// and the plain preferences - into the app's data directory, and creates
    /// that directory with the process umask: 775 for the directory and 644 for
    /// the files, measured on Ubuntu. On a system whose home directories are
    /// 755, every other local account could read it. A directory that already
    /// exists keeps its mode when WebKit opens it, so the host creates these
    /// itself, BEFORE the webview, at 0700; nothing inside needs to change,
    /// because nobody else can get past the directory. The terminal client does
    /// the same for `~/.config/onchato` (cli/store.ts).
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(crate) fn private_dir(path: &std::path::Path) -> std::io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn private_dirs(app: &AppHandle) {
        let p = app.path();
        for dir in [p.app_data_dir(), p.app_local_data_dir(), p.app_cache_dir(), p.app_log_dir()].into_iter().flatten() {
            if let Err(e) = private_dir(&dir) { eprintln!("onchato: cannot make {} private: {}", dir.display(), e) }
        }
    }

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    mod private_dir_tests {
        use super::private_dir;
        use std::os::unix::fs::PermissionsExt;
        #[test]
        fn an_open_directory_is_closed_and_a_missing_one_is_made_closed() {
            let root = std::env::temp_dir().join(format!("onchato-priv-test-{}", std::process::id()));
            let open = root.join("open");
            std::fs::create_dir_all(&open).unwrap();
            std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o775)).unwrap();
            private_dir(&open).unwrap();
            assert_eq!(std::fs::metadata(&open).unwrap().permissions().mode() & 0o777, 0o700);
            let fresh = root.join("a").join("b");
            private_dir(&fresh).unwrap();
            assert_eq!(std::fs::metadata(&fresh).unwrap().permissions().mode() & 0o777, 0o700);
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[cfg(test)]
    mod diag_wipe_tests {
        use super::diag_wipe_at;
        #[test]
        fn wipe_removes_both_halves_and_tolerates_absence() {
            let dir = std::env::temp_dir().join(format!("onchato-diag-test-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let log = dir.join("connection.log");
            std::fs::write(&log, "peer abc lit\n").unwrap();
            std::fs::write(log.with_extension("log.1"), "older\n").unwrap();
            diag_wipe_at(&log).unwrap();
            assert!(!log.exists());
            assert!(!log.with_extension("log.1").exists());
            diag_wipe_at(&log).unwrap(); // nothing there: still Ok
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    fn diag_append(app: &AppHandle, text: &str) -> Result<(), String> {
        use std::io::Write;
        const CAP: u64 = 512 * 1024;
        let path = diag_file(app)?;
        if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > CAP {
            let _ = std::fs::rename(&path, path.with_extension("log.1"));
        }
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// How this copy was installed — which decides whether it may update ITSELF.
    ///
    /// The updater replaces a self-contained bundle: an AppImage, an installer's
    /// .exe, an .app. It cannot update a package the system owns. Point it at a
    /// .deb and it downloads a new version and fails at the end, having asked
    /// somebody to wait for it — so on a distro package the honest offer is a
    /// notice and a link, and the webview has to know which of the two it is.
    ///
    /// AppImage says so itself: its runtime exports `APPIMAGE`. Nothing here is
    /// inferred from a user agent or a path, both of which lie.
    #[tauri::command]
    fn desk_update_kind() -> String {
        #[cfg(target_os = "linux")]
        {
            if std::env::var_os("APPIMAGE").is_some() { "self".into() } else { "system".into() }
        }
        #[cfg(not(target_os = "linux"))]
        { "self".into() }
    }

    /// Open a URL in the system browser — the only kind of "new window" this
    /// app has.
    ///
    /// The webview forwards every `window.open` / `target="_blank"` to the
    /// host as a new-window request, and the shell installs no handler for
    /// those (a messenger opens no second webviews) — so without this command
    /// an outward link DIES SILENTLY in the packaged build. That shipped: the
    /// update dialog's download button for a .deb was such a link, and so is
    /// the arrow beside a URL in a message.
    ///
    /// http/https only, verbatim from the check the webview's linkify makes:
    /// this command is reachable from webview content, and a boundary that
    /// launches whatever it is handed has stopped being one.
    #[tauri::command]
    fn desk_open_url(url: String) -> Result<(), String> {
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err("not a web url".into());
        }
        #[cfg(target_os = "linux")]
        let r = std::process::Command::new("xdg-open").arg(&url).spawn();
        #[cfg(target_os = "macos")]
        let r = std::process::Command::new("open").arg(&url).spawn();
        // Not `cmd /C start`: cmd splits on the `&` that query strings carry.
        #[cfg(target_os = "windows")]
        let r = std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &url])
            .spawn();
        r.map(|_| ()).map_err(|e| e.to_string())
    }

    /// Where this AppImage stands with the person's desktop.
    ///
    /// GNOME draws the dock icon and the menu entry from an INSTALLED .desktop
    /// file, matched to the window by WM_CLASS; the bundler puts the entry and
    /// the icons inside the AppImage, where the system never looks. So an
    /// AppImage run from Downloads wears the generic gear icon and is in no
    /// menu — reported as a bug, reasonably.
    ///
    ///   `none`      — not an AppImage (a .deb, another OS): nothing to offer.
    ///   `installed` — a desktop entry already answers for us: ours in
    ///                 ~/.local, or the distro package's in /usr/share (then
    ///                 the menu and the icon are already right, and a second
    ///                 entry would only duplicate them).
    ///   `offer`     — an AppImage with no working entry. The webview asks the
    ///                 person — in the app's language, like every other string
    ///                 — and calls `desk_appimage_install` on a yes.
    #[tauri::command]
    fn desk_appimage_status() -> String {
        #[cfg(target_os = "linux")]
        {
            if std::env::var_os("APPIMAGE").is_none() {
                return "none".into();
            }
            if std::path::Path::new("/usr/share/applications/onchato.desktop").exists() {
                return "installed".into();
            }
            if let Some(entry) = desktop_entry_path() {
                if let Ok(body) = std::fs::read_to_string(&entry) {
                    if entry_target_exists(&body) {
                        return "installed".into();
                    }
                    // The entry points at a file that is gone — the person
                    // deleted the installed AppImage and is running a fresh
                    // download. Offer again; a yes repairs the dead entry.
                }
            }
            "offer".into()
        }
        #[cfg(not(target_os = "linux"))]
        {
            "none".into()
        }
    }

    #[cfg(target_os = "linux")]
    fn home() -> Result<std::path::PathBuf, String> {
        std::env::var_os("HOME")
            .map(Into::into)
            .ok_or_else(|| "no HOME".to_string())
    }

    #[cfg(target_os = "linux")]
    fn desktop_entry_path() -> Option<std::path::PathBuf> {
        Some(home().ok()?.join(".local/share/applications/onchato.desktop"))
    }

    /// Does the entry's TryExec still point at something on disk? Only entries
    /// WE write carry one, and we write it precisely so this question is
    /// answerable; an entry without it is somebody else's integration
    /// (AppImageLauncher, Gear Lever, a hand-written one) and is left alone.
    #[cfg(target_os = "linux")]
    fn entry_target_exists(body: &str) -> bool {
        for line in body.lines() {
            if let Some(p) = line.strip_prefix("TryExec=") {
                return std::path::Path::new(p.trim()).exists();
            }
        }
        true
    }

    /// Put this AppImage where a person can find it again, and tell the desktop.
    ///
    /// The file MOVES to ~/Applications/Onchato.AppImage — a rename on the
    /// same filesystem, a copy + remove across ones — rather than being copied:
    /// a copy leaves the original in Downloads, where it is either launched
    /// again later (two copies that disagree after the first update) or swept
    /// out with the rest of the folder. Moving also renames: a filename
    /// carrying a version number would start lying at the first in-place
    /// update. Then the icon goes into the hicolor theme and a .desktop entry
    /// beside the other apps' — the same fields the bundler writes into the
    /// .deb, plus TryExec, which both lets `desk_appimage_status` notice a
    /// deleted target and makes the menu hide the entry meanwhile.
    ///
    /// Only ever called after `desk_appimage_status` said `offer`, from a
    /// dialog the person answered. The dock icon of the RUNNING window may only
    /// match from the next launch — GNOME pairs a window with its entry when
    /// the window appears.
    ///
    /// WARNING: The updater replaces the file `APPIMAGE` names, so the variable is
    /// repointed at the new home for the rest of this process — otherwise an
    /// update accepted in this same session would try to land in the Downloads
    /// path the file just left.
    #[tauri::command]
    fn desk_appimage_install() -> Result<(), String> {
        #[cfg(target_os = "linux")]
        {
            use std::fs;
            let src = std::path::PathBuf::from(
                std::env::var_os("APPIMAGE").ok_or_else(|| "not an AppImage".to_string())?,
            );
            let home = home()?;

            let apps_dir = home.join("Applications");
            fs::create_dir_all(&apps_dir).map_err(|e| e.to_string())?;
            let dest = apps_dir.join("Onchato.AppImage");
            if dest != src {
                if fs::rename(&src, &dest).is_err() {
                    fs::copy(&src, &dest).map_err(|e| e.to_string())?;
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o755));
                    let _ = fs::remove_file(&src);
                }
            }
            std::env::set_var("APPIMAGE", &dest);

            let icon_dir = home.join(".local/share/icons/hicolor/128x128/apps");
            fs::create_dir_all(&icon_dir).map_err(|e| e.to_string())?;
            fs::write(
                icon_dir.join("onchato.png"),
                include_bytes!("../icons/128x128.png"),
            )
            .map_err(|e| e.to_string())?;

            let entry_dir = home.join(".local/share/applications");
            fs::create_dir_all(&entry_dir).map_err(|e| e.to_string())?;
            let path_str = dest.to_string_lossy();
            // Exec quoting per the spec: double quotes around the path, the
            // reserved characters backslash-escaped, and % doubled so nothing
            // in a path is ever read as a field code.
            let exec = format!(
                "\"{}\"",
                path_str
                    .replace('\\', "\\\\")
                    .replace('"', "\\\"")
                    .replace('$', "\\$")
                    .replace('`', "\\`")
                    .replace('%', "%%")
            );
            let body = format!(
                "[Desktop Entry]\n\
                 Type=Application\n\
                 Name=onchato\n\
                 Comment=onchato — P2P messenger\n\
                 Exec={exec}\n\
                 TryExec={path_str}\n\
                 Icon=onchato\n\
                 Terminal=false\n\
                 Categories=Network;InstantMessaging;\n\
                 StartupWMClass=onchato\n"
            );
            fs::write(entry_dir.join("onchato.desktop"), body).map_err(|e| e.to_string())?;
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err("not an AppImage".to_string())
        }
    }

    /// Is there a newer release, and what is it?
    ///
    /// The whole update lives on THIS side of the seam on purpose. The plugin's
    /// JavaScript API would work, and it would mean two npm packages, an event
    /// channel and a second way for the webview to reach a privileged plugin —
    /// for a question with a two-field answer. The webview asks the host, which
    /// is the pattern the rest of this file already is.
    ///
    /// `Ok(None)` means "asked, and this is the newest". An `Err` is a failure
    /// to ask — no network, an unreachable endpoint, a draft release nobody
    /// published — and the caller says nothing rather than inventing news.
    #[derive(serde::Serialize)]
    struct UpdateInfo { version: String, notes: Option<String> }

    /// The operator's root key, public half (infra/root.pub): what the release
    /// manifest is verified against. Compiled in, like the updater's own key.
    const ROOT_PUB_B64: &str = include_str!("../../../infra/root.pub");
    /// A manifest may not claim to have been made this far in the future.
    const MANIFEST_FUTURE_MS: i64 = 10 * 60 * 1000;

    #[derive(serde::Deserialize, Debug)]
    struct ManifestCi { updater_pubkey: String }
    #[derive(serde::Deserialize, Debug)]
    struct Manifest { v: u32, version: String, expires: i64, made: i64, ci: ManifestCi }

    /// The gate on the update channel (THREAT-MODELS.md B2). The manifest is
    /// signed by a key that is on no build machine and in no CI runner, and it
    /// names the updater key that may sign installers: a release signed by a
    /// key the root has not blessed - a swapped CI key, a runner that signs
    /// with a key of its own - does not install, whatever latest.json says.
    /// Fail closed: no manifest, no update; the app keeps working as it is.
    ///
    /// The webview fetches the two files (it already does so for the node
    /// list) and hands the exact bytes over; the host decides. A webview that
    /// lies here can withhold an update, never obtain one.
    fn check_manifest(raw: &[u8], sig_b64: &str, root_pub_b64: &str, configured_pubkey: &str, now_ms: i64) -> Result<Manifest, String> {
        use base64::Engine as _;
        let dec = base64::engine::general_purpose::STANDARD;
        let sig = dec.decode(sig_b64.trim()).map_err(|_| "manifest: signature is not base64".to_string())?;
        let root = dec.decode(root_pub_b64.trim()).map_err(|_| "manifest: root key is not base64".to_string())?;
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &root)
            .verify(raw, &sig)
            .map_err(|_| "manifest: signature does not verify under the root key".to_string())?;
        let m: Manifest = serde_json::from_slice(raw).map_err(|_| "manifest: not the expected shape".to_string())?;
        if m.v != 1 { return Err("manifest: unknown manifest version".into()); }
        if now_ms > m.expires { return Err("manifest: expired".into()); }
        if m.made > now_ms + MANIFEST_FUTURE_MS { return Err("manifest: dated in the future".into()); }
        if m.ci.updater_pubkey.trim() != configured_pubkey.trim() {
            return Err("manifest: the updater key it names is not the one this build trusts".into());
        }
        Ok(m)
    }

    fn configured_updater_pubkey(app: &AppHandle) -> Result<String, String> {
        app.config().plugins.0.get("updater")
            .and_then(|u| u.get("pubkey")).and_then(|p| p.as_str()).map(|s| s.to_string())
            .ok_or_else(|| "manifest: this build has no updater key configured".to_string())
    }

    /// Both update commands pass through here first.
    fn update_allowed(app: &AppHandle, manifest_b64: &str, sig: &str) -> Result<(), String> {
        use base64::Engine as _;
        let raw = base64::engine::general_purpose::STANDARD.decode(manifest_b64.trim())
            .map_err(|_| "manifest: not base64".to_string())?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
        let m = check_manifest(&raw, sig, ROOT_PUB_B64, &configured_updater_pubkey(app)?, now)?;
        eprintln!("[update] release manifest ok: v{} (expires in {} days)", m.version, (m.expires - now) / 86_400_000);
        Ok(())
    }

    #[cfg(test)]
    mod manifest_tests {
        use super::check_manifest;
        use base64::Engine as _;
        const UPD: &str = "updater-key-of-this-build";
        fn keypair() -> (ring::signature::Ed25519KeyPair, String) {
            let kp = ring::signature::Ed25519KeyPair::from_seed_unchecked(&[7u8; 32]).unwrap();
            use ring::signature::KeyPair;
            let pub_b64 = base64::engine::general_purpose::STANDARD.encode(kp.public_key().as_ref());
            (kp, pub_b64)
        }
        fn signed(body: &str) -> (Vec<u8>, String, String) {
            let (kp, pub_b64) = keypair();
            let sig = base64::engine::general_purpose::STANDARD.encode(kp.sign(body.as_bytes()).as_ref());
            (body.as_bytes().to_vec(), sig, pub_b64)
        }
        const NOW: i64 = 1_800_000_000_000;
        fn body(expires: i64, made: i64, upd: &str) -> String {
            format!(r#"{{"v":1,"version":"0.7.16","commit":"abc","made":{made},"expires":{expires},"nodes":{{"cid":"bafy"}},"ci":{{"updater_pubkey":"{upd}"}}}}"#)
        }
        #[test]
        fn a_good_manifest_passes() {
            let (raw, sig, root) = signed(&body(NOW + 86_400_000, NOW - 1000, UPD));
            assert_eq!(check_manifest(&raw, &sig, &root, UPD, NOW).unwrap().version, "0.7.16");
        }
        #[test]
        fn a_changed_byte_or_another_key_fails_the_signature() {
            let (raw, sig, root) = signed(&body(NOW + 86_400_000, NOW - 1000, UPD));
            let mut edited = raw.clone(); edited[10] ^= 1;
            assert!(check_manifest(&edited, &sig, &root, UPD, NOW).unwrap_err().contains("signature"));
            let other = base64::engine::general_purpose::STANDARD.encode([9u8; 32]);
            assert!(check_manifest(&raw, &sig, &other, UPD, NOW).unwrap_err().contains("signature"));
        }
        #[test]
        fn expiry_future_and_a_foreign_updater_key_are_refused() {
            let (raw, sig, root) = signed(&body(NOW - 1, NOW - 86_400_000, UPD));
            assert!(check_manifest(&raw, &sig, &root, UPD, NOW).unwrap_err().contains("expired"));
            let (raw, sig, root) = signed(&body(NOW + 86_400_000 * 2, NOW + 11 * 60_000, UPD));
            assert!(check_manifest(&raw, &sig, &root, UPD, NOW).unwrap_err().contains("future"));
            let (raw, sig, root) = signed(&body(NOW + 86_400_000, NOW - 1000, "somebody-elses-key"));
            assert!(check_manifest(&raw, &sig, &root, UPD, NOW).unwrap_err().contains("updater key"));
        }
    }

    #[tauri::command]
    async fn desk_update_check(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
        use tauri_plugin_updater::UpdaterExt;
        let found = app.updater().map_err(|e| e.to_string())?
            .check().await.map_err(|e| e.to_string())?;
        Ok(found.map(|u| UpdateInfo {
            version: u.version.clone(),
            notes: u.body.clone(),
        }))
    }

    /// Fetch the update — and ONLY fetch it. Install-and-restart is a separate
    /// command, because the two deserve different consents: the download is the
    /// slow part (a person watches a bar), the restart is the disruptive part
    /// (a person picks the moment). 0.5.16's single command did both, and the
    /// report from the first live test was exact: "od kliknięcia nic się nie
    /// działo i nagle restart".
    ///
    /// WARNING: Only ever called after `desk_update_kind` answered `self`. On a distro
    /// package this downloads a bundle it cannot install (§ the kind command).
    ///
    /// It checks again rather than holding the update from the call before it:
    /// the handle is not ours to keep across an IPC boundary. That second check
    /// is also where the release may have MOVED — a person can read "0.5.72 is
    /// available" and press the button after 0.5.74 has shipped (reported
    /// 2026-09-14), and this command would then download 0.5.74 while the
    /// webview went on naming 0.5.72. So it returns the version it actually
    /// fetched, and the webview re-checks before calling it (app.ts
    /// offerUpdateInner) so the dialog and the download agree. Progress goes
    /// into two atomics the webview POLLS (`desk_update_progress`) — no event
    /// plugin, no npm package, the same two-sided ask the rest of this file is.
    #[tauri::command]
    async fn desk_update_download(app: AppHandle, manifest: String, sig: String) -> Result<String, String> {
        use std::sync::atomic::Ordering;
        use tauri_plugin_updater::UpdaterExt;
        update_allowed(&app, &manifest, &sig)?;
        let update = app.updater().map_err(|e| e.to_string())?
            .check().await.map_err(|e| e.to_string())?
            .ok_or_else(|| "nothing to download".to_string())?;
        {
            let shell = app.state::<Shell>();
            shell.upd_got.store(0, Ordering::Relaxed);
            shell.upd_total.store(0, Ordering::Relaxed);
        }
        let progress_app = app.clone();
        let bytes = update.download(
            move |chunk, total| {
                let shell = progress_app.state::<Shell>();
                shell.upd_got.fetch_add(chunk as u64, Ordering::Relaxed);
                if let Some(t) = total { shell.upd_total.store(t, Ordering::Relaxed); }
            },
            || {},
        ).await.map_err(|e| e.to_string())?;
        *app.state::<Shell>().pending_update.lock().unwrap() = Some(bytes);
        Ok(update.version.clone())
    }

    #[derive(serde::Serialize)]
    struct UpdateProgress { got: u64, total: Option<u64> }

    /// Where the download stands. Polled by the webview while its bar is up;
    /// `total: None` means the server did not say (the bar shows bytes then).
    #[tauri::command]
    fn desk_update_progress(app: AppHandle) -> UpdateProgress {
        use std::sync::atomic::Ordering;
        let shell = app.state::<Shell>();
        let total = shell.upd_total.load(Ordering::Relaxed);
        UpdateProgress {
            got: shell.upd_got.load(Ordering::Relaxed),
            total: if total == 0 { None } else { Some(total) },
        }
    }

    /// Put the downloaded bundle in place and come back up on the new version.
    /// The person said "now" — this is the restart they agreed to. The bytes
    /// were signature-checked against the release's minisign signature by the
    /// plugin during install; a release that MOVED between download and this
    /// call fails that check and the app stays on the old version, working.
    #[tauri::command]
    async fn desk_update_apply(app: AppHandle, manifest: String, sig: String) -> Result<(), String> {
        use tauri_plugin_updater::UpdaterExt;
        // Checked again at the moment that matters: the manifest may have been
        // re-signed - or expired - between the download and this click.
        update_allowed(&app, &manifest, &sig)?;
        let bytes = app.state::<Shell>().pending_update.lock().unwrap().take()
            .ok_or_else(|| "nothing downloaded".to_string())?;
        let update = app.updater().map_err(|e| e.to_string())?
            .check().await.map_err(|e| e.to_string())?
            .ok_or_else(|| "release moved since the download".to_string())?;
        update.install(bytes).map_err(|e| e.to_string())?;
        app.restart()
    }

    /// The webview asking to be brought forward (a notification was clicked in
    /// a build where the platform can tell us, or the app wants attention).
    #[tauri::command]
    fn desk_show(app: AppHandle) {
        reveal(&app);
    }

    /// macOS sends `Reopen` when the Dock icon of an app with no visible
    /// windows is clicked — and bringing the window back is what a Mac user
    /// means by that click. Without this, close-to-tray left the Dock icon
    /// dead: the window hid, the Dock click did nothing, and the only ways
    /// back were the menu bar icon or a terminal. The macOS twin of the GNOME
    /// no-watcher trap, and handled the same way: reveal, don't guess.
    pub fn on_run_event(app: &AppHandle, event: &tauri::RunEvent) {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            reveal(app);
        }
        let _ = (app, event);
    }

    /**
     * Turn WebRTC on in WebKitGTK.
     *
     * WARNING: **Measured: this does not help on WebKitGTK 2.5x / Ubuntu aarch64.**
     * The setting is real — `enable-webrtc` is a WebKitSettings property that
     * defaults to off, the library ships the `RTCPeerConnection` symbol and
     * GStreamer ships the DTLS plugins — so it looked like the whole answer.
     * It is not: with the property on, the packaged app still reports
     * `RTCPeerConnection nie istnieje w tym webview`. That build simply does
     * not expose the API to JavaScript, and desktop content stays on the relay.
     *
     * The call stays, for two reasons. It is correct — a WebKitGTK that CAN do
     * WebRTC needs exactly this and would otherwise be held back by a default
     * nobody chose — and it costs one call at startup on a webview we already
     * hold. `enable-media-stream` goes with it: getUserMedia is a separate
     * switch, and a connection with nothing to put in it is not worth opening.
     *
     * Whether it worked is not a matter of belief: Ustawienia -> Diagnostyka ->
     * Sprawdź WebRTC answers it on the machine in front of you.
     */
    #[cfg(target_os = "linux")]
    fn enable_webrtc(app: &tauri::App) {
        use webkit2gtk::glib::object::Cast;
        use webkit2gtk::{PermissionRequestExt, SettingsExt, WebViewExt};
        let Some(win) = app.get_webview_window("main") else { return };
        let _ = win.with_webview(|wv| {
            let view = wv.inner();
            if let Some(s) = WebViewExt::settings(&view) {
                s.set_enable_webrtc(true);
                s.set_enable_media_stream(true);
            }
            // WARNING: And the half that `enable-media-stream` alone does not buy.
            //
            // Reported as "recording does not work in Tauri — no permission",
            // and it is the same shape as the notification bug: WebKitGTK does
            // not decide about a microphone, it ASKS the host, and a host that
            // answers nothing is a host that says no. Tauri installs no handler,
            // so `getUserMedia` was refused before the person had finished
            // pressing the button. Voice notes and the QR scanner both die there.
            //
            // Granting is safe HERE for a reason that does not generalise: this
            // webview loads one thing, our own bundle from disk. There is no
            // third-party page to ask on somebody else's behalf, and the request
            // only ever arrives because a control in that bundle was pressed.
            //
            // Media only. Geolocation, pointer lock and the rest fall through to
            // the default, which is to refuse — an app that grants whatever it is
            // asked has stopped being a boundary.
            view.connect_permission_request(|_, req| {
                use webkit2gtk::UserMediaPermissionRequest;
                if req.downcast_ref::<UserMediaPermissionRequest>().is_some() {
                    req.allow();
                    return true;
                }
                false
            });
        });
    }

    pub fn wire(b: Builder<Wry>) -> Builder<Wry> {
        // ONE running copy, and this one has to be registered before anything
        // else so a second launch is turned away before it builds a window, a
        // tray icon or a transport.
        //
        // It is not tidiness. A second copy of onchato is a second window of the
        // same IDENTITY, and §9.1's answer to that is deliberate and harsh:
        // BOTH sessions stand down, because nothing in a client can tell which
        // window the user meant and letting the newcomer win by arriving second
        // is the wrong default. So the price of a stray double-click was two
        // dead sessions and a reload — and it was paid for real today, when a
        // window hidden into an invisible tray made relaunching the app the
        // obvious thing to do.
        //
        // The second launch now does what the person meant by it: it brings the
        // running window back and exits.
        let b = b.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            reveal(app);
        }))
        // `onchato://` (a company sign-in coming back from the browser). With
        // single-instance's `deep-link` feature, a second launch carrying the
        // link hands it to this running copy (`on_open_url` below).
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init())
            .plugin(tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                None,
            ))
            .plugin(tauri_plugin_updater::Builder::new().build())
            .manage(Shell::default())
            .manage(crate::oidc_link::Inbox::default())
            .manage(crate::rtc::Rtc::new())
            .invoke_handler(tauri::generate_handler![
                crate::rtc::rtc_available,
                crate::rtc::rtc_create,
                crate::rtc::rtc_offer,
                crate::rtc::rtc_answer,
                crate::rtc::rtc_set_answer,
                crate::rtc::rtc_ice,
                crate::rtc::rtc_send,
                crate::rtc::rtc_poll,
                crate::rtc::rtc_close,
                crate::rtc::rtc_selftest,
                crate::core_native::core_version,
                crate::core_native::core_initiate,
                crate::core_native::core_peer_ek,
                crate::core_native::core_initiator_complete,
                crate::core_native::core_respond,
                crate::core_native::core_responder_complete,
                crate::core_native::core_responder_finish,
                crate::core_native::core_session,
                crate::core_native::core_encrypt,
                crate::core_native::core_decrypt,
                crate::core_native::core_drop,
                desk_notify,
                desk_notify_permission,
                desk_notify_request,
                desk_close_to_tray,
                desk_autostart,
                desk_strings,
                desk_tray_ok,
                desk_platform,
                desk_diag_path,
                desk_diag_append,
                desk_diag_wipe,
                desk_show,
                desk_open_url,
                crate::oidc_link::desk_take_oidc,
                desk_update_kind,
                desk_appimage_status,
                desk_appimage_install,
                desk_update_check,
                desk_update_download,
                desk_update_progress,
                desk_update_apply,
            ])
            .setup(|app| {
                // The main window is built HERE, from its own entry in
                // tauri.conf.json (which says `create: false`), because a
                // download hook can only be attached by the builder. Saving a
                // file from the webview is an anchor with `download`; WebKitGTK
                // and WKWebView have no save picker of their own, so the host
                // asks where with the platform's dialog (`on_download`) and
                // the webview never learns a path. Everything that finds the
                // window by its label is unchanged.
                // DESKTOP ONLY. On Android the webview belongs to the Activity
                // and Tauri attaches it itself while the app is built — before
                // `setup` runs. Building the window here instead left the
                // Activity with nothing in it: the process ran, the service
                // ran, and the screen stayed empty, with not one WebView line
                // in logcat. `tauri.android.conf.json` puts `create` back to
                // true there, so Tauri does its normal thing.
                //
                // `on_download` is what forced the manual build in the first
                // place, and it is a desktop concern: WebKitGTK and WKWebView
                // have no save picker, so the host asks where. Android's
                // download manager needs none of it.
                // Before the window: the webview creates its storage in
                // whatever exists by then, and keeps the mode it finds.
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                private_dirs(app.handle());
                #[cfg(desktop)]
                {
                    let main_cfg = app
                        .config()
                        .app
                        .windows
                        .iter()
                        .find(|w| w.label == "main")
                        .cloned()
                        .ok_or("tauri.conf.json has no window labelled main")?;
                    tauri::WebviewWindowBuilder::from_config(app.handle(), &main_cfg)?
                        .on_download(on_download)
                        .build()?;
                }

                // The webview's first frame is white — WebKitGTK paints before
                // the page does — and on a dark desktop that is a flash of the
                // wrong colour at every launch (reported: a white or half-white
                // window that turns dark a moment later). So the window stays
                // OFF screen until the page has painted: hidden here, before
                // the event loop has mapped anything, and shown by the
                // webview's own ping (`desk_show`, two animation frames into
                // its script — the first moment a theme-correct paint provably
                // exists). The watchdog is for a bundle that breaks before it
                // can ping: a window with an error on it beats an app that
                // looks like it never started. `booted` keeps the watchdog
                // from resurrecting a window somebody already hid to the tray.
                hide_until_painted(app.handle());

                let show = MenuItem::with_id(app, "show", "Show onchato", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show, &quit])?;

                let tray = TrayIconBuilder::new()
                    .icon(tauri::image::Image::new(TRAY_RGBA, TRAY_SIDE, TRAY_SIDE))
                    .tooltip("onchato")
                    .menu(&menu);
                // The macOS menu bar tints template icons itself for the light
                // and dark bar; a colour icon is passed through as-is and can
                // sink into some bar tints. Template uses the alpha channel as
                // the silhouette, which is why the tray must NOT be handed the
                // app tile — see TRAY_RGBA.
                #[cfg(target_os = "macos")]
                let tray = tray.icon_as_template(true);
                tray
                    // The left click belongs to "show me the app", which is what
                    // people expect of it; the menu is the right click.
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, ev| match ev.id.as_ref() {
                        "show" => reveal(app),
                        "quit" => {
                            *app.state::<Shell>().quitting.lock().unwrap() = true;
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, ev| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = ev
                        {
                            reveal(tray.app_handle());
                        }
                    })
                    .build(app)?;

                let shell = app.state::<Shell>();
                *shell.show_item.lock().unwrap() = Some(show);
                *shell.quit_item.lock().unwrap() = Some(quit);

                #[cfg(target_os = "linux")]
                enable_webrtc(app);
                #[cfg(target_os = "linux")]
                {
                    let handle = app.handle().clone();
                    tauri::async_runtime::spawn(watch_tray_host(handle));
                }
                watch_main_thread(app.handle().clone());

                // Linux has no installer step that tells the desktop who opens
                // onchato:// for an AppImage; the .deb's entry says it too, and
                // saying it again is harmless.
                #[cfg(target_os = "linux")]
                {
                    use tauri_plugin_deep_link::DeepLinkExt;
                    let _ = app.deep_link().register_all();
                }
                crate::oidc_link::listen(app, |h| reveal(h));

                Ok(())
            })
            .on_window_event(|window, event| {
                let WindowEvent::CloseRequested { api, .. } = event else { return };
                let app = window.app_handle().clone();
                let shell = app.state::<Shell>();
                // Quit from the tray closes the window on its way out. Catching
                // that one would leave the app with no way to exit at all.
                if *shell.quitting.lock().unwrap() || !*shell.close_to_tray.lock().unwrap() {
                    return;
                }
                // Nowhere to hide: let the window close rather than making the
                // app unreachable. GNOME draws tray icons through an extension,
                // and when it is not running the icon exists and is seen by
                // nobody.
                #[cfg(target_os = "linux")]
                if !shell.tray_ok.load(std::sync::atomic::Ordering::Relaxed) {
                    return;
                }
                api.prevent_close();
                // Remembered before hiding, spent by `reveal` — the WM will
                // not put a re-mapped window back by itself.
                *shell.hidden_at.lock().unwrap() = window.outer_position().ok();
                let _ = window.hide();
                // A window that vanishes without a word reads as a crash, and
                // the tray icon is small and easy to miss. Said once, through
                // the same channel the app uses for everything else — which
                // also proves the notification path works.
                let mut told = shell.told.lock().unwrap();
                if !*told {
                    *told = true;
                    let title = shell.hidden_title.lock().unwrap().clone();
                    let body = shell.hidden_body.lock().unwrap().clone();
                    // The same path every other banner takes — including the
                    // connection that has to outlive it. This one is the first
                    // notification most people will see, so it is the worst one
                    // to deliver through the broken route.
                    let app2 = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = deliver(app2, title, body, 1).await;
                    });
                }
            });
        // The unlock key of a software profile (plugins/onchato-bio): Windows
        // Hello (hello.rs), Touch ID over the Keychain on macOS (apple.rs).
        // Not linked on Linux, where the page then offers no unlock. After
        // single-instance, which has to come first.
        #[cfg(any(windows, target_os = "macos"))]
        let b = b.plugin(tauri_plugin_onchato_bio::init());
        b
    }
}

/// The mobile half of the same seam.
///
/// `web/src/desktop.ts` asks the shell for what a browser tab cannot do, and it
/// asks by invoking commands. Those commands lived inside `mod desk`, which is
/// `cfg(desktop)` — so on Android they did not exist, every invoke was rejected
/// and notifications were dropped in silence. The webview had no way to know:
/// from its side "the host refused" and "the host has no such command" look
/// identical.
///
/// Mobile answers the same questions honestly: it can notify, and it has no
/// tray, no login item and no window to hide. Reachability on Android is not an
/// icon — it is `android/OnchatoService.kt`, which keeps the process from being
/// frozen while the app is open.
#[cfg(mobile)]
mod mobile {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    use std::collections::HashMap;
    use std::io::Write;
    use std::sync::Mutex;
    use tauri::{AppHandle, Builder, State, Wry};
    use tauri_plugin_dialog::DialogExt;
    use tauri_plugin_fs::{FsExt, OpenOptions};
    use tauri_plugin_notification::{NotificationExt, PermissionState};

    fn word(s: PermissionState) -> String {
        match s {
            PermissionState::Granted => "granted",
            PermissionState::Denied => "denied",
            _ => "default",
        }
        .into()
    }

    #[tauri::command]
    fn desk_notify(app: AppHandle, title: String, body: String, id: i32) -> Result<(), String> {
        let n = app.notification().builder().id(id).title(title).body(body);
        // The status-bar mark, named on each notification: without it the
        // plugin falls back to the system's info glyph (an "i" in a circle).
        // NOT through `plugins.notification.icon` in the config - the plugin's
        // Rust half takes no config (`Builder<R, ()>`), so any object there
        // fails plugin initialisation and the app dies at launch (0.5.10).
        #[cfg(target_os = "android")]
        let n = n.icon("ic_stat_onchato");
        n.show().map_err(|e| e.to_string())
    }

    #[tauri::command]
    fn desk_notify_permission(app: AppHandle) -> String {
        word(app.notification().permission_state().unwrap_or(PermissionState::Prompt))
    }

    /// Android asks for real here. The activity also asks at startup, because a
    /// permission dialog cannot be shown to an app that is already in the
    /// background — which is exactly when a message notification is wanted.
    #[tauri::command]
    fn desk_notify_request(app: AppHandle) -> Result<String, String> {
        app.notification().request_permission().map(word).map_err(|e| e.to_string())
    }

    /// Said plainly rather than by failing, so the settings screen can leave
    /// those switches out instead of showing ones that do nothing.
    #[tauri::command]
    fn desk_tray_ok() -> bool { false }
    #[tauri::command]
    fn desk_platform() -> String { "mobile".into() }

    /// Android updates by installing an APK, not by replacing a bundle in
    /// place. Answering keeps the webview on one code path — an unknown command
    /// throws, and a thrown check reads as "there is no update".
    #[tauri::command]
    fn desk_update_kind() -> String { "store".into() }
    #[tauri::command]
    fn desk_close_to_tray(_on: bool) {}
    #[tauri::command]
    fn desk_autostart(_on: Option<bool>) -> Result<bool, String> { Ok(false) }
    #[tauri::command]
    fn desk_strings(_show: String, _quit: String, _hidden_title: String, _hidden_body: String) {}
    #[tauri::command]
    fn desk_show() {}

    // --- Save as -------------------------------------------------------------
    //
    // Android's WebView ignores `<a download>` on a blob URL: "Pobierz" did
    // nothing on a phone while "Pokaz" worked (reported 2026-09-25), because the
    // bytes were fine and only the last step had nowhere to go. So the host
    // does that step. `desk_save_begin` shows the system "save as" screen
    // (ACTION_CREATE_DOCUMENT via the dialog plugin) and opens the chosen
    // document for writing (the fs plugin turns the content:// URI into a file
    // descriptor); the webview then streams the file in chunks and closes it.
    // The file stays open between calls, held here under a small number.
    //
    // Asked BEFORE the fetch, like the browser's picker (lib/saveas.ts): one
    // order for every platform, and the person chooses while the file comes.

    #[derive(Default)]
    pub struct Saves {
        next: Mutex<u32>,
        open: Mutex<HashMap<u32, std::fs::File>>,
    }

    /// `None` = the person closed the screen: an answer, not an error.
    #[tauri::command(async)]
    fn desk_save_begin(app: AppHandle, saves: State<'_, Saves>, name: String) -> Result<Option<u32>, String> {
        let Some(path) = app.dialog().file().set_file_name(&name).blocking_save_file() else {
            return Ok(None);
        };
        let mut opts = OpenOptions::new();
        opts.write(true).truncate(true);
        let file = app.fs().open(path, opts).map_err(|e| e.to_string())?;
        let mut next = saves.next.lock().map_err(|e| e.to_string())?;
        *next = next.wrapping_add(1);
        saves.open.lock().map_err(|e| e.to_string())?.insert(*next, file);
        Ok(Some(*next))
    }

    #[tauri::command(async)]
    fn desk_save_write(saves: State<'_, Saves>, id: u32, data: String) -> Result<(), String> {
        let bytes = B64.decode(data.as_bytes()).map_err(|e| e.to_string())?;
        let mut open = saves.open.lock().map_err(|e| e.to_string())?;
        let file = open.get_mut(&id).ok_or("no such save")?;
        file.write_all(&bytes).map_err(|e| e.to_string())
    }

    /// `keep: false` = the fetch failed after a name was chosen. The document
    /// already exists by then and deleting it needs a DocumentsContract call
    /// the plugins do not expose, so it is emptied instead - a half-written
    /// file is worse than an empty one, which at least looks like a failure.
    ///
    /// Answers with the size the file has once synced, so the webview can
    /// compare it with what it sent (lib/saveas.ts SaveShort): a profile export
    /// once left 0 bytes behind while the app said "saved". `None` when the
    /// descriptor cannot be measured - then nothing is claimed either way.
    #[tauri::command(async)]
    fn desk_save_end(saves: State<'_, Saves>, id: u32, keep: bool) -> Result<Option<u64>, String> {
        let file = saves.open.lock().map_err(|e| e.to_string())?.remove(&id).ok_or("no such save")?;
        if !keep {
            let _ = file.set_len(0);
        }
        file.sync_all().map_err(|e| e.to_string())?;
        Ok(file.metadata().ok().map(|m| m.len()))
    }

    /// The system browser, for a company sign-in (and any outward link): the
    /// webview of a packaged app opens no second window. http/https only, as
    /// on the desktop - this is reachable from webview content.
    #[tauri::command]
    fn desk_open_url(app: AppHandle, url: String) -> Result<(), String> {
        use tauri_plugin_opener::OpenerExt;
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err("not a web url".into());
        }
        app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
    }

    pub fn wire(b: Builder<Wry>) -> Builder<Wry> {
        // The native QR scanner (CameraX + ML Kit). The webview's own scanner
        // stays for browsers; on a phone it cannot touch the lens, so a code at
        // arm's length is a small patch of a wide frame and no amount of
        // JavaScript makes it bigger. This one is driven by `scanQr()` in
        // web/src/app.ts and can be zoomed - by the person through the slider,
        // and by the decoder itself when it decides the code is too small.
        b.plugin(tauri_plugin_barcode_scanner::init())
            .plugin(tauri_plugin_onchato_bio::init())
            // The ring (plugins/onchato-ring, SPEC 7.6): FCM only when turned on.
            .plugin(tauri_plugin_onchato_ring::init())
            .plugin(tauri_plugin_notification::init())
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_fs::init())
            // onchato:// back from the system browser (oidc_link) - and the
            // browser itself, opened with the sign-in.
            .plugin(tauri_plugin_deep_link::init())
            .plugin(tauri_plugin_opener::init())
            .manage(Saves::default())
            .manage(crate::oidc_link::Inbox::default())
            .setup(|app| {
                crate::oidc_link::listen(app, |_| {});
                Ok(())
            })
            .invoke_handler(tauri::generate_handler![
                desk_save_begin,
                desk_save_write,
                desk_save_end,
                crate::core_native::core_version,
                crate::core_native::core_initiate,
                crate::core_native::core_peer_ek,
                crate::core_native::core_initiator_complete,
                crate::core_native::core_respond,
                crate::core_native::core_responder_complete,
                crate::core_native::core_responder_finish,
                crate::core_native::core_session,
                crate::core_native::core_encrypt,
                crate::core_native::core_decrypt,
                crate::core_native::core_drop,
                desk_notify,
                desk_notify_permission,
                desk_notify_request,
                desk_tray_ok,
                desk_platform,
                desk_close_to_tray,
                desk_autostart,
                desk_strings,
                desk_show,
                desk_update_kind,
                desk_open_url,
                crate::oidc_link::desk_take_oidc,
            ])
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before the builder: the backend choice must land before GTK first looks
    // at the environment, and GTK initializes inside build()/run().
    #[cfg(desktop)]
    desk::prefer_x11();
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = desk::wire(builder);
    #[cfg(mobile)]
    let builder = mobile::wire(builder);
    // Two run shapes ON PURPOSE. Desktop needs the event callback (macOS
    // Reopen — the Dock click that brings a hidden window back). Mobile goes
    // through the exact `.run(context)` path that every working APK up to
    // 0.5.16 shipped with: the 0.5.17 switch to build()+run(callback) is the
    // one mobile-visible change of that release, and the 0.5.17 APK died on
    // launch with the service notification still standing — so mobile does not
    // get to pay for a desktop feature it cannot use.
    #[cfg(desktop)]
    builder
        .build(tauri::generate_context!())
        .expect("error while building onchato")
        .run(|app, event| desk::on_run_event(app, &event));
    #[cfg(mobile)]
    builder
        .run(tauri::generate_context!())
        .expect("error while running onchato");
}
