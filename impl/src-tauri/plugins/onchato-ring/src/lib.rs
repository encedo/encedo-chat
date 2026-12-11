//! onchato-ring: the phone's half of the ring (SPEC 7.6).
//!
//! Android: everything happens in Kotlin (`android/src/main/java/`); the
//! webview calls `plugin:onchato-ring|<command>` and Tauri routes it there.
//! iOS: in Swift (`ios/Sources/OnchatoRingPlugin/`), Firebase Messaging over
//! APNs; the system shows the alert, so the phone keeps no ring keys there.
//! Desktop: not linked at all; a desktop rings, it is never rung (the user's
//! call, 2026-12-09).

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.encedo.onchato.ring";

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_onchato_ring);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("onchato-ring")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin(PLUGIN_IDENTIFIER, "RingPlugin")?;
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_onchato_ring)?;
            Ok(())
        })
        .build()
}
