const COMMANDS: &[&str] = &["status", "enable", "disable", "rotate", "keys"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
