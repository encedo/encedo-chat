//! The unlock key of a software profile on iOS and macOS: a Keychain item
//! behind Face ID / Touch ID.
//!
//! enroll: 32 random bytes go into a generic-password item of the data
//! protection keychain, `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`
//! (never synced, never in a backup that restores elsewhere, deleted with the
//! device passcode) and an access control of `kSecAccessControlUserPresence`:
//! the system releases the item only after Face ID, Touch ID or - when those
//! fail or are absent at that moment - the device passcode (the user's call
//! P4, 2026-11-09). The item is read straight back, which shows the prompt
//! once and proves the slot opens; the bytes go to the page, which seals the
//! profile under them. The slot keeps only the alias.
//!
//! unlock: the same item, after the same prompt.
//!
//! Not `biometryCurrentSet`: with the passcode allowed as a way in, binding to
//! the enrolled faces or fingers protects nothing (whoever knows the passcode
//! can enrol a face first), so a new face or finger leaves the key alone, as
//! on Windows. Removing the passcode deletes the item; the page then hears
//! "missing".
//!
//! The data protection keychain needs an application identifier the system
//! trusts. iOS always has one (the App Store provisioning profile); on macOS
//! it takes a Developer ID provisioning profile embedded in the bundle and
//! the matching entitlements (desktop.yml). Without them every keychain call
//! answers errSecMissingEntitlement: `status` then reports the unlock as
//! unavailable and the page offers none.
//!
//! Every rejection is a code the page reads (web/src/passkey.ts): cancelled,
//! missing, unavailable, or "error: ...".

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::data::{CFData, CFDataRef};
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::{CFString, CFStringRef};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use serde::Serialize;
use std::ffi::c_void;

type OSStatus = i32;
type CFOptionFlags = usize;

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecClass: CFStringRef;
    static kSecClassGenericPassword: CFStringRef;
    static kSecAttrService: CFStringRef;
    static kSecAttrAccount: CFStringRef;
    static kSecAttrAccessControl: CFStringRef;
    static kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly: CFStringRef;
    static kSecValueData: CFStringRef;
    static kSecReturnData: CFStringRef;
    static kSecMatchLimit: CFStringRef;
    static kSecMatchLimitOne: CFStringRef;
    static kSecUseDataProtectionKeychain: CFStringRef;
    static kSecUseOperationPrompt: CFStringRef;

    fn SecAccessControlCreateWithFlags(
        allocator: *const c_void,
        protection: CFTypeRef,
        flags: CFOptionFlags,
        error: *mut *const c_void,
    ) -> CFTypeRef;
    fn SecItemAdd(attributes: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
    fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
    fn SecItemDelete(query: CFDictionaryRef) -> OSStatus;
    fn SecRandomCopyBytes(rnd: *const c_void, count: usize, bytes: *mut u8) -> i32;
}

// LAContext lives here; linked so that `class!(LAContext)` resolves.
#[link(name = "LocalAuthentication", kind = "framework")]
extern "C" {}

const SERVICE: &str = "onchato-unlock";
const PREFIX: &str = "onchato-unlock-";
/** The status probe's account: an empty item written and deleted at once. */
const PROBE: &str = "onchato-unlock-probe";

const ERR_SEC_SUCCESS: OSStatus = 0;
const ERR_SEC_USER_CANCELED: OSStatus = -128;
const ERR_SEC_AUTH_FAILED: OSStatus = -25293;
const ERR_SEC_ITEM_NOT_FOUND: OSStatus = -25300;
const ERR_SEC_INTERACTION_NOT_ALLOWED: OSStatus = -25308;
const ERR_SEC_MISSING_ENTITLEMENT: OSStatus = -34018;

const K_SEC_ACCESS_CONTROL_USER_PRESENCE: CFOptionFlags = 1 << 0;

/** LAPolicyDeviceOwnerAuthenticationWithBiometrics. */
const LA_POLICY_BIOMETRICS: isize = 1;

#[derive(Serialize)]
pub struct Status {
    available: bool,
    platform: &'static str,
    /** "faceid", "touchid", "opticid", or "" when the device has none set up. */
    biometry: &'static str,
}

#[derive(Serialize)]
pub struct Secret {
    secret: String,
}

/** Random hex from the page; anything else could name a profile or collide with another entry. */
fn account_of(alias: &str) -> Result<String, String> {
    let hex = alias.len() == 32 && alias.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if hex {
        Ok(format!("{PREFIX}{alias}"))
    } else {
        Err("error: bad alias".into())
    }
}

fn code(st: OSStatus) -> String {
    match st {
        ERR_SEC_USER_CANCELED => "cancelled".into(),
        ERR_SEC_ITEM_NOT_FOUND => "missing".into(),
        ERR_SEC_MISSING_ENTITLEMENT => "unavailable".into(),
        ERR_SEC_AUTH_FAILED => "error: authentication failed".into(),
        ERR_SEC_INTERACTION_NOT_ALLOWED => "error: the device is locked".into(),
        other => format!("error: keychain status {other}"),
    }
}

fn key(k: CFStringRef) -> CFString {
    // SAFETY: a constant of the Security framework, valid for the process.
    unsafe { CFString::wrap_under_get_rule(k) }
}

/** The query naming one item: the class, our service, the account, the modern keychain. */
fn base(account: &str) -> Vec<(CFString, CFType)> {
    vec![
        (key(unsafe { kSecClass }), key(unsafe { kSecClassGenericPassword }).as_CFType()),
        (key(unsafe { kSecAttrService }), CFString::new(SERVICE).as_CFType()),
        (key(unsafe { kSecAttrAccount }), CFString::new(account).as_CFType()),
        (key(unsafe { kSecUseDataProtectionKeychain }), CFBoolean::true_value().as_CFType()),
    ]
}

fn dict(pairs: Vec<(CFString, CFType)>) -> CFDictionary<CFString, CFType> {
    CFDictionary::from_CFType_pairs(&pairs)
}

fn delete(account: &str) {
    let q = dict(base(account));
    // SAFETY: a well-formed query dictionary; the status is all we need.
    let _ = unsafe { SecItemDelete(q.as_concrete_TypeRef()) };
}

fn random32() -> Result<[u8; 32], String> {
    let mut b = [0u8; 32];
    // SAFETY: the buffer is 32 bytes long; a null generator is kSecRandomDefault.
    let rc = unsafe { SecRandomCopyBytes(std::ptr::null(), b.len(), b.as_mut_ptr()) };
    if rc == 0 { Ok(b) } else { Err("error: no randomness".into()) }
}

fn add(account: &str, secret: &[u8]) -> Result<(), String> {
    let mut err: *const c_void = std::ptr::null();
    // SAFETY: a constant protection class and a flag; the result is owned (create rule).
    let ac = unsafe {
        SecAccessControlCreateWithFlags(
            std::ptr::null(),
            kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as CFTypeRef,
            K_SEC_ACCESS_CONTROL_USER_PRESENCE,
            &mut err,
        )
    };
    if ac.is_null() {
        if !err.is_null() {
            // SAFETY: an owned CFError we only release.
            unsafe { CFType::wrap_under_create_rule(err as CFTypeRef) };
        }
        // No passcode set: the protection class cannot be had.
        return Err("unavailable".into());
    }
    // SAFETY: `ac` is a SecAccessControl we own.
    let ac = unsafe { CFType::wrap_under_create_rule(ac) };
    let mut q = base(account);
    q.push((key(unsafe { kSecAttrAccessControl }), ac));
    q.push((key(unsafe { kSecValueData }), CFData::from_buffer(secret).as_CFType()));
    let q = dict(q);
    // SAFETY: a well-formed attribute dictionary, no result asked for.
    let st = unsafe { SecItemAdd(q.as_concrete_TypeRef(), std::ptr::null_mut()) };
    if st == ERR_SEC_SUCCESS { Ok(()) } else { Err(code(st)) }
}

/** The item's bytes, after the system verified the person. Prompts. */
fn read(account: &str, reason: &str) -> Result<Vec<u8>, String> {
    let mut q = base(account);
    q.push((key(unsafe { kSecReturnData }), CFBoolean::true_value().as_CFType()));
    q.push((key(unsafe { kSecMatchLimit }), key(unsafe { kSecMatchLimitOne }).as_CFType()));
    if !reason.is_empty() {
        q.push((key(unsafe { kSecUseOperationPrompt }), CFString::new(reason).as_CFType()));
    }
    let q = dict(q);
    let mut out: CFTypeRef = std::ptr::null();
    // SAFETY: a well-formed query; on success `out` is an owned CFData (create rule).
    let st = unsafe { SecItemCopyMatching(q.as_concrete_TypeRef(), &mut out) };
    if st != ERR_SEC_SUCCESS {
        return Err(code(st));
    }
    if out.is_null() {
        return Err("error: empty item".into());
    }
    // SAFETY: kSecReturnData with kSecMatchLimitOne answers one CFData.
    let data = unsafe { CFData::wrap_under_create_rule(out as CFDataRef) };
    Ok(data.bytes().to_vec())
}

/**
 * Whether the keychain lets this app keep an item at all: write an empty item
 * under an account of its own, with no access control (so no prompt), and
 * delete it. A lookup is no test - measured on macOS 2026-12-10, a binary
 * without the entitlement is told "not found" by SecItemCopyMatching and
 * refused (errSecMissingEntitlement) only by SecItemAdd.
 */
fn keychain_usable() -> bool {
    delete(PROBE);
    let mut q = base(PROBE);
    q.push((key(unsafe { kSecValueData }), CFData::from_buffer(&[]).as_CFType()));
    let q = dict(q);
    // SAFETY: a well-formed attribute dictionary, no result asked for.
    let st = unsafe { SecItemAdd(q.as_concrete_TypeRef(), std::ptr::null_mut()) };
    delete(PROBE);
    st == ERR_SEC_SUCCESS
}

/**
 * Face ID, Touch ID or Optic ID, set up and allowed: the unlock is offered
 * only where one is. The passcode stays the fallback inside the prompt, but a
 * passcode alone is no reason to offer a shortcut past the password.
 */
fn biometry() -> &'static str {
    // SAFETY: LAContext is a plain NSObject subclass; `new` gives an owned
    // instance, `canEvaluatePolicy:error:` takes an NSInteger and an optional
    // NSError** (null), `biometryType` is an NSInteger property that is valid
    // after that call.
    unsafe {
        let ctx: Option<Retained<AnyObject>> = msg_send![class!(LAContext), new];
        let Some(ctx) = ctx else { return "" };
        let ok: bool = msg_send![&*ctx, canEvaluatePolicy: LA_POLICY_BIOMETRICS, error: std::ptr::null_mut::<*mut AnyObject>()];
        if !ok {
            return "";
        }
        let t: isize = msg_send![&*ctx, biometryType];
        match t {
            1 => "touchid",
            2 => "faceid",
            4 => "opticid",
            _ => "",
        }
    }
}

const PLATFORM: &str = if cfg!(target_os = "ios") { "ios" } else { "macos" };

/** The keychain blocks its caller while the system prompt is up: never on the async runtime's threads. */
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("error: {e}"))?
}

#[tauri::command(rename_all = "snake_case")]
pub async fn status() -> Result<Status, String> {
    blocking(|| {
        let b = biometry();
        let available = !b.is_empty() && keychain_usable();
        Ok(Status { available, platform: PLATFORM, biometry: b })
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn enroll(alias: String, reason: Option<String>) -> Result<Secret, String> {
    blocking(move || {
        let account = account_of(&alias)?;
        let mut secret = random32()?;
        delete(&account);
        let r = add(&account, &secret).and_then(|_| read(&account, reason.as_deref().unwrap_or("")));
        let out = match r {
            Ok(back) if back.as_slice() == secret.as_slice() => Ok(Secret { secret: B64.encode(secret) }),
            Ok(_) => Err("error: the keychain gave back other bytes".to_string()),
            Err(e) => Err(e),
        };
        secret.fill(0);
        if out.is_err() {
            delete(&account);
        }
        out
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn unlock(alias: String, reason: Option<String>) -> Result<Secret, String> {
    blocking(move || {
        let account = account_of(&alias)?;
        let mut b = read(&account, reason.as_deref().unwrap_or(""))?;
        let out = if b.len() == 32 { Ok(Secret { secret: B64.encode(&b) }) } else { Err("missing".to_string()) };
        b.fill(0);
        out
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn remove(alias: String) -> Result<(), String> {
    blocking(move || {
        let account = account_of(&alias)?;
        delete(&account);
        Ok(())
    })
    .await
}

// Run on a Mac (`cargo test`) and in an iOS simulator (the test binary linked
// with a `__TEXT,__entitlements` section holding keychain-access-groups - the
// simulator reads entitlements from there, not from the signature - and
// spawned with `xcrun simctl spawn`): the host answers without crashing, a
// keychain that refuses this binary is reported as unavailable, and the item
// is written with the protection it claims. The simulator has no Secure
// Enclave and does not ENFORCE that protection (measured 2026-12-10: it reads
// the item without a prompt, and takes a passcode-only class with no passcode
// set), so there the item's attributes are checked; on anything else the read
// without a prompt must be refused.
#[cfg(test)]
mod tests {
    use super::*;

    extern "C" {
        static kSecReturnAttributes: CFStringRef;
        static kSecUseAuthenticationUI: CFStringRef;
        static kSecUseAuthenticationUIFail: CFStringRef;
    }

    /** The item's status, and its attributes as the keychain describes them, when no prompt is allowed. */
    fn look_without_prompt(account: &str, what: CFStringRef) -> (OSStatus, String) {
        let mut q = base(account);
        q.push((key(what), CFBoolean::true_value().as_CFType()));
        q.push((key(unsafe { kSecUseAuthenticationUI }), key(unsafe { kSecUseAuthenticationUIFail }).as_CFType()));
        let q = dict(q);
        let mut out: CFTypeRef = std::ptr::null();
        let st = unsafe { SecItemCopyMatching(q.as_concrete_TypeRef(), &mut out) };
        let desc = if out.is_null() { String::new() } else { format!("{:?}", unsafe { CFType::wrap_under_create_rule(out) }) };
        (st, desc)
    }

    #[test]
    fn the_host_answers_and_a_refusing_keychain_is_unavailable() {
        let b = biometry();
        let k = keychain_usable();
        eprintln!("biometry={b:?} keychain_usable={k}");
        assert!(matches!(b, "" | "touchid" | "faceid" | "opticid"));
        if !k {
            let acc = account_of(&"ab".repeat(16)).unwrap();
            assert_eq!(add(&acc, &[1u8; 32]), Err("unavailable".to_string()));
        }
        assert_eq!(account_of("Lab1"), Err("error: bad alias".to_string()));
    }

    #[test]
    fn the_item_is_this_device_only_and_opens_only_for_the_person() {
        if !keychain_usable() {
            eprintln!("skipped: the keychain refuses this binary");
            return;
        }
        let acc = account_of(&"cd".repeat(16)).unwrap();
        delete(&acc);
        add(&acc, &[7u8; 32]).unwrap();
        let (st, attrs) = look_without_prompt(&acc, unsafe { kSecReturnAttributes });
        let (read_st, _) = look_without_prompt(&acc, unsafe { kSecReturnData });
        delete(&acc);
        let (gone, _) = look_without_prompt(&acc, unsafe { kSecReturnAttributes });
        eprintln!("attributes {st}: {attrs}\nread without a prompt -> {read_st}");
        assert_eq!(st, ERR_SEC_SUCCESS);
        // akpu = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly.
        assert!(attrs.contains("pdmn = akpu"), "protection class");
        assert!(attrs.contains("od(cpo(DeviceOwnerAuthentication))"), "decrypting needs Face ID / Touch ID / passcode");
        assert!(attrs.contains("contents = \"onchato-unlock\""), "service");
        if !cfg!(target_abi = "sim") {
            assert_eq!(read_st, ERR_SEC_INTERACTION_NOT_ALLOWED, "the item opened without the person");
        }
        assert_eq!(gone, ERR_SEC_ITEM_NOT_FOUND, "remove left the item behind");
    }
}
