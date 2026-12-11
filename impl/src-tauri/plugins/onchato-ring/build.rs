const COMMANDS: &[&str] = &["status", "enable", "disable", "keys", "log", "rings", "forget"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();
}
