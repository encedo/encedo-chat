# Deploying a relay node from a clean Ubuntu — step by step

Read top to bottom and type what is in the boxes. At the end you have a relay
node that clients reach at `wss://<host>/relay`, that is meshed with the
existing nodes, and that restarts on its own. **Ubuntu 26.04 LTS** is the
baseline; every step also works on 24.04 and 22.04 (bs1 and bs2 run those).
Budget: about 30 minutes, most of it waiting for `apt`.

Background — what each piece is and why it is shaped this way — lives in
[`README.md`](README.md). This file is only the order of operations.

## 0. Before you touch the machine

**The VM.** 1 vCPU / 1 GB is enough (bs2 is exactly that; sizing in README →
Scaling guidelines). A public IPv4 address. IPv6 is optional. SSH as a user
with `sudo`, or as root — the boxes below use `sudo` and work for both.

**The name.** Nodes are `bsN.onchato.com`. The name is what the node table,
the statistics and the certificate go by; the node's identity is not the name
but the key file the relay makes at its first start (step 4). Decide the name
now and never change it afterwards.

**DNS — an explicit A record, not the wildcard.** `*.onchato.com` is a wildcard
CNAME to `onchato.com` (bs1's box). A name you have not published therefore
already *resolves* — to the wrong machine, which answers with bs1's
certificate. Create `A bsN.onchato.com → <the VM's IPv4>` and, if the VM has
IPv6 and you want clients to use it, `AAAA → <its IPv6>` (the nginx site below
listens on both). Wait until it resolves from the outside:

```bash
dig +short A bs4.onchato.com        # → the VM's address, and NOT 38.109.11.30 (bs1)
```

**The PeerId comes into being with the node.** Every node, ours included
(bs1-bs3 since 2027-01-01), runs on `--key-file`: at its first start the relay
makes 32 random bytes in `/var/lib/onchato/relay/node.key` and the PeerId
follows from them. Step 4 prints it; write it down then, and copy the key off
the machine the same minute — lost, it means a new PeerId and a new node list
release. (Until 2027-01-01 the PeerId was derived from the name, so anyone
could compute the node's key.) The address you will publish in step 9 is:

```
/dns4/<host>/tcp/443/wss/http-path/%2Frelay/p2p/<PeerId>
```

Everything below assumes one shell variable. Set it in every new session:

```bash
HOST=bs4.onchato.com
```

## 1. System and firewall

```bash
sudo apt-get update && sudo apt-get -y upgrade
sudo apt-get install -y ufw curl git jq
sudo hostnamectl set-hostname ${HOST%%.*}        # optional: "bs4" in the prompt and the journal
                                                 # (skip on DigitalOcean: cloud-init restores its own name at every boot)

sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 3478/udp                          # STUN (§4b) — the only UDP door
sudo ufw --force enable
sudo ufw status verbose
```

Four ports and nothing else. The relay itself listens on `127.0.0.1:9001`
(`--bind`, loopback by default since 2026-10-09) and is reached only by nginx
over loopback — and ufw keeps **9001 closed** as a second lock, so clients
notice nothing. 3478/udp is the one
exception to "everything goes through nginx": nginx speaks TCP and STUN is UDP,
so that service faces the world directly (§4b). Do not open it: an
open 9001 is a plain-WS door around every limit nginx enforces. The mesh
between the nodes needs **no port of its own**: since 2026-12-07 every node
dials every other over IPv4 on 443, through that node's nginx, the same door
the clients use. (From 2026-09-24 it ran over IPv6 port 9002, opened only to
the other nodes' addresses; bs1's provider lost its IPv6 gateway on
2026-11-18 and bs1 was an island for 19 days. IPv4 between all the nodes
works.) The relay still listens on 9002, a way back that nobody dials, so
there is nothing to open for it.

## 2. Node.js 22 LTS

From NodeSource, the same package bs1 and bs2 run. The `nodistro` suite is
identical on every Ubuntu release, so there is no codename to get wrong:

```bash
sudo apt-get install -y ca-certificates gnupg
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
  | sudo gpg --dearmor -o /usr/share/keyrings/nodesource.gpg
sudo tee /etc/apt/sources.list.d/nodesource.sources >/dev/null <<EOF
Types: deb
URIs: https://deb.nodesource.com/node_22.x
Suites: nodistro
Components: main
Architectures: $(dpkg --print-architecture)
Signed-By: /usr/share/keyrings/nodesource.gpg
EOF
sudo apt-get update && sudo apt-get install -y nodejs
node -v      # v22.x
npm -v
```

(26.04's own archive ships Node 22 as well — `apt-get install nodejs npm` is
an acceptable alternative there. 24.04 ships 18 and 22.04 ships 12; on those
NodeSource is the only sane path, which is why the guide uses it everywhere.)

## 3. The code

The relay runs from a clone of this repository, the same clone `git pull`
updates later. Root owns it; the service reads it as `www-data`, which the
default permissions allow.

```bash
sudo mkdir -p /opt/github
sudo git clone https://github.com/encedo/encedo-chat.git /opt/github/encedo-chat
cd /opt/github/encedo-chat/relay
sudo npm ci
sudo -u www-data test -r node_modules/libp2p/package.json && echo "www-data can read it"
```

Pin what you deploy: `sudo git -C /opt/github/encedo-chat checkout v0.5.40`
(or the tag you mean) instead of `main`, if you want the node on exactly the
build the clients ship with.

## 4. The service

`relay/onchato-relay.service` is the template every node runs, with the full
set of flags and a table of the existing nodes at the bottom. **Copy it and fill
the `<...>` fields; do not hand-write a shorter `ExecStart`** — a relay started
without `--siblings`, `--local-topics-only`, `--leaf-announce`, `--pick` and the
stats flags comes up, answers, and quietly behaves like a different network
node (carries everybody's topics, tells every client every topic, refuses light
clients, writes no statistics). For a new node:

```bash
cd /opt/github/encedo-chat/relay
V6=$(ip -6 addr show scope global | awk '/inet6/{print $2}' | cut -d/ -f1 | head -1)
PEERS="/dns4/bs1.onchato.com/tcp/443/wss/http-path/%%2Frelay/p2p/12D3KooWLr4b3cuTCXD4XmgFJrpXPp9dPrPdLMppXdtjF4nJoa2K /dns4/bs2.onchato.com/tcp/443/wss/http-path/%%2Frelay/p2p/12D3KooWPgf4ydq2BJzzjxNRRUtobotHZrfmq4pjqqoDT9tKforE /dns4/bs3.onchato.com/tcp/443/wss/http-path/%%2Frelay/p2p/12D3KooWQeM2GkNf4XTm4ZTSjDxTCcJQHcrmmuNVDh7fJqHN8G4v"
SIBLINGS="12D3KooWLr4b3cuTCXD4XmgFJrpXPp9dPrPdLMppXdtjF4nJoa2K,12D3KooWPgf4ydq2BJzzjxNRRUtobotHZrfmq4pjqqoDT9tKforE,12D3KooWQeM2GkNf4XTm4ZTSjDxTCcJQHcrmmuNVDh7fJqHN8G4v"
NODE=${HOST%%.*}; MAXC=400; MAXT=1600          # 1-2 vCPU, measured 2026-09-25; 4+ vCPU: 800 / 3200 until tested
sudo install -d -m 700 -o www-data -g www-data /var/lib/onchato/relay   # the relay makes its key here at first start
# (or simply: infra/bs-setup.sh, which does steps 1-6, 4b-4d and the geoblock from the same
#  template, and prints what step 8 needs on the EXISTING nodes)
sed -E "/^(ExecStart|Description)=/{s|<NODE>|$NODE|g; s|<V6>|$V6|; s|<PEERS>|$PEERS|; s|<SIBLINGS>|$SIBLINGS|; s|<MAX_TOPICS>|$MAXT|; s|<MAX_CONNS>|$MAXC|}" \
    onchato-relay.service | sudo tee /etc/systemd/system/onchato-relay.service >/dev/null
grep -cE '^(ExecStart|Description)=.*<' /etc/systemd/system/onchato-relay.service   # must print 0: nothing left unfilled
sudo install -D -m 644 ../infra/systemd/system.slice.d/onchato-relay.conf /etc/systemd/system/system.slice.d/onchato-relay.conf   # the unit's MemoryMin needs it
sudo systemctl daemon-reload
sudo systemctl enable --now onchato-relay
sudo journalctl -u onchato-relay -n 25 --no-pager
```

The mesh addresses are the nodes' public `/dns4/.../443/wss` ones. In
`ExecStart` they are written `%%2Frelay`, because systemd expands `%`; everywhere
else (a shell, `nodes.json`, a browser) it is `%2F`.

**Read the log before going on.** Six lines matter:

```
Key file: /var/lib/onchato/relay/node.key (new) -> PeerId: 12D3KooW...   <- write it down: steps 7-9 use it
  [ok] /dns4/bs1.onchato.com/tcp/443/wss/http-path/%2Frel...      <- mesh to bs1 is up
  [ok] /dns4/bs2.onchato.com/tcp/443/wss/http-path/%2Frel...      <- mesh to bs2 is up
  [ok] /dns4/bs3.onchato.com/tcp/443/wss/http-path/%2Frel...      <- mesh to bs3 is up
[ok] Relay uruchomiony na porcie 9001 (127.0.0.1)
Tematy: limit 1600 równoczesnych, eviction po 120s ciszy (sweep 30s)
```

`(new)` appears at the first start only; every later start reads the same
file and prints the same PeerId. Copy the key off the machine now, from the
operator's machine: `scp root@$HOST:/var/lib/onchato/relay/node.key
~/keys/onchato-nodes/<node>.node.key`. A PeerId that changes between restarts
means the file is being recreated — fix it before the address is published,
because an address with the wrong id is refused by every client. A `[fail] ... ponawiam` line is retried every 10 s (see Troubleshooting if it
never turns into `[ok]`). Nothing reaches the node from outside yet — that is
the next two steps.

## 4b. STUN

One more service on the same clone, and a small one: it tells a client the
address the outside world sees, which is the single fact WebRTC needs before it
can try a direct connection. Before 2026-09-03 the app asked Google's public
STUN server for it; now it asks the nodes it is already connected to.

```bash
sudo cp /opt/github/encedo-chat/infra/stun/onchato-stun.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now onchato-stun
journalctl -u onchato-stun -n 5 --no-pager
```

Two lines say it worked — `[ok] STUN udp4 0.0.0.0:3478` and `[ok] STUN udp6 [::]:3478`.
The IPv6 one is best-effort: a host without IPv6 logs an error for it and keeps
serving IPv4 (the v4 socket failing, by contrast, exits — that one is not
optional).

From your laptop, before anyone relies on it:

```bash
node impl/net/stun-probe.ts $HOST --bad
```

It prints the public address the node saw you from, then fires the datagrams the
service must IGNORE (a TURN Allocate, a wrong magic cookie, a truncated header)
and fails if any of them is answered. That second half is the one worth running:
a UDP responder that answers more than it must is a reflector somebody else can
aim at a third party.

⚠️ **`ufw allow 3478/udp` (§1) is what makes this reachable.** Everything else on
these machines is behind nginx, so it is easy to assume this is too — it is not,
because nginx does not proxy UDP.

⚠️ **Do this BEFORE §9 (publishing the node).** Clients do not carry a list of
STUN servers; they ask the nodes they dial, on the default port, because running
STUN is part of being a node (`impl/lib/ice.ts`). A node that reaches the
published list without this service answers a client's Binding Request with
nothing, and the client waits out the ICE timeout before falling back.

## 4c. Redis for the statistics

`--stats-redis` writes one hash per 15-minute window (`st:<node>:<window>`,
30-day TTL) to a Redis on the same machine. Without it the relay still runs,
prints the `[stats]` line and says it cannot reach Redis — nothing else.

```bash
sudo apt-get install -y redis-server
sudo sed -i -E 's/^#? *maxmemory .*/maxmemory 64mb/; s/^#? *maxmemory-policy .*/maxmemory-policy volatile-ttl/' /etc/redis/redis.conf
grep -E '^(bind|protected-mode|maxmemory)' /etc/redis/redis.conf   # bind 127.0.0.1 -::1, protected-mode yes, 64mb, volatile-ttl
sudo systemctl restart redis-server && redis-cli ping               # PONG
```

Loopback only, no password, no port in ufw: the relay is its only client, and
`volatile-ttl` evicts the oldest windows first if the 64 MB ever fills.

## 4d. Health push and live numbers

`/health` through nginx proves nginx, TLS and the name — not the relay. The
health probe (`infra/health/`, a systemd timer) checks that `onchato-relay` is
active, listening, and still writing its `[stats]` line, and only then pushes
to Uptime Kuma. Install and the push URL: `infra/health/README.md`
(`bs-setup.sh` installs it, and enables it when given `--push-url`).

`--metrics-port 9003` (in the unit) serves the live numbers on loopback only;
`infra/dash/dash.mjs`, run on the operator's machine, reads them from every
node over SSH and draws them, with the last 24 h from each node's Redis.

## 5. The certificate

nginx's stock default site serves `/var/www/html` on port 80 for any name,
which is all HTTP-01 needs, so the certificate is issued *before* the relay
site exists (the site references the certificate files, and nginx refuses to
load a site whose certificate is missing).

```bash
sudo apt-get install -y nginx certbot
sudo certbot certonly --webroot -w /var/www/html -d $HOST \
  --agree-tos -m you@example.com --no-eff-email \
  --deploy-hook 'systemctl reload nginx'
sudo ls /etc/letsencrypt/live/$HOST/         # fullchain.pem privkey.pem …
systemctl list-timers certbot.timer          # renewal runs twice a day from here on
```

`--deploy-hook` is what makes a renewed certificate actually get *used* —
without it nginx keeps serving the old one until someone reloads it. If
certbot fails with "unauthorized" or a connection error, DNS is the first
suspect: see Troubleshooting.

## 6. nginx

The site is a template in the repo, rendered with the hostname; the per-IP
limit zones it uses are a second file that belongs in `conf.d` (they are
http-level and cannot live in a site):

The site also includes the **sanctions geoblock** (`infra/geoip/README.md`):
its `geo` block, snippet, 451 page and list must be in place BEFORE `nginx -t`,
because the site includes them.

```bash
cd /opt/github/encedo-chat
sudo cp infra/nginx/relay-limits.conf /etc/nginx/conf.d/relay-limits.conf
# TLS 1.3 + HSTS, included by the site (infra/nginx/onchato-tls.conf says why)
sudo install -D -m 644 infra/nginx/onchato-tls.conf  /etc/nginx/snippets/onchato-tls.conf
sudo install -D -m 644 infra/nginx/onchato-hsts.conf /etc/nginx/snippets/onchato-hsts.conf
# geoblock: files, the first list, the weekly timer (bs-setup.sh step 7b does the same)
sudo install -d -m 755 /var/lib/onchato/geoip /var/www/onchato-geo
sudo install -m 644 infra/geoip/unavailable.html /var/www/onchato-geo/__onchato_unavailable.html
[ -f /etc/nginx/onchato-geo-blocked.conf ] || echo '# empty until geoip-update runs' | sudo tee /etc/nginx/onchato-geo-blocked.conf >/dev/null
[ -f /etc/nginx/onchato-abuse-blocked.conf ] || echo '# empty until geoip-update runs' | sudo tee /etc/nginx/onchato-abuse-blocked.conf >/dev/null
sudo install -d -m 700 /etc/onchato   # the abuse list arrives from the operator (onchato-block push)
[ -f /etc/onchato/abuse.list ] || echo '# managed by onchato-block' | sudo install -m 600 /dev/stdin /etc/onchato/abuse.list
sudo install -m 644 infra/nginx/onchato-geo.conf /etc/nginx/conf.d/onchato-geo.conf
sudo install -D -m 644 infra/nginx/onchato-geoblock.conf /etc/nginx/snippets/onchato-geoblock.conf
sudo install -m 644 infra/geoip/onchato-geoip.service infra/geoip/onchato-geoip.timer infra/geoip/onchato-abuse.service infra/geoip/onchato-abuse.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now onchato-geoip.timer onchato-abuse.timer
sudo node infra/geoip/geoip-update.mjs && sudo systemctl restart onchato-stun
sed "s/__HOST__/$HOST/g; s#__HOME__#https://onchato.com#g" infra/nginx/relay-node.conf | sudo tee /etc/nginx/sites-available/$HOST >/dev/null
sudo ln -s /etc/nginx/sites-available/$HOST /etc/nginx/sites-enabled/$HOST
sudo nginx -t && sudo systemctl reload nginx
sudo certbot renew --dry-run --no-random-sleep-on-renew   # proves renewal survives the redirect
```

(`--no-random-sleep-on-renew` matters only when stdin is not a terminal —
over `ssh host 'cmd'` or from a script certbot otherwise sleeps a random 0–8
minutes before it does anything, which looks exactly like a hang.)

`sites-enabled/$HOST` must stay a **symlink** — a copy there is two files, one
edited and one served, and no error anywhere (`infra/nginx/README.md`).

## 7. Does it work from the outside?

From your laptop, in this order — each check proves one more layer:

```bash
HOST=bs4.onchato.com
curl -s https://$HOST/health                  # → "bs4.onchato.com ok"   (DNS + TLS + nginx)
curl -sS -i -N --max-time 3 \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H "Sec-WebSocket-Key: $(head -c16 /dev/urandom | base64)" \
  https://$HOST/relay 2>/dev/null | head -1   # → HTTP/1.1 101 Switching Protocols   (nginx ↔ relay)
```

(`curl` then complains that it cannot speak WebSocket — that is expected; the
`101` is the answer.) Now the real thing, a libp2p node dialling yours, from
the repo checkout on the laptop:

```bash
cd encedo-chat/relay
node relay.mjs --port 9379 --pass laptop \
  --peers /dns4/$HOST/tcp/443/wss/http-path/%2Frelay/p2p/<PeerId from step 4>
# expect:  [ok] /dns4/bs4.onchato.com/tcp/443/wss/http-path/%2Frelay...   then Ctrl+C
```

An `[ok]` means the whole path works: TLS, the `/relay` upgrade, the Noise
handshake, and that the node really holds the PeerId you published. The full
proof — two browsers on two different nodes meeting in a room — is the
harness (`impl/`, needs the dev setup; write the log to a file, never pipe it
through `tail`):

```bash
cd encedo-chat/impl
RELAY_A=/dns4/bs1.onchato.com/tcp/443/wss/http-path/%2Frelay/p2p/12D3KooWLr4b3cuTCXD4XmgFJrpXPp9dPrPdLMppXdtjF4nJoa2K \
RELAY_B=/dns4/$HOST/tcp/443/wss/http-path/%2Frelay/p2p/<PeerId> \
npm run browser-test > browser-test.log 2>&1; tail -3 browser-test.log
```

## 8. The mesh — all-to-all, so the existing nodes change too

Step 4 already meshed the new node: `--peers` makes it dial every other node at
start and re-dial any of them it is not connected to, every 10 s. Since
2026-09-24 the mesh is **all-to-all** — every node also dials the new one — so
that after an outage the link comes back from whichever end wakes first, not
only from the node that happened to be listed as the dialler. On **each
existing node**: add the new node's mesh address to `--peers` and its PeerId to
`--siblings`, restart:

```bash
sudo sed -i 's|--peers |--peers /dns4/<new>.onchato.com/tcp/443/wss/http-path/%%2Frelay/p2p/<NEW_PEERID> |; s|--siblings |--siblings <NEW_PEERID>,|' /etc/systemd/system/onchato-relay.service
sudo systemctl daemon-reload && sudo systemctl restart onchato-relay
```

Then add the row to the table at the bottom of `relay/onchato-relay.service`
in the repo, so the next rebuild knows about it. On the existing nodes you can see it arrive (this is how bs3's
arrival was confirmed on 2026-09-03 — a `[+]` on bs1 and on bs2, no `[-]`):

```bash
ssh bs1.onchato.com 'journalctl -u onchato-relay -n 50 --no-pager | grep "\[+\] 12D3KooWNanm"'
```

One address per peer in `--peers`, always: two addresses for the same PeerId
make libp2p treat the second as a duplicate dial and log noise every 10 s.

## 9. Publishing the node — last, and only once it answers

`infra/nodes.json` is compiled into every client; a node listed there before
it answers costs every fresh client a failed dial at start-up. Only after
step 7 is green:

1. Append `{ "name": "<host>", "addr": "<the multiaddr with the PeerId from step 4>" }` to
   `infra/nodes.json` and bump its `updated` date. Then `cd impl && npm test`:
   `test/nodelist.test.ts` parses the real file and rejects a copy-paste slip
   (an address that is another node's, two entries with one id) — CI runs the
   same and goes red on `main` otherwise.
2. Nothing to publish by hand: `approve-web.mjs` (step 5) adds the tag's list
   to the IPFS store, pinned, and refuses if its CID is not the one the signed
   manifest names (`infra/README.md`, "Republishing the list", has the manual
   command for when the script cannot reach the node). Nothing in the code
   holds that CID: the in-app "load the official list" button asks the signed
   release manifest which CID to fetch (`SPEC.md` §5.6). Run `approve-web`
   right after uploading the manifest - until it has run, the button asks for a
   CID the store does not have yet.
3. Add the node's address to the `--peers` and `--siblings` of every other
   node (step 4 of this file), so the mesh includes it and its load readings
   are believed, and note it in README → "Adding a node" (the precomputed ids
   live there).
4. Version bump + `release:` commit + tag, per the release ritual in the root
   `CLAUDE.md`. The tag ships the list in the web, desktop and Android builds.
5. Sign a manifest naming the new list, from the TAGGED checkout, then approve
   that tag's web build — in this order, on the machine with the YubiKey:

   ```bash
   node scripts/release-manifest.mjs --sign-yubikey --out /tmp/rel   # new nodes CID, NO web entry
   node scripts/release-manifest.mjs --verify /tmp/rel
   scp /tmp/rel/manifest.json /tmp/rel/manifest.sig bs1.onchato.com:/var/lib/onchato/release/
   node scripts/approve-web.mjs --host onchato vX.Y.Z               # puts the web entry back
   ```

   ⚠️ `release-manifest.mjs` builds the manifest from scratch: without
   `--with-web` it has no web entry, so uploading it alone un-approves the
   live web build (the hourly monitor goes PENDING). `approve-web.mjs` refuses
   a tag whose `infra/nodes.json` is not the list the current manifest names,
   which is why the manifest comes first.

Until a build with the new list ships, the node serves only clients that add
its address by hand (the app's Network tab) — which is exactly the right
audience for a node's first days.

## 10. Operating it

**Update** (relay code changed — the tag-driven web deploy never restarts a
relay, and there is no web on this box anyway):

```bash
cd /opt/github/encedo-chat && sudo git pull && cd relay && sudo npm ci
sudo systemctl restart onchato-relay
sudo journalctl -u onchato-relay -n 15 --no-pager      # PeerId unchanged, both [ok] lines, budget line
```

README → "Did it actually take?" is the checklist when the log looks like the
old build. Restart **one node at a time** and give clients a minute between
them; they fail over down the list, but two nodes gone at once is the one
outage the list cannot absorb.

**Look at it:**

```bash
sudo journalctl -u onchato-relay -f                    # [+]/[-] peers, [+topic]/[-topic] rooms
sudo ss -tn state established '( sport = :9001 )' | wc -l   # client connections (via nginx)
curl -s https://$HOST/health
sudo ufw status numbered
sudo certbot certificates
```

**Debugging a live problem — the DUMP.** `DUMP=<dir>` makes the relay write
every observable action (connections with the real client IP from nginx's
`X-Real-IP`, subscriptions, every forwarded frame, reservations) to JSONL.
It is switched on with a systemd drop-in, never by editing the unit, and the
banner line `DUMP ON` is the proof it is running. **Never leave it on a
production node** — the files are precisely the metadata the design promises
not to keep. On/off/reading: [`README.md` → Dump](README.md#dump-debug--audit--dumpdir-never-on-production).

**Roll back:** `sudo git -C /opt/github/encedo-chat checkout v0.5.39 && cd
/opt/github/encedo-chat/relay && sudo npm ci && sudo systemctl restart
onchato-relay`. The PeerId comes from the key file, not the code, so a
rollback is invisible to clients.

**Decommission:** remove the node from `infra/nodes.json` and ship a build
*first*, keep the node up until that build has been out for a while, then
`sudo systemctl disable --now onchato-relay`. Clients with the old list keep
trying it — the failover survives that, but it costs them a dial each start.

## 11. When something is wrong

| symptom | cause → fix |
|---|---|
| `certbot` fails: "unauthorized", or the challenge hits another server | DNS still points at the wildcard (bs1) or has not propagated. `dig +short A $HOST` from outside must show *this* VM. Also: port 80 open in ufw, nginx running, `curl http://$HOST/` answering |
| `nginx -t`: `zero size shared memory zone "relay_conn"` / `unknown limit_conn_zone` | `relay-limits.conf` is not in `/etc/nginx/conf.d/`, or was named without `.conf` |
| `nginx -t`: `limit_conn_zone "relay_conn" is already bound` | the zones are declared twice — only on the web host, whose `onchato.com` config already has them; do not install `relay-limits.conf` there |
| `nginx -t`: cannot load certificate `/etc/letsencrypt/live/<host>/…` | step 5 did not finish, or `HOST` was set differently when the site was rendered — `grep server_name /etc/nginx/sites-enabled/$HOST` |
| `certbot renew --dry-run` prints nothing for minutes, looks hung | not hung: without a terminal on stdin (`ssh host 'cmd'`, a script) certbot sleeps a random 0–8 min first (`Non-interactive renewal: random delay` in `/var/log/letsencrypt/letsencrypt.log`). Wait, or add `--no-random-sleep-on-renew`. A second `certbot` started meanwhile says `Another instance of Certbot is already running` |
| `/health` answers, the `101` check gives `502` | the relay is not listening on 9001: `systemctl status onchato-relay`, `ss -ltnp \| grep 9001` |
| `/health` answers with bs1's certificate or `bs1 ok` | you are talking to bs1 — the wildcard CNAME; see the first row |
| log: the PeerId changes between restarts, `(new)` every time | the key file does not survive: `--key-file` points somewhere else than the directory step 4 made, or www-data cannot keep it — `ls -la /var/lib/onchato/relay`, `systemctl cat onchato-relay` |
| log: `[fail] /dns4/bs1... (...) — ponawiam` forever | the VM cannot reach that node on 443 (`curl -s https://bs1.onchato.com/health`), or that node is down. A wrong PeerId in the address does NOT show here: libp2p 2.2 connects anyway (seen on 2027-01-01, the day the keys changed) and the neighbour is then missing from `--siblings`, so it is served as a client — `conns_mesh` on `127.0.0.1:9003/metrics` lower than the number of other nodes |
| `EACCES` in the log, service restarting | `www-data` cannot read the clone — `sudo chmod -R o+rX /opt/github/encedo-chat` |
| `EADDRINUSE :9001` | a previous relay process still holds the port — `ss -ltnp \| grep 9001`, kill it, restart the unit |
| clients connect but rooms never form | the topic budget, not the network — README → Tunables and "The relay can be healthy and still ignore you" in the root `CLAUDE.md` |
| IPv6 clients time out, IPv4 works | an `AAAA` record exists but the address is not on the VM, or ufw's IPv6 rules are missing (`sudo ufw status` shows `(v6)` rows when `IPV6=yes` in `/etc/default/ufw`) |
| a lot of `[+]`/`[-]` for one peer id | its client is flapping (mobile network) — normal. Many *different* ids from one address hitting `limit_conn` is what the limits are for; nginx logs `limiting connections by zone` in `error.log` |
