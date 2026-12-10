# OPERATOR-RING-PLAN — the bell in an operator's network

Status: **proposal, nothing built, nothing decided.** Written 2026-12-10 at the
user's request, as a record of the options; the ring itself is `WAKE-PLAN.md`
and SPEC §7.6.

## Today

An operator's network has no bell, and its signed profile has no field for one.
`lib/activenet.ts` gives a `ring` block to the built-in network only; the app
hides the bell everywhere else and the CLI answers `off` (`docs/OPERATOR.md`).

The reason is who may push to a phone:

- **An FCM token belongs to one Firebase project.** Only a service account of
  that project can send to it. The phone registers with the project named in
  the network profile's `ring.fcm`, and the broker holding that project's
  service account is the only party that can ring it.
- **On iOS, FCM delivers through APNs** with the APNs auth key uploaded to the
  Firebase project. That key belongs to our Apple developer account (team
  `KNVMQ774NU`, bundle `com.onchato.chat`) and is not ours to hand out.

So an operator cannot simply name "their" broker in their profile: on iOS no
other Firebase project can reach our app, and on Android the app would have to
register with a second project.

## Option A — the operator opts in to our broker (recommended)

The operator's signed profile carries an explicit opt-in, e.g.
`"policy": { "ring": "rkv" }`. A boolean-like choice, **not** a URL or a key:
the only broker that can ring our apps is ours, so naming another one would
buy nothing and would let a profile point phones' tokens somewhere else.

With the opt-in, `activenet.ts` gives that network the built-in `ring` block
(our broker `https://onchato.com/ring`, its `ring.pub`, our Firebase client
configuration). Without it, nothing changes: no bell.

What it gives:

- the bell on **Android and iOS** at once, the same code path as the built-in
  network;
- nothing for the operator to install, no Google Cloud account;
- **one FCM token per phone**, even with identities in several networks (the
  device switch is already "the same on every phone and every profile").

What it costs the operator, and must be said where they choose it:

- The ring of their users passes through RKV's server, then Google. The broker
  learns what it learns today (`infra/ring/README.md`): the phone's FCM token
  inside a capability, the time of a ring, the caller's IP at the TLS edge. It
  does not learn who rings whom, or from which network. Messages, nodes and
  the store stay the operator's.
- It is an exception to "everything on your servers": a network that promises
  its users that nothing leaves the operator's infrastructure should not turn
  it on.
- RKV processes the operator's users' FCM tokens: a sentence in the agreement
  with the operator and in the privacy policies (ours names the ring already;
  the operator's would have to name RKV and Google).
- Our broker's limits (one ring per token per 120 s, a daily cap) are shared
  infrastructure; abuse from one network is handled by the existing per-token
  and per-IP limits, not per network.

The app's warning when a person turns the bell on names the path: in an
operator's network it says the ring goes through RKV and Google, not only
Google.

Work, small:

| where | what |
|---|---|
| `lib/netprofile.ts` | parse and validate `policy.ring` (`"rkv"` only; anything else refused) |
| `lib/activenet.ts` | an operator network with the opt-in gets the built-in `ring` block |
| `web/src/app.ts` | the warning names RKV in an operator's network |
| `node/onchato-setup.sh` | one question, default no: "Ring phones through RKV's server? [y/N]", written into the profile; `--access`-style re-run to change it |
| `docs/OPERATOR.md`, SPEC §7.6 | the field, what it exposes, that it is off by default |
| tests | netprofile accepts/refuses the field; activenet maps it; a profile without it still has no bell |

Unchanged: the broker, the wire, the capability format. A refreshed profile
that drops the opt-in turns the bell off at the next refresh, like any other
policy change.

Limits of the option:

- It needs the RKV-built apps (`app.onchato.com`, the store builds), whose
  built-in profile carries the `ring` block. A build made for another network
  (`EC_NETWORK_PROFILE`) has no ring configuration to inherit, so there the
  opt-in does nothing.
- A network that admits devices by list (`policy.access: "allowlist"`) whose
  devices cannot reach `onchato.com` cannot ring either; the broker is not on
  the operator's nodes.

## Option B — the operator's own broker and Firebase project

The operator creates a Firebase project, registers an Android app with the
package `com.onchato.chat` (a package may be registered in several projects),
creates a service account with the FCM role, and runs `infra/ring` on their
host; the setup script asks for the service account file and the client
configuration and writes a full `ring` block into the profile.

Why it is not recommended:

- **Android only.** Without our APNs key the operator's Firebase project
  cannot deliver to the iOS app; an iPhone in that network would have no bell.
- **The app would hold one token per network.** Today a phone has one FCM
  token from one project; this needs a Firebase app per network on Android
  (native changes in the `onchato-ring` plugin), per-network tokens and
  grants, and the device switch per network.
- The operator walks the whole Google Cloud path (project, service account,
  role, key), and owns the credential and its rotation.

It is the option for an operator who wants full independence from RKV and
accepts no bell on iPhones. Worth building only when one asks for it.

## Option C — the operator's broker forwarding to ours

Rejected on sight: it adds a hop that learns the same things and still depends
on RKV's credential. It hides the dependency instead of removing it.

## Open questions

- Whether RKV offers option A to every operator or by agreement only (a
  per-network allow-list at the broker would need the network id in the
  capability - a wire change, cryptographer's review).
- Whether the ring warning should name the operator's network too, so a person
  with identities in two networks sees which one asked for the bell.
