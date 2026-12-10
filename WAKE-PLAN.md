# WAKE-PLAN — a doorbell: ringing a contact who allowed it (push)

Status: **plan, nothing built.** Agreed in outline with the user on 2026-12-09.
It changes a stated principle (`docs/ARCHITECTURE.md`: "no push notifications";
`MOBILE-PLAN.md`: "FCM rejected as designed"), so stage 0 below is a decision in
the docs before any code, and the wire part goes to the cryptographer.

Decisions taken (the user, 2026-12-09):

- The ring is **manual**, and it shows **"Someone is ringing"** and nothing else.
- **Google FCM on both platforms** (on iOS, FCM delivers through APNs).
- **FCM is off by default.** The person turns it on in Settings after a warning
  about what it exposes, and can turn it off again at any time.
- **The desktop app can ring, and cannot be rung.** A deliberate decision: no push on desktop.
- A capability lives **7 days**.
- **Who rang is shown inside the app, never on the notification** (the user,
  2026-12-10): the phone keeps each shown ring's note for 24 h; once a profile is
  open, the note opens under one contact's ring key and their conversation says
  so. The lock screen still says only "Someone is ringing" (SPEC 7.6, Who rang).

## Why

The product is synchronous: a message crosses only when both sides are online.
Phones break that:

- **Android** kills background processes quickly, foreground service or not
  (OEM battery managers especially).
- **iOS** has no equivalent of a foreground service. A backgrounded app is
  suspended within seconds.

So "your contact is offline" is the normal state on a phone, and nothing can
bring the other side back.

## What it is, and what it is not

**A doorbell, not a mailbox.** The caller presses a bell in the conversation.
The other phone shows **"Someone is ringing"** and nothing else: no name, no
message, no hint of which contact or which profile. The person opens the app
(or brings it to the front), signs in if needed, and the conversation happens
the usual way, synchronously. The network keeps storing nothing.

- **Manual only.** Ringing is the bell button, pressed by a person. Sending a
  message never rings by itself.
- **Two switches, both owned by the person being rung**: the device-wide one
  (FCM on, after the warning), and per contact ("let A ring me"). Without
  both, A has no bell. Both off by default.
- **The same on every phone and every profile.** The notification does not
  depend on which profile is signed in, or whether any is.
- **Desktop rings, is never rung.** The bell works from every client, the
  CLI included; only phones can receive.

Naming: the UI calls it the bell; the protocol calls it **ring** (`ring-grant`,
`/ring`). "Knock" is already taken by the invite knocks (`lib/knock.ts`,
`lib/inbox.ts`, SPEC), and the two must not be confused in code or in the spec.

## Turning it on, turning it off (the device switch)

Settings -> "Bell (Google FCM)", **off by default**.

- **While off, the app talks to Google not at all.** Firebase auto-init is
  disabled in the build (`firebase_messaging_auto_init_enabled=false` in the
  Android manifest, `FirebaseMessagingAutoInitEnabled = NO` in Info.plist), no
  Analytics, so no Firebase Installation ID and no token exist until the
  person turns it on. This must be verified on a device (network capture), not assumed.
- **Turning it on** shows the warning first (text below). Only after "Turn on"
  does the app initialise Firebase and fetch a token. Only then does the
  per-contact switch appear in contacts.
- **Turning it off** (any time, and on sign-out of the last profile that used it):
  1. `deleteToken()`: the token dies at Google, so every capability ever handed
     out stops working at once (the broker gets `UNREGISTERED`), on both platforms;
  2. all ring keys on the device are wiped;
  3. `ring-revoke` goes to every contact that held a grant, when its 1:1 is up
     (courtesy: their bell disappears);
  4. renewals stop. Firebase stays dormant until turned on again.

The warning (to translate; PL is the source):

> **Bell through Google (FCM)**
> When you turn this on, Google can see that this phone uses onchato and when
> somebody rings you. On an iPhone, Apple sees it too. Neither of them learns
> who rings, nor anything you write: the bell carries no content, and the
> notification says only "Someone is ringing".
> Only people you allow, one by one, can ring you. You can turn it off at any
> time, and then nobody can.
> [Turn on] [Not now]

## The parties

| party | holds | learns |
|---|---|---|
| B (rung) | its FCM token, one ring key per consenting contact (keys only) | that one of the people it allowed is ringing, not which one |
| A (caller) | a sealed capability from B, its ring key | nothing about B's device: the capability is opaque to A |
| Broker | the FCM service account, an X25519 key pair | an FCM token, a time, the caller's IP at the TLS edge (as `/f` sees it). Not who rings, not who is rung. Keeps nothing on disk. |
| Google (FCM) | the push infrastructure, and for iOS our APNs key (uploaded to Firebase) | that this onchato installation got a push at time T, on both platforms |
| Apple (APNs, iOS only) | delivery to the iPhone | that this app got a push at time T |
| Relay | unchanged | unchanged |
| HEM | nothing | nothing: no device call anywhere in this design |

### Why a broker at all

The app cannot send a push to Google itself: FCM (HTTP v1) authenticates with
a service account of the Firebase project; the legacy server keys were shut
down in 2024. A service account inside the app is extractable, and with it
anyone can push to every onchato installation. So the credential sits on the
broker, and the broker does nothing else: open the capability, check its
expiry and the rate, forward, forget.

With FCM on both platforms the broker has **one** upstream and one credential.
The APNs `.p8` key is uploaded to the Firebase project instead; restrict it to
the bundle id if the developer portal offers it, because an unrestricted team
key can push to every app of the team (KNVMQ774NU).

## The capability (the token is sealed to the broker)

The FCM token is stable until deleted. Handed out as it is, it would let two
contacts confirm they talk to the same phone, and link two identities kept on
one phone. So B never gives out the token, only a capability sealed to the
broker's public key:

```
cap = seal(broker_pub, { v:1, token, exp, nonce })
```

- `seal` = ephemeral X25519 + HKDF-SHA256 + AEAD, a fresh ephemeral per seal.
  Every contact gets its own seal, so two contacts' capabilities are unrelated bytes.
- `exp` (7 days) is inside the seal: A cannot extend it, and the broker refuses
  an expired capability.
- Labels follow the protocol convention (`onchato-ring-...`), KAT vectors in `docs/kat/`.

With the capability, B gives A a random 32-byte **ring key** `rk_A`. It does not
tell B who rings. It only lets B's phone tell a live grant from a revoked one,
an old replay or noise.

## Flows

### 1. Consent (B allows A)

1. The device switch is on (above). B, in A's contact: "Let A ring me".
2. B creates `rk_A`, seals `cap_A` over its FCM token, adds `rk_A` to the device's **ring keys** (below).
3. B sends A, over the 1:1 ratchet: `{ t:'ring-grant', cap, rk, exp }`.
4. A's conversation with B now shows the bell.

### 2. Ringing (A presses the bell)

1. A presses the bell. Shown only while A holds an unexpired capability for B.
   The app allows one ring per 2 minutes per contact.
2. `note = AEAD(rk_A, nonce, "onchato-ring-note-v1" || ts)`.
3. A -> broker: `POST /ring { cap, note }` to `onchato.com`, like a file upload to `/f`.
4. Broker: open `cap`, check `exp`, check the rate for this token (in memory:
   at most 1 per 2 min, N per day), send to FCM: a data message carrying `note`
   for Android, an alert with a fixed `loc-key` for iOS.
5. A sees "Rang", or the refusal (expired, too often, the token is gone).

### 3. On B's phone

1. **Android**: try `note` under each ring key on the device, all profiles
   together, tens of AEAD trials. Trial, not an id in the payload: a per-pair id
   would let Google link every ring of one pair. No key opens it, `ts` older
   than 2 minutes, or seen before -> drop it.
   **iOS v1**: no check (below); the alert shows.
2. Show **"Someone is ringing"** in the phone's language. Tapping it opens the
   app or brings it to the front. Nothing else happens: no joining in the
   background, no name, no profile picked.

### 4. Renewal and revocation

- A capability lives **7 days**. While consent stands, B sends a fresh
  `ring-grant` when the 1:1 is up and the capability is past half its life,
  and whenever the FCM token changes.
- **Revoking one contact**: B deletes `rk_A`, stops renewing it and sends
  `ring-revoke` as a courtesy. **The FCM token stays** (the user's call,
  2026-12-10): rotating it would cost every other granted contact their bell
  until their next 1:1. A's capability keeps reaching the phone until `exp`
  (7 days at most); on Android the note opens under no key and nothing is
  shown. On iOS the system shows the alert without asking the app, so there A
  can still ring until `exp` - to be settled when the iOS side is built
  (rotate on iOS only, or the filtering extension). The broker needs no list.
- **Removing a contact** revokes. **Turning the device switch off** revokes everybody (above).

## Ring keys on the device

A ring arrives when no profile may be signed in. To check it, the phone keeps
the ring keys of all its profiles outside the sealed stores:

- **Keys only, no names, no profile tags.** It says "this phone accepts rings
  from N grants", nothing about whom.
- Under a device-bound key (Android Keystore; iOS Keychain), never under a
  profile password. A profile adds and deletes its own keys while signed in.
- It is the one new thing on disk. It goes into `docs/THREAT-MODELS.md`.

## Platforms

### Android

- `firebase-messaging` + `google-services.json` in the APK, auto-init off.
  A phone without Google Play services cannot be rung; the switch says so.
- A **high-priority data message**. A small `FirebaseMessagingService` (native,
  through `src-tauri/android/patch.mjs`, like `OnchatoService.kt`) checks the
  note against the ring keys and posts "Someone is ringing", whose tap opens
  `MainActivity`. No webview involved, so it works the same whether the process
  was alive or killed.
- FCM demotes apps whose high-priority messages end in no visible
  notification. Every valid ring shows one; invalid ones are rare.
- The foreground service stays as "always reachable" mode.

### iOS

- Firebase Messaging SDK (Swift Package) in the XcodeGen project, through
  `src-tauri/ios/patch.mjs`, auto-init off; the APNs key uploaded to Firebase.
- **Alert push**, not a silent one: silent pushes are throttled and are not
  delivered after the app is swiped away. PushKit/VoIP is forbidden to a
  messenger that does not ring through CallKit.
- The alert text is fixed and localised on the phone (`loc-key`, the string
  ships in the app), so the broker sends no words.
- **v1 has no Notification Service Extension**: the text never needs changing.
  What it costs: a replay of a valid note within the broker's limit shows
  again, and a revoked contact can still ring until its capability expires
  (Renewal and revocation, above). Dropping needs an
  extension plus the `com.apple.developer.usernotifications.filtering`
  entitlement - a later stage, if it matters.

### Desktop and CLI

Ring, never rung (decided). No Firebase in the desktop builds.

## The broker

**It is the host we already have** (the user, 2026-12-10): `onchato.com`, the
one that takes the file uploads (`POST /f` -> `infra/fput/`) and the feedback
(`POST /feedback` -> `infra/feedback/`). `POST /ring` joins them there:

- **A sibling service, not a route inside `fput`**: `infra/ring/ring.mjs` on
  `127.0.0.1:9203`, its own systemd unit and user, the same pattern as
  `feedback.mjs` (9201) and `fput.mjs` (9202). `fput` holds no secrets and streams
  128 MB uploads from anybody; `ring` holds the FCM service account and the
  broker's X25519 private key. A bug in one does not hand the other's keys out,
  and each restarts on its own.
- nginx: a `location = /ring` next to `/f` and `/feedback`, with the same CORS
  (the packaged apps send from `tauri://localhost`), a body cap of a few KB, a
  per-IP limit, **no access log**, and no client address passed to the service
  (as `/feedback` already does).
- What it sees is what `/f` already sees: the client's IP at the TLS edge, the
  time. Not routed through the relay node the client happens to use.
- Its X25519 public key and URL go into the network profile, next to `stores`
  and `feedback` (`infra/network.json`: `"ring": { "url": "https://onchato.com/ring",
  "pub": "..." }`). No `ring` entry means the network has no bell and the UI
  does not show it; `check-network-neutral.mjs` keeps the address out of the build.
- Rate state in RAM only: per token, at most 1 per 2 min and N per day. A restart forgets it.
- Credential: the FCM service account JSON on the broker host, `0600`, never in the repo or a CI runner.
- **Operator networks**: the Firebase project is onchato's, because the apps
  are ours. Another operator's network points its profile at our broker or has
  no bell. Our broker sees only sealed capabilities, but third-party networks
  then depend on it.

## Wire (SPEC additions, protocol-meaningful -> the cryptographer)

Over the 1:1 ratchet only:

- `ring-grant { cap, rk, exp }`
- `ring-revoke {}`

Outside the protocol, towards the broker: `POST /ring { cap, note }`.
Groups: not in v1.

## Abuse

- A contact who rings too often: the app's and the broker's limits cap it, and B revokes.
- A stolen capability: works only until `exp` or until B turns the switch off,
  only through the limit, and on Android only while its ring key is on B's phone.
- A flood at `/ring`: a per-IP nginx limit like the ones on `/f`, and a body cap of a few KB.
- A replayed note: `ts` within 2 minutes plus the seen set (Android); the broker's limit (iOS v1).

## Stages

0. **Decision in the docs**: ARCHITECTURE (no push -> opt-in doorbell through
   FCM), RATIONALE (why, and what it costs), THREAT-MODELS (the device switch,
   the ring keys, what Google/Apple/broker see, which profile allows it: off in
   P2/P3), SPEC (the two envelopes, the seal, the note), MOBILE-PLAN (FCM no
   longer "rejected": opt-in). Needs GO, then the cryptographer.
1. **`lib/ring.ts`**: seal/open, note, trial check, KAT vectors, tests
   (positive and negative: an expired cap, a revoked key, a replayed note).
2. **Broker** (`infra/ring/`): open, expiry, rate, the FCM send (Android data,
   iOS alert), tests with a stubbed FCM, a sibling of `fput`/`feedback` on
   `onchato.com` (unit + nginx location), `ring` in `network.json`.
3. **App**: the device switch with the warning, the per-contact switch, the
   bell in the conversation (every client), renewal, revocation (the key, not the token).
4. **Android**: Firebase with auto-init off, the ring keys in the Keystore, the
   messaging service and the notification; a network capture proving the
   switched-off app never reaches Google.
5. **iOS**: the Firebase SDK, the APNs key in Firebase, the localised alert, the
   ring keys in the Keychain; the same capture.
6. **Later**: the iOS extension with filtering, UnifiedPush, groups.

## Open questions

- iOS: the per-contact revocation deletes the key only, which the system's
  alert never consults - rotate the token on iOS only, or the filtering
  extension? Settled when the iOS side is built.
