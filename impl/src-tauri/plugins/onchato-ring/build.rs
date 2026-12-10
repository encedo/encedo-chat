const COMMANDS: &[&str] = &["status", "enable", "disable", "keys", "log"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
