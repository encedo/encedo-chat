// swift-tools-version:5.9
// The iOS half of the ring (SPEC 7.6): APNs delivers, Firebase Messaging trades
// the APNs token for the FCM token the broker addresses, the same kind of
// token as on Android.

import PackageDescription

let package = Package(
  name: "tauri-plugin-onchato-ring",
  // macOS is named only because SwiftPM resolves it for the package graph;
  // Firebase asks for 10.15. The plugin is linked on iOS alone.
  platforms: [.iOS(.v14), .macOS(.v10_15)],
  products: [
    .library(name: "tauri-plugin-onchato-ring", type: .static, targets: ["tauri-plugin-onchato-ring"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api"),
    .package(url: "https://github.com/firebase/firebase-ios-sdk", from: "11.0.0"),
  ],
  targets: [
    // The target is named as the package: on Xcode 27, SwiftPM makes the
    // @_cdecl export of a static product local, and swift-rs promotes it back
    // only in the object file named after the package (init_plugin_* fails to
    // link in a release build otherwise - measured in the HEM Authenticator).
    .target(
      name: "tauri-plugin-onchato-ring",
      dependencies: [
        .byName(name: "Tauri"),
        .product(name: "FirebaseMessaging", package: "firebase-ios-sdk"),
        // Named, not only pulled in by Messaging: turning the ring off deletes the installation.
        .product(name: "FirebaseInstallations", package: "firebase-ios-sdk"),
      ],
      path: "Sources/OnchatoRingPlugin")
  ]
)
