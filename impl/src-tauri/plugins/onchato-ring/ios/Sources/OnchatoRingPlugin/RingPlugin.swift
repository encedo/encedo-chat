import FirebaseCore
import FirebaseInstallations
import FirebaseMessaging
import Foundation
import ObjectiveC
import Tauri
import UIKit
import UserNotifications
import WebKit

/*
 * The iOS half of the ring (SPEC 7.6), the page's handle on it being
 * web/src/ringhost.ts - the same commands as the Android plugin:
 *
 * - status: { available, on, token? } - the token only while on.
 * - enable { fcm }: ask for notifications, store the client config, start
 *   Firebase, wait for the FCM token.
 * - disable: delete the token at Google (every capability sealed for it dies at
 *   once), delete the Firebase installation, unregister from APNs, forget it all.
 * - keys { slot, keys }: accepted and NOT kept (below).
 * - log: what happened lately, drained into the page's diary.
 * - rings / forget { ids }: the notes of the rings shown in the last 24 h, so
 *   the page can say who rang, and dropping the ones it recognised.
 *
 * Where iOS differs from Android, and why:
 *
 * - The push is an ALERT the system shows by itself (infra/ring/fcm.mjs: the
 *   text is the localisation keys ring.title / ring.body the app ships, see
 *   src-tauri/ios/patch.mjs). No code of ours runs when it arrives, so the
 *   phone cannot check a note against the ring keys, the clock window or the
 *   replay set: there is nothing to keep ring keys FOR, and `keys` keeps none.
 *   SPEC 7.6 says so (a revoked contact can ring until `exp`).
 * - Who rang: the note rides in the alert's payload (`n`). The page asks for
 *   them when a profile is open: the alerts still in Notification Centre are
 *   read from there, and one the person tapped or that came while the app was
 *   in front is kept here first (a tapped alert leaves Notification Centre).
 *   A recognised ring is also taken out of Notification Centre, or it would
 *   be reported again.
 * - Off means off: while the switch is off Firebase is not even configured
 *   and the app does not register with APNs, so neither Google nor Apple
 *   hears from it (SPEC 7.6).
 *
 * Two traps of Tauri 2.12 + Firebase in a plugin, both measured in the HEM
 * Authenticator on an iOS 27.2 simulator (2026-12-11):
 *
 * 1. Firebase's app-delegate proxy never sees the APNs token under tao's scene
 *    life cycle ("APNS device token not set before retrieving FCM Token").
 *    The proxy is off here (FirebaseAppDelegateProxyEnabled = false in
 *    Info.ios.plist) and the plugin adds itself to the app delegate's two
 *    callbacks instead (APNs below), handing the token to Messaging.
 * 2. Firebase's first token request crashed on a category the linker had left
 *    out of libapp.a - patch.mjs adds the flag that keeps it.
 *
 * Every rejection is a short string the page shows: "off", "error: ...".
 * Code is ASCII (the repo's rule).
 */

class FcmArgs: Decodable {
  let projectId: String
  let senderId: String
  let iosAppId: String
  let iosApiKey: String?
}

class EnableArgs: Decodable {
  let fcm: FcmArgs
}

class ForgetArgs: Decodable {
  let ids: [String]?
}

class KeysArgs: Decodable {
  let slot: String
  let keys: [String]?
}

/// What the phone keeps, in UserDefaults under one prefix. The switch off clears all of it.
private enum Store {
  static let d = UserDefaults.standard
  static let onKey = "onchato-ring.on"
  static let fcmKey = "onchato-ring.fcm"
  static let recentKey = "onchato-ring.recent"
  static let diagKey = "onchato-ring.diag"
  static let recentMax = 16
  static let recentMs: Int64 = 24 * 3600 * 1000
  static let diagMax = 40

  static var isOn: Bool { d.bool(forKey: onKey) }
  static func config() -> [String: String]? { d.dictionary(forKey: fcmKey) as? [String: String] }

  static func turnOn(_ fcm: [String: String]) {
    d.set(fcm, forKey: fcmKey)
    d.set(true, forKey: onKey)
  }

  static func turnOff() {
    for k in [onKey, fcmKey, recentKey, diagKey] { d.removeObject(forKey: k) }
  }

  static func diag(_ what: String) {
    guard isOn else { return }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeZone(identifier: "UTC")
    f.dateFormat = "yyyy-MM-dd'T'HH:mm:ss'Z'"
    var all = d.stringArray(forKey: diagKey) ?? []
    all.append(f.string(from: Date()) + " " + what)
    d.set(Array(all.suffix(diagMax)), forKey: diagKey)
  }

  static func drainDiag() -> [String] {
    let all = d.stringArray(forKey: diagKey) ?? []
    d.removeObject(forKey: diagKey)
    return all
  }

  /// The kept rings younger than 24 h: id -> (note, at ms).
  static func kept(now: Int64) -> [String: (String, Int64)] {
    var out: [String: (String, Int64)] = [:]
    for r in (d.array(forKey: recentKey) as? [[String: Any]]) ?? [] {
      guard let id = r["id"] as? String, let note = r["note"] as? String, let at = (r["at"] as? NSNumber)?.int64Value else { continue }
      if now - at >= 0 && now - at <= recentMs { out[id] = (note, at) }
    }
    return out
  }

  static func save(_ rings: [String: (String, Int64)]) {
    let list = rings.map { ["id": $0.key, "note": $0.value.0, "at": NSNumber(value: $0.value.1)] as [String: Any] }
      .sorted { (($0["at"] as? NSNumber)?.int64Value ?? 0) < (($1["at"] as? NSNumber)?.int64Value ?? 0) }
    d.set(Array(list.suffix(recentMax)), forKey: recentKey)
  }
}

/// A note as the broker relays it: 36 bytes, the first 12 its nonce (the id the
/// page forgets it by, as on Android).
private func ringNote(_ payload: [AnyHashable: Any]) -> (id: String, note: String)? {
  guard let b64 = payload["n"] as? String, let raw = Data(base64Encoded: b64), raw.count == 36 else { return nil }
  return (raw.prefix(12).base64EncodedString(), raw.base64EncodedString())
}

private func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

class RingPlugin: Plugin {
  /// Whoever held Notification Centre's delegate before us (the notification plugin): everything not a ring goes there.
  private weak var previous: UNUserNotificationCenterDelegate?

  public override func load(webview: WKWebView) {
    APNs.hook()
    // After every plugin's load: the notification plugin sets its own delegate
    // there, and this one passes everything that is not a ring on to it.
    DispatchQueue.main.async { [weak self] in self?.takeNotificationCentre() }
    if Store.isOn { start() }
  }

  private func takeNotificationCentre() {
    let centre = UNUserNotificationCenter.current()
    if centre.delegate === self { return }
    previous = centre.delegate
    centre.delegate = self
  }

  /// Firebase with the stored config, then APNs. Only ever while the switch is on.
  private func start() {
    guard Store.isOn, let c = Store.config() else { return }
    if FirebaseApp.app() == nil {
      guard let appId = c["iosAppId"], let sender = c["senderId"], let key = c["iosApiKey"], let project = c["projectId"] else {
        Store.diag("start: incomplete Firebase config")
        return
      }
      let o = FirebaseOptions(googleAppID: appId, gcmSenderID: sender)
      o.apiKey = key
      o.projectID = project
      FirebaseApp.configure(options: o)
      Messaging.messaging().delegate = self
    }
    Messaging.messaging().isAutoInitEnabled = true
    if let t = APNs.token { Messaging.messaging().apnsToken = t }
    DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
  }

  /// The FCM token, once iOS has handed over the APNs token it is made from (up to 10 s).
  /// A failure says which half failed.
  private func fcmToken(_ done: @escaping (String?, String) -> Void) {
    DispatchQueue.main.async {
      if APNs.token == nil { UIApplication.shared.registerForRemoteNotifications() }
      APNs.wait(until: Date().addingTimeInterval(10)) {
        guard let apns = APNs.token else {
          done(nil, APNs.error.map { "iOS did not register this app for push: \($0)" } ?? "iOS gave no push token (APNs) within 10 s")
          return
        }
        Messaging.messaging().apnsToken = apns
        Messaging.messaging().token { token, error in
          if let token = token, !token.isEmpty { done(token, "") }
          else { done(nil, "Firebase gave no token: \(error?.localizedDescription ?? "empty answer")") }
        }
      }
    }
  }

  // ---- commands --------------------------------------------------------------

  @objc public func status(_ invoke: Invoke) {
    guard Store.isOn else {
      invoke.resolve(["available": true, "on": false])
      return
    }
    start()
    // On without a token (offline, APNs slow) still answers: a rejection here
    // would make ringHost() see no plugin at all and hide the switch that turns it off.
    fcmToken { token, why in
      if let token = token { invoke.resolve(["available": true, "on": true, "token": token]) }
      else { Store.diag("status: " + why); invoke.resolve(["available": true, "on": true]) }
    }
  }

  @objc public func enable(_ invoke: Invoke) {
    let args: EnableArgs
    do { args = try invoke.parseArgs(EnableArgs.self) } catch {
      invoke.reject("error: bad arguments")
      return
    }
    guard let key = args.fcm.iosApiKey, !key.isEmpty else {
      invoke.reject("error: this network has no iOS Firebase key (ring.fcm.iosApiKey)")
      return
    }
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in
      guard granted else {
        invoke.reject("error: notifications are off for onchato (Settings, onchato, Notifications)")
        return
      }
      DispatchQueue.main.async {
        Store.turnOn([
          "projectId": args.fcm.projectId, "senderId": args.fcm.senderId,
          "iosAppId": args.fcm.iosAppId, "iosApiKey": key,
        ])
        self.start()
        self.fcmToken { token, why in
          if let token = token {
            Store.diag("enable: token issued")
            invoke.resolve(["token": token])
          } else {
            // Not half on: the page shows the switch off, so the phone is off too.
            Store.turnOff()
            DispatchQueue.main.async { UIApplication.shared.unregisterForRemoteNotifications(); APNs.forget() }
            invoke.reject("error: " + why)
          }
        }
      }
    }
  }

  @objc public func disable(_ invoke: Invoke) {
    let finish = {
      DispatchQueue.main.async {
        UIApplication.shared.unregisterForRemoteNotifications()
        APNs.forget()
        Store.turnOff()
        self.removeDelivered { _ in true }
        invoke.resolve()
      }
    }
    guard FirebaseApp.app() != nil else { finish(); return }
    let m = Messaging.messaging()
    m.isAutoInitEnabled = false
    m.deleteToken { _ in
      Installations.installations().delete { _ in finish() }
    }
  }

  @objc public func keys(_ invoke: Invoke) {
    guard let args = try? invoke.parseArgs(KeysArgs.self),
          args.slot.range(of: "^[A-Za-z0-9+/=]{8,64}$", options: .regularExpression) != nil else {
      invoke.reject("error: bad slot")
      return
    }
    guard Store.isOn else { invoke.reject("off"); return }
    invoke.resolve()   // nothing to keep on iOS: see the header
  }

  @objc public func log(_ invoke: Invoke) {
    invoke.resolve(["lines": Store.drainDiag()])
  }

  @objc public func rings(_ invoke: Invoke) {
    UNUserNotificationCenter.current().getDeliveredNotifications { delivered in
      let now = nowMs()
      var all = Store.kept(now: now)
      for n in delivered {
        guard let r = ringNote(n.request.content.userInfo) else { continue }
        let at = Int64(n.date.timeIntervalSince1970 * 1000)
        if all[r.id] == nil && now - at <= Store.recentMs { all[r.id] = (r.note, at) }
      }
      let list = all.map { ["id": $0.key, "note": $0.value.0, "at": NSNumber(value: $0.value.1)] as JSObject }
        .sorted { (($0["at"] as? NSNumber)?.int64Value ?? 0) < (($1["at"] as? NSNumber)?.int64Value ?? 0) }
      invoke.resolve(["rings": Array(list.suffix(Store.recentMax))])
    }
  }

  @objc public func forget(_ invoke: Invoke) {
    let ids = Set((try? invoke.parseArgs(ForgetArgs.self))?.ids ?? [])
    var kept = Store.kept(now: nowMs())
    for id in ids { kept.removeValue(forKey: id) }
    Store.save(kept)
    removeDelivered { ids.contains($0) }
    invoke.resolve()
  }

  /// Take rings out of Notification Centre, those whose note id passes `which`.
  private func removeDelivered(_ which: @escaping (String) -> Bool) {
    let centre = UNUserNotificationCenter.current()
    centre.getDeliveredNotifications { delivered in
      let gone = delivered.compactMap { n -> String? in
        guard let r = ringNote(n.request.content.userInfo), which(r.id) else { return nil }
        return n.request.identifier
      }
      if !gone.isEmpty { centre.removeDeliveredNotifications(withIdentifiers: gone) }
    }
  }

  fileprivate func keep(_ payload: [AnyHashable: Any], at: Date, _ how: String) {
    guard let r = ringNote(payload) else { return }
    var kept = Store.kept(now: nowMs())
    kept[r.id] = (r.note, Int64(at.timeIntervalSince1970 * 1000))
    Store.save(kept)
    Store.diag("push: " + how)
  }
}

extension RingPlugin: MessagingDelegate {
  /// A new FCM token (first issue or rotation). The page reads it with `status`
  /// at its next start and re-grants (SPEC 7.6, renewal); the diary notes it.
  func messaging(_ messaging: Messaging, didReceiveRegistrationToken fcmToken: String?) {
    if let t = fcmToken, !t.isEmpty { Store.diag("token: issued or refreshed") }
  }
}

extension RingPlugin: UNUserNotificationCenterDelegate {
  /// A ring while the app is in front: shown as everywhere else, and kept for "who rang".
  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                              withCompletionHandler handler: @escaping (UNNotificationPresentationOptions) -> Void) {
    if ringNote(notification.request.content.userInfo) != nil {
      keep(notification.request.content.userInfo, at: notification.date, "shown, app in front")
      handler([.banner, .list, .sound])
      return
    }
    if let p = previous, p.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))) {
      p.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: handler)
    } else {
      handler([])
    }
  }

  /// The person tapped a ring: it leaves Notification Centre, so it is kept here.
  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler handler: @escaping () -> Void) {
    if ringNote(response.notification.request.content.userInfo) != nil {
      keep(response.notification.request.content.userInfo, at: response.notification.date, "tapped")
      handler()
      return
    }
    if let p = previous, p.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))) {
      p.userNotificationCenter?(center, didReceive: response, withCompletionHandler: handler)
    } else {
      handler()
    }
  }
}

/// What iOS answered to registerForRemoteNotifications, seen here instead of
/// through Firebase's proxy (trap 1 in the header): the plugin adds itself to
/// the app delegate's two callbacks, calling whatever was there before.
private enum APNs {
  static var token: Data?
  static var error: String?
  private static var hooked = false

  static func hook() {
    guard !hooked, let delegate = UIApplication.shared.delegate, let cls = object_getClass(delegate) else {
      if !hooked { Store.diag("start: no app delegate to take the APNs token from") }
      return
    }
    hooked = true
    typealias Registered = @convention(c) (AnyObject, Selector, UIApplication, Data) -> Void
    let ok = NSSelectorFromString("application:didRegisterForRemoteNotificationsWithDeviceToken:")
    let okBefore = class_getInstanceMethod(cls, ok).map { method_getImplementation($0) }
    let okBlock: @convention(block) (AnyObject, UIApplication, Data) -> Void = { this, app, deviceToken in
      registered(deviceToken)
      if let imp = okBefore { unsafeBitCast(imp, to: Registered.self)(this, ok, app, deviceToken) }
    }
    install(cls, ok, imp_implementationWithBlock(okBlock))

    typealias Failed = @convention(c) (AnyObject, Selector, UIApplication, NSError) -> Void
    let bad = NSSelectorFromString("application:didFailToRegisterForRemoteNotificationsWithError:")
    let badBefore = class_getInstanceMethod(cls, bad).map { method_getImplementation($0) }
    let badBlock: @convention(block) (AnyObject, UIApplication, NSError) -> Void = { this, app, err in
      failed(err)
      if let imp = badBefore { unsafeBitCast(imp, to: Failed.self)(this, bad, app, err) }
    }
    install(cls, bad, imp_implementationWithBlock(badBlock))
  }

  /// The delegate class's own method is replaced; one it only inherits, or has
  /// not got, gets an override on the class (both callbacks are `v@:@@`).
  private static func install(_ cls: AnyClass, _ sel: Selector, _ imp: IMP) {
    if !class_addMethod(cls, sel, imp, "v@:@@"), let method = class_getInstanceMethod(cls, sel) {
      method_setImplementation(method, imp)
    }
  }

  private static func registered(_ deviceToken: Data) {
    token = deviceToken
    error = nil
    // Firebase tells sandbox from production by the provisioning profile.
    if FirebaseApp.app() != nil { Messaging.messaging().apnsToken = deviceToken }
    Store.diag("apns: token received")
  }

  private static func failed(_ err: NSError) {
    error = err.localizedDescription
    Store.diag("apns: registration failed: " + err.localizedDescription)
  }

  static func forget() {
    token = nil
    error = nil
  }

  /// Calls `done` on the main queue once there is a token or an error, or at `until`.
  static func wait(until: Date, _ done: @escaping () -> Void) {
    if token != nil || error != nil || Date() >= until { done(); return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { wait(until: until, done) }
  }
}

@_cdecl("init_plugin_onchato_ring")
func initPlugin() -> Plugin {
  return RingPlugin()
}
