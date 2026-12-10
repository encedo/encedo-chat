# ring — the doorbell broker

`POST https://onchato.com/ring { cap, note }` -> one FCM push that makes a phone
say **"Someone is ringing"**. The protocol is `docs/SPEC.md` §7.6, the design and
what each party learns is `WAKE-PLAN.md`.

The broker exists because the app cannot push by itself: FCM authenticates with
the Firebase project's service account, and one inside an app is everybody's.
So the credential lives here, and the service does nothing else:

1. open `cap` with the broker's X25519 key -> the phone's FCM token and expiry;
2. refuse it expired, or too soon: one ring per token per 120 s, `DAILY_CAP` a day;
3. send one FCM message carrying `note` (a data message on Android, a localised
   alert on iOS: `fcm.mjs`).

It does not learn who rings or who is rung, and it writes nothing: rate state is
in memory under a hash of the token, the log has counts only, and nginx keeps no
access log for `/ring` and passes no client address.

| answer | meaning |
|---|---|
| 202 | sent |
| 400 / 413 | malformed / too large |
| 403 | the capability does not open under our key, or it expired |
| 410 | FCM says the token is gone: the phone turned the ring off or revoked |
| 429 | too soon for this phone, or its daily cap |
| 502 | FCM failed; the caller's turn is not used up |

## Running it on the host

It sits next to `fput` (9202) and `feedback` (9201) on the host that serves
`onchato.com`, as its own process and its own system user: those two hold no
secrets, this one holds the FCM credential and the broker key.

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin onchato-ring
sudo install -d -m 0750 -o root -g onchato-ring /etc/onchato-ring
cd /opt/github/encedo-chat/infra/ring
# The broker key: the private half goes straight into the file, never onto the
# screen or into a shell history; the public half is printed by the service at
# start (below) and goes to infra/network.json ring.pub.
node ring.mjs --keygen | sed -n 's/^private.*: *//p' \
  | sudo install -m 0640 -o root -g onchato-ring /dev/stdin /etc/onchato-ring/broker.key
# The FCM credential (see "The service account" below), copied from the
# operator's machine without being read on the way:
#   ssh <host> 'sudo install -m 0640 -o root -g onchato-ring /dev/stdin /etc/onchato-ring/fcm.json' < onchato-fcm-sa.json
sudo cp onchato-ring.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now onchato-ring
journalctl -u onchato-ring -n 5 --no-pager     # "onchato ring on ..., FCM project ..., broker key ..."
```

### The service account

Its own, with one role - never the project's `firebase-adminsdk-...` account,
which Firebase creates by itself with admin rights over the whole project
(Firebase console -> Service accounts -> "Generate new private key" makes a
key for THAT one: do not use it, and leave it without keys).

1. Google Cloud console, the Firebase project -> IAM & Admin -> Service
   accounts -> Create: `onchato-ring`.
2. IAM -> Grant access: that account, the single role **Firebase Cloud
   Messaging API Admin** (`roles/firebasecloudmessaging.admin`).
3. The account -> Keys -> Add key -> JSON. The file is the credential: keep it
   off shared and synced folders; the host's copy is the one that is used.

The service needs nothing else: `fcm.mjs` signs a JWT with the account's RSA
key, trades it at Google's token endpoint for an access token with the
`firebase.messaging` scope (kept until a minute before it expires) and calls
FCM HTTP v1. A check that the credential and the role work, before any phone
exists: a ring with a capability sealed to a made-up token comes back **410**
(Google accepted us and refused the token); a credential or role problem is
**502** and `[fail] fcm 401/403` in the journal.

The startup line prints the broker's public key: it must equal `ring.pub` in the
network profile the apps were built with, or every capability is a 403.

Then the nginx `location = /ring` from `infra/nginx/onchato.com` (with its
`ring_req` zone - a new zone needs a restart, not a reload, and a restart drops
every relay connection on the host for a moment; `infra/nginx/README.md`).

Tests: `impl/test/ring-broker.test.ts` (in `npm test`), over real HTTP with a stub FCM.

**Rotating the broker key** invalidates every capability in every app: phones
re-grant within a renewal period once a build with the new `ring.pub` is out.
Do it only on a suspected leak.
