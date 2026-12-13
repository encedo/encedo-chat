# HEM usage — what touches the device, and what it costs

Which operations reach the HSM, why, and how much they cost. Two views of the
same thing: **by protocol section** (does §5 need the device? does §7?) and **by
what the user is doing** (signing in, adding a contact, sending a message).

Numbers are measured, from `?debug=1` traces of a real device over the local
network, 2026-08-10 (Firefox, `my.ence.do` at 192.168.7.1, HTTPS with connection
reuse), with `keymgmt:get` accepted by the firmware. Steps added since that
measurement — group recovery from HEM markers (delayed 20 s after sign-in), the
contact-book MAC check, member `GK_pub` markers — cost no extra device calls on
the message path, but the sign-in formula further down predates them. Reproduce
by signing in with `?debug=1` and filtering:

```bash
grep -E '^\[(HEM|§|ec )' log.txt
```

**Firmware 1.3 (client 0.8.0) changed the shape, not yet the numbers.** Every
derivation runs in the device (`ecdhHkdf`: one ECDH, up to eight HKDF
outputs), a contact's topic and Announce key are one call, the key search
returns public keys (with the `pubkey_in_search` policy) so the per-contact
read goes, every search reads all its pages, and sign-in takes list + get +
use:<kid> in one authorisation. The tables below say what is called; the
seconds are the 2026-08-10 measurements and are to be taken again on 1.3
(`?debug=1`).

**The one line to remember:** a message costs **nothing**. Every ratchet step,
every sender key, every reaction and typing notice is client-side. What the
device is for is *establishing* things — identity, rendezvous, a handshake, a
cache key — and every cost below is a setup cost, paid once per session, per
contact, or per group.

---

## 1. Cost of one call

| operation | measured | why |
|---|---|---|
| bare round trip | **~0.6 s** | `getStatus`, `getVersion`, `searchKeys`, `getPubKey` |
| `authorizePassword`, **new** scope | **~2.5 s** | TWO round trips: `GET /api/auth/token` for the challenge, then `POST` with the signed eJWT |
| `authorizePassword`, cached scope | **0** | in-memory, and it says `‹cached›` in the trace |
| `authorizeRemote` (the phone), new scope | **~3.5 s + a person** | broker session, `ext/request`, broker event, poll, `ext/token`; measured 3.5 s with an authenticator that answers at once (onchato-tester + the PHP simulator, 2026-11-12) - a real phone adds the time to look and tap |
| `ecdh` / `ecdhKid` | **~1.5 s** | one round trip plus X25519 on the device |
| `hemCheckin` | **~1.5 s** | three requests, two of them to the broker |

Two properties worth knowing before optimising anything:

- **PBKDF2 runs once per session, not per token.** `authorizePassword(password,
  …)` derives and caches the X25519 key pair; every later call passes `null` and
  reuses it. A 2.5 s token is two round trips, not key derivation.
- **A token lives 5 minutes** (`expSeconds = 300`, purged by the SDK's cache).
  So `‹cached›` holds within a burst of work. A conversation that goes quiet and
  then re-handshakes pays for a fresh token first.
- **With the phone, a token is a PERSON, not a round trip** (`lib/hemauth.ts`).
  There is no derived key to sign a new scope silently, so the session takes
  its scopes in ONE push at sign-in (`keymgmt:list` + `keymgmt:use:<IK>`;
  `keymgmt:get` only on a device without `pubkey_in_search`) and a background
  call never pushes: without a token it fails `hem_reauth`. `imp` / `del` /
  `upd` / `gen` / `use:<GK>` are asked when the person does the thing (adding
  a contact, an admin changing a group). The phone chooses the lifetime; the
  app asks for a renewal from 80 % of it. A member's group record
  (`importPub` on joining) is written only with a token already held.
- **`ecdh(kid, extKid)` is not faster than `ecdh(kid, pub)`** — measured
  1.5–1.7 s against 1.1–2.1 s, the same order. The device dominates; the payload
  does not. Use whichever is natural.

---

## 2. By protocol

### §4 — Identity & keys

| what | calls |
|---|---|
| **register** | `authorizePassword(gen)` + `createKeyPair` + read the new key's public half; with the phone: a `gen` push, then the sign-in push |
| **sign in** | `authorizePassword(list)` + `searchKeys("ETSEIC:self1,")` + read my own public key; with the phone: a token-less `searchKeys("ETSEIC:self1,")` and `searchKeys("EXTAID")` (is a phone paired?), then ONE push for `list` + `use:<IK>` |
| **contact book** | `searchKeysAll("ETSEIC:peer1,<ownerKid>,", returnPubkey)` - one call per 15 contacts; one `getKeyPublicInfo` per contact only on a device without `pubkey_in_search` |
| **add / rename / remove a contact** | a token for the scope (`imp` / `upd` / `del`) + the operation |

On firmware 1.3 with `pubkey_in_search` the key search carries the public
keys, so the per-contact term is the presence watch's one derivation per day.
Without the policy each contact costs one ~0.6 s read (one `keymgmt:get`
token covers all of them).

### §5 — Rendezvous

Every topic and Announce key is a derivation `HKDF(ECDH(IK_me, IK_peer), ctx,
label)` asked of the identity backend (`lib/derive.ts`); on firmware 1.3 the
device runs it (`ecdhHkdf`) and only the outputs come back.

| derivation | device, firmware 1.3 | before 1.3 (client 0.7.x) |
|---|---|---|
| pair topic + Announce MAC key (§5.1, §5.5) | **one** `ecdhHkdf` per contact per day (two items) | two raw `ecdh` per contact per day |
| rotation offset (§5.4) | one `ecdhHkdf` per contact, once (16 bytes asked, 4 used) | one `ecdh`, once |
| self topic + MAC (§5.2/§9.1) | one per day + one for the offset | two per day + one |
| group topic (§5.3) | no — HKDF over `group_secret`, which never leaves the client | no |
| published invite: invite key + decoy seed (§5.8–5.9) | two `ecdhHkdf` per invite per session (self-DH) | two `ecdh` |
| a frame arriving on an inbox topic (§5.8) | **none** — opened with the invite key, a local X25519 | none |
| decoy subscriptions (§5.10) | one `ecdhHkdf` per session (self-DH seed) | one `ecdh` |
| storage names `nk` (§10) | one `ecdhHkdf` per sign-in; once more, raw, to move a pre-0.8.0 identity's records | one `ecdh` per sign-in |

The session memoises the **derived values** of a day per contact (`pairDay` in
`lib/core.ts`), shared by the presence watch, the room and the realignment
after a rotation; the promise is memoised, so callers racing each other share
one device call. No pair secret is cached. Inside the ±30 min rotation guard a
second day is derived; otherwise **the daily rollover costs one call per
contact**, spread over the day by the per-pair instant.

### §6 — EH-2 handshake

**One derivation per handshake** (`ecdhHkdf`, one item), and it is unavoidable:
§6.2 needs the key our IK contributes, `HKDF(DH(IK, peer's ephemeral), salt =
h1)`. Since spec 4.0 it is a derivation, not a raw DH, so a HEM without the
`raw_ecdh_enabled` policy handshakes too. The other DHs use our own
ephemerals, computed locally, and ML-KEM is entirely client-side.

It recurs on every re-handshake — §7.3 forces a fresh session every 4–8 h per
peer — and a re-handshake after a quiet period also pays for a fresh token.

### §7 — Double Ratchet

**Zero.** Root key, chain keys, message keys, the DH ratchet, skipped-key
handling: all client-side, all `crypto.subtle`. A conversation can run for hours
without the device being present at all.

### §8 — Groups

| what | device |
|---|---|
| send / receive a group message | **no** |
| sender key distribution | no — it rides the 1:1 ratchet |
| group topic, epoch rotation | no |
| **per-recipient MAC key `mk_ij`** | one derivation per member **per epoch**, memoised for the session |
| creating a group | `createKeyPair` (GK, returns its public half) + one derivation per member for the roster MAC |
| membership change | `updateKey` (the marker) + one derivation per member of the new epoch (the epoch is the derivation's context, so the device answers it; the raw `ECDH(GK, IK_i)` is not kept) |
| a member's own record | `importPublicKey` of `GK_pub` at joining, `updateKey` on rename, `deleteKey` on leaving |
| reading the device's group list | `searchKeysAll("ETSEIC:chan", returnPubkey)`; one `getKeyPublicInfo` per group only without `pubkey_in_search` |

So a group of five costs four derivations on the first message of a session and
four more on each membership change, nothing per message.

### §10 — Local cache

```
base  = ECDH(IK, emp_pub)                              ← ONE device call per session
k_gid = HKDF(base, "encedo-chat-group-cache-v1", gid)  ← client-side, per group
blob  = iv ‖ AES-256-GCM(k_gid, iv, group state)
```

That one `base` now feeds **three** independent client-side derivations, each
with its own salt — the point being that the NEXT consumer reuses it too,
instead of adding a fourth device call:

| salt | module | protects |
|---|---|---|
| `encedo-chat-group-cache-v1` | `lib/gcache.ts` | group state (AES-GCM) |
| `encedo-chat-pin-cache-v1` | `lib/pincache.ts` | pinned messages (AES-GCM, `info = roomId`) |
| `encedo-chat-contact-book-v1` | `lib/bookmac.ts` | the contact book (HMAC over the stored text, `info = idKey`) |

`emp_pub` is a random X25519 public key sitting in plain sight in
`localStorage`. The private half of IK never leaves the device, so **only the IK
holder can derive `base`** — a stolen laptop yields ciphertext and a public key.
`base` is memoised for the session, so reading the cache at start-up costs one
call and every later write costs none.

Two consequences worth stating: clearing `localStorage` loses `emp_pub` and with
it every cached group (by design — history is not synced), and a **software**
identity derives `base` locally, so its cache opens with no device at all.

---

## 3. By what the user is doing

### Signing in

Measured on a device with one contact and one group — **14 device calls**, and
the wall clock is less than their sum because some overlap.

```
device version              0.68 s     the badge probe
device status               0.58 s     the gate
checkin                     1.62 s
token keymgmt:list          1.65 s     the session's first token
key search ETSEIC:self1,    0.58 s     which identities are on this device
token keymgmt:get           1.66 s     ONE token, every public key from here on
my own public key           0.58 s
key search ETSEIC:peer1,…   0.71 s     the contact book, scoped to this identity
token keymgmt:use:<myIK>    2.35 s     for the ECDHs; the only per-key token left
ecdh (self-topic §9.1)      0.63 s
ecdh (storage names §10)    not measured yet - one more DH with IK's own key, the same shape as the self-topic (since 2026-10-14)
ecdh (cache base §10)       1.25 s
  per contact:  public key 0.6–1.1 s + ecdh (pair secret) 1.25 s
ecdh (EH-2, per conversation opened) 0.62 s
```

Total device time in that trace: **15.3 s**, with one contact and one group —
and the group's marker read is not in it at all, because recovery now runs
twenty seconds after sign-in rather than competing with the room.

As a formula:

(The storage-name derivation of 2026-10-14 adds one device call, expected
around 0.6 s like the self-topic's, to every sign-in below; re-measure on a
device.)

```
sign-in ≈ 12.3 s + 2.4 s × contacts        (today)
        ≈ 11.7 s + 1.3 s × contacts        (if key_search also returned public keys)
```

| contacts | today | before `keymgmt:get` |
|---|---|---|
| 1 | 14.7 s | 16.6 s |
| 5 | 24.2 s | 35.4 s |
| 10 | 36.1 s | 58.9 s |

**The win is in the slope, not the intercept.** One broad token costs 1.66 s and
replaces one 2.5 s token per contact, so with a single contact it saves under a
second; with ten it saves twenty-three. The per-contact term is what matters at
any real size, and it is **serial** — `watchContacts` awaits each contact in
turn.

Reading the device's group list (`ETSEIC:chan`, ~4.2 s with one group) is
**recovery, not the way in**, so it runs twenty seconds after sign-in rather than
competing with the room the user is waiting for.

### While the app is running

| the user… | device calls |
|---|---|
| sends or receives a 1:1 message | **none** |
| has an invite published and gets knocked on — or flooded | **none** per frame; the two derivations per invite were paid when its watch started |
| knocks on somebody else's invite | **none** — sealed to the link's `k` under a fresh ephemeral |
| sends or receives a group message | **none** (after `mk_ij`, once per member per session) |
| reacts, types, goes away, comes back | **none** |
| sends a file | **none** — the content key is random and the bytes are encrypted locally |
| crosses the daily topic rotation | **none** |
| pins or unpins a message | **none** — the pin key comes off the memoised `base` |
| has the contact book MAC-verified at sign-in | **none** — same `base` |
| opens a conversation with a contact | one `ecdhHkdf` for the EH-2 handshake |
| is re-handshaked by §7.3 (every 4–8 h) | one `ecdhHkdf`, plus a token if the last one expired |
| adds a contact | broad `key_search` (the collision precheck) + `imp` token + `importPublicKey`, then the book reloads |
| renames or removes a contact | one token for the scope + the operation |
| creates a group | `createKeyPair` (returns the public half) + one `ecdhHkdf` per member |
| adds or removes a group member | `updateKey` + one `ecdhHkdf` per NEW member |
| joins a group | `importPublicKey` of `GK_pub`, then one derivation (`ecdhHkdf`) per member on first traffic |
| leaves a group | `deleteKey` |
| asks a contact for a key proof (§7.7), or checks the answer | **none** — the check is local (Web Crypto + the compiled-in Encedo CAs) |
| allows a contact's key-proof question | `GET` + `POST /api/system/config/attestation` under the session's `use:<IK kid>` token — never before the person presses "allow" |
| signs out | none |

---

## 4. What changes with the newer firmware

**`key_search` returning public keys** removes the per-contact `getPubKey`
**and** the token that exists only to authorise it — together ~3.2 s per contact
and per group. On the measured trace that is 29% of all device time with a
single contact; with ten it is half a minute.

**`keymgmt:get`** does most of that today, and the firmware accepts it
(confirmed on a device, 2026-08-10): it is KID-independent, so one token reads
every public key instead of one token per key. The client tries it once and
remembers the answer (`pubKeyReader` in `lib/core.ts`), so a device that wanted
the narrow scope would still work.

**HKDF inside the HSM** (the §4.3 target) changes only where the HKDF of §5
and §8 runs; the client already asks for derived values and caches those (§5
above). Messages stay at **zero**; EH-2 keeps its one raw `ecdh`; a contact's
day costs two device calls (one with a batch form of the call), a group rekey
one per member. Caching a pair secret is deliberately **not** done: it is the
secret whose entire security story is that it stays rendezvous-only, and the
newer firmware exists precisely to stop it reaching the client at all.

---

## 5. Rules for anything added later

- **Never call the device on a message path.** If a feature needs the HSM per
  message, the design is wrong — look at how `mk_ij` is memoised instead.
- **Never let a frame from the network choose a device call.** Until 0.7.29 every
  frame on a published invite's (public) topic was a raw `ecdh` with the
  sender's ephemeral, and anyone holding the link decided how many — the
  20/min cap counted knocks shown, not frames opened. Derive a key once and
  open with it locally (§5.8); count before opening, not after.
- **Cache the promise, not the result.** Two callers racing for the same secret
  should share one device call; caching the result only helps the second one.
- **A failure is not an answer.** Every memo here drops its entry when the call
  rejects, or a device that was briefly asleep is remembered as a fact.
- **Scope width follows what is being authorised.** A broad scope for reading
  public keys costs nothing — the material is public. `use:<KID>` for an ECDH,
  and `imp`/`upd`/`del`, stay narrow.
- **Measure before optimising the wrong thing.** `ecdh(kid, extKid)` looked like
  a speed-up and is not; the wins were all in *fewer* calls.
