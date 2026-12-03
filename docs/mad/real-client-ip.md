# Real client IP in signing audit events (MAD fork)

Branch `fix/real-client-ip` (this repo) + branch `sign/real-client-ip` (hetzner repo).
Written 2026-12-03. **Only sign-dev runs this (since 2026-12-04, see Dev rehearsal); prod does not.** The prod cut-over was rehearsed on restored copies on 2026-12-04 and the final compose files are committed (hetzner `sign/cutover-files`); see step 3 and "Prod cut-over rehearsal". Every step below that touches mad1 is a
production change and needs Mike's yes first (dev-then-prod).

## The fault

Every audit event records a Cloudflare edge address instead of the signer's IP, and that
address is printed on the signing certificate. Measured read-only on 2026-12-03 by classifying
`"DocumentAuditLog"."ipAddress"` against Cloudflare's published ranges:

| Instance | Rows with an IP | In Cloudflare ranges |
| --- | --- | --- |
| sign.mad.sg (`sign-db`) | 1097 (588 signer-facing: opened/viewed/field inserted/completed) | 1097 |
| sign.trumps.sg (`sign-trumps-db`) | 710 | 710 |

Cause: Traefik on mad1 does not trust Cloudflare as a forwarder (no
`entryPoints.*.forwardedHeaders.trustedIPs`), so it rewrites `X-Forwarded-For` to its TCP peer,
the Cloudflare edge. Documenso reads `X-Forwarded-For` first
(`packages/lib/universal/get-ip-address.ts`).

## The code change (this branch)

`getIpAddress()` is the only place a client IP is derived. Callers, checked by grep:
`extractRequestMetadata()` (app context, auth routes, API v1, CSC callbacks, logger) and the
rate-limit middleware. So one change covers audit logs, certificates and rate limits.

- New opt-in env `NEXT_PRIVATE_TRUST_CF_CONNECTING_IP`. Only the exact string `true` enables it.
- When enabled, a `CF-Connecting-IP` that parses as a single IPv4 or IPv6 address (zod `.ip()`)
  wins. Missing, empty or malformed (port suffix, list, junk) falls back to the upstream order.
- Unset: behaviour identical to upstream.
- Read at runtime through `env()` (`process.env` on the server; not inlined at build). Checked in
  the built image: `NEXT_PRIVATE_*` names survive as runtime lookups in `build/server`.
- Listed in `turbo.json` `globalEnv`, `process-env.d.ts`, `.env.example` and the self-hosting
  env docs.
- Why not just trust `X-Forwarded-For` from Cloudflare in Traefik: Cloudflare appends to a
  client-supplied `X-Forwarded-For`, so its left-most entry (what Documenso reads) is
  client-controlled. `CF-Connecting-IP` is overwritten by Cloudflare on every request.

Side effect, good: rate limits become per visitor instead of per Cloudflare edge node.

Tests: `packages/lib/universal/get-ip-address.test.ts`, run with
`cd packages/lib && npx vitest run universal/get-ip-address.test.ts`. Results on 2026-12-03
(Node 26, after `npm ci` and `prisma generate`):

- this branch: 17/17 pass (flag unset / `''` / `false` / `1` / `TRUE`; flag on with IPv4,
  compressed and full IPv6; flag on with empty, junk, out-of-range, `ip:port`, a list, injected
  markup; header absent falling back to `X-Forwarded-For` / `X-Real-IP` / throwing);
- the same tests against `mad`'s `get-ip-address.ts`: 3 fail (the three "prefers
  CF-Connecting-IP" cases), 14 pass, as expected: the others pin unchanged behaviour;
- whole `packages/lib` suite: 20 files, 341/341 pass;
- `tsc --noEmit -p packages/lib`: 5 errors, all in untouched files
  (`get-completed-fields-for-document.ts`, `get-active-subscriptions-by-user-id.ts`,
  `find-organisation-invoices.ts`); none in the changed files.

## The trust question: can a client forge CF-Connecting-IP?

What admits traffic to the origin (verified live, read-only, 2026-12-03):

- Host firewall: `DOCKER-USER` returns (accepts) `eth0 tcp dport 443` from anywhere. No
  Cloudflare restriction at the firewall. No authenticated origin pulls in Traefik config.
- Traefik `websecure` applies `default-access@file` to every router: an `ipAllowList` of the 22
  Cloudflare ranges (identical to cloudflare.com/ips-v4 and /ips-v6 on 2026-12-03) **plus**
  `10.10.0.0/24` (WireGuard), `192.168.0.0/16` (home/office LANs) and `127.0.0.0/8`.
  Live `/srv/traefik/{traefik.yml,dynamic/middlewares.yml}` are identical to the repo.
- A direct hit on the origin's public IP with `Host: sign.mad.sg` and a forged
  `CF-Connecting-IP` from a non-Cloudflare internet address returns **403** (probed from the Mac
  over the internet; the access log also shows a non-Cloudflare source refused with 403).

So the public internet cannot forge it, but **any WireGuard or LAN peer can**: those ranges pass
`default-access` without going through Cloudflare, and the esign tooling deliberately uses that
path (`curl -k -H 'Host: sign.mad.sg' https://10.10.0.1/...`). Turning the flag on with today's
Traefik would let such a peer choose the IP on a certificate.

Residual, not closed by this design: another Cloudflare customer can proxy to our origin IP from
Cloudflare's ranges and control what their zone sends. Closing that needs authenticated origin
pulls (mTLS from Cloudflare to Traefik), which is a larger change and is not prepared here.

## The safe arrangement (hetzner branch `sign/real-client-ip`)

- `traefik/dynamic/sign-realip.yml`:
  - middleware `strip-cf-connecting-ip` (headers, empty value removes the header);
  - routers `sign-cf` and `signtrumps-cf`: `Host(...) && (ClientIP(<cf range>) || ...)`,
    priority 10000, to `sign@docker` / `signtrumps@docker`, header untouched.
- `sign/` and `sign-trumps/docker-compose.yml`: the existing Host-only routers get
  `middlewares=strip-cf-connecting-ip@file` and `priority=100`, plus
  `NEXT_PRIVATE_TRUST_CF_CONNECTING_IP: "true"`.
- `sign-dev/docker-compose.yml`: the flag only. sign-dev is vpn-only, never sees Cloudflare, so
  the header is deliberately forgeable there; that is how the code path is tested on dev.

Fail-safe: anything not from a Cloudflare range reaches the Host-only router and loses the
header. If `sign-realip.yml` is missing, Cloudflare traffic falls to that router too and the app
records the edge IP again, never a forged one.

Tested locally against `traefik:v3.6` (same image as mad1) with `traefik/whoami`: rule parses with
no errors; from a non-Cloudflare source the header is removed for both hosts; with the test
source added to the Cloudflare clause the header passes through.

The hetzner branch also carries a separate commit syncing `sign-trumps/docker-compose.yml` to the
file actually live on mad1 (`sign.trumps.sg`, public). Repo main still had the pre-launch
`docsign.trumps.sg` + vpn-only version; deploying that would take the live instance internal-only.

## Blocker to decide first: prod does not run this fork

Observed with `docker ps` / `docker inspect` on 2026-12-03:

| Container | Image | Version | Repo digest |
| --- | --- | --- | --- |
| `sign-app` | `documenso/documenso:latest` (upstream) | 2.19.0 | `sha256:a0592ef8edbc8d74e5e236d9c2dffb3fc4f0104a3ea1c52baaae4673799d8d91` |
| `sign-trumps-app` | same digest, pinned | 2.19.0 | same |
| `sign-dev-app` | `ghcr.io/astrocodecat/documenso-mad:b471eed32a8cf29e5ff01c581b116d17c70a1a48` | 2.21.1 | `sha256:796d529d3ebc19d3ab617a94689e016bc68efbe0dfba605f27e5314146244ee1` |

So the fix reaches prod only by moving `sign` and `sign-trumps` onto the fork image. That is also
an upgrade 2.19.0 to 2.21.1 with two additive Prisma migrations, and it drops the Typed-tab patch:
both prod composes overmount `signature-pad-dialog-CdndjNv_.js`, a 2.19.0 chunk that does not
exist in the fork image.

**Resolved 2026-12-04:** the Typed default is on `mad` (`f299fd482`, image digest
`sha256:49f9e5ca…`, see "Typed default on the fork"), and hetzner branch `sign/cutover-files`
(`97c56f9`) holds the final compose files: image pinned by that digest (no more `:latest`), the
chunk mount removed, `NEXT_PRIVATE_INTERNAL_WEBAPP_URL` added to `sign`, sign-up closure, trust
flag and strip labels kept. Their diff against the live files on mad1 is exactly those lines
plus comments, and `docker compose config -q` passes on mad1 against a scratch copy.

## Deploy sequence (each step: do, verify, undo)

Deploys on mad1 are copy-based: `/srv/devgit/sign`, `/srv/devgit/sign-dev`,
`/srv/devgit/sign-trumps` are standalone directories (not git checkouts). Copy from a local
checkout of hetzner branch `sign/cutover-files` (or main once it is merged), never from mad1's
own `/srv/devgit/hetzner`, which need not carry the branch. Before each copy, `cp -p` the live
file to `<file>.bak-<date>-cutover` (steps 1 and 2 below used `-realip`).

### 1. Merge and build the image

```bash
git -C ~/gitdev/documenso checkout mad && git merge --ff-only fix/real-client-ip && git push origin mad
gh run watch -R AstroCodeCat/documenso            # workflow "MAD image", ~builds :<sha> and :mad
docker buildx imagetools inspect ghcr.io/astrocodecat/documenso-mad:<sha>   # note the digest
```

Only pushes to `mad` / `mad-*` build (`.github/workflows/mad-image.yml`); the feature branch does
not. Undo: `git revert` the change on `mad` and push (rebuilds `:mad`). Nothing running changes
until a container is recreated.

### 2. Dev (sign-dev, vpn-only)

```bash
# on mad1, after copying sign-dev/docker-compose.yml from the hetzner branch
cd /srv/devgit/sign-dev
IMAGE_TAG=<sha> docker compose pull app && IMAGE_TAG=<sha> docker compose up -d app
docker exec sign-dev-app printenv NEXT_PRIVATE_TRUST_CF_CONNECTING_IP     # -> true
```

`IMAGE_TAG` normally lives in `/srv/devgit/sign-dev/.env` (currently `b471eed3…`). The shell
override avoids editing `.env`; persisting it there is what `sign-dev/README.md` says, but `.env`
also holds secrets (Golden Rule 5), so decide that deliberately.

Verify (the check must be able to fail):
1. Create a throwaway envelope on dev (`esign` with `ESIGN_CONF` pointing at the dev conf).
2. Open its signing link in Playwright with
   `context = browser.new_context(extra_http_headers={"CF-Connecting-IP": "203.0.113.7"})`
   (a TEST-NET address) and sign.
3. Query the dev DB:

```bash
docker exec sign-dev-db psql -U documenso -d documenso -c \
  "select type, \"ipAddress\", \"createdAt\" from \"DocumentAuditLog\"
   where \"envelopeId\" = '<envelope id>' order by \"createdAt\";"
```

Expect `203.0.113.7` on DOCUMENT_OPENED / DOCUMENT_VIEWED / DOCUMENT_FIELD_INSERTED /
DOCUMENT_RECIPIENT_COMPLETED, and on the certificate page of the sealed PDF. Control: a second
envelope signed without the header shows the WireGuard client address (`10.10.0.x`). With the
old image the first envelope would show `10.10.0.x` too, which is what makes this a real test.

Undo: `docker compose up -d app` with `IMAGE_TAG=b471eed32a8cf29e5ff01c581b116d17c70a1a48`
(digest `sha256:796d529d…`), and restore the compose backup.

### 3. Prod cut-over: corrected order (2026-12-04, after the rehearsal below)

Supersedes the earlier steps 3 to 5 (Traefik, then each instance with a dump to the Mac and hand
edits). Copy only the committed files from hetzner branch `sign/cutover-files` (`97c56f9`, or
main once merged); nothing is edited on mad1. Customer-facing and a network change: Mike's yes
first. Pick a quiet window: check the last hour of `"DocumentAuditLog"` on both instances, since
anyone mid-signing must reload.

**3.1 Traefik file first** (from a checkout of the branch):

```bash
scp traefik/dynamic/sign-realip.yml mad1:/srv/traefik/dynamic/      # watched, hot-reloads
ssh mad1 'docker logs --since 2m traefik 2>&1 | grep -i error'        # expect nothing
curl -sI https://sign.mad.sg/ | head -1; curl -sI https://sign.trumps.sg/ | head -1   # still 302
```

With the old app this changes nothing visible. The labels that reference
`strip-cf-connecting-ip@file` must not go live before this file.

**3.2 Per instance, sign first, then sign-trumps.** On mad1 (`I=sign`, then `I=sign-trumps`):

```bash
cd /srv/devgit/$I
cp -p docker-compose.yml docker-compose.yml.bak-$(date +%Y%m%d)-cutover
docker image inspect --format '{{.Id}}' documenso/documenso@sha256:a0592ef8edbc8d74e5e236d9c2dffb3fc4f0104a3ea1c52baaae4673799d8d91   # undo image is local
docker image inspect --format '{{.Id}}' ghcr.io/astrocodecat/documenso-mad@sha256:49f9e5ca73c3c35d6b3c9bd6693e6fb856b099bb41d814e4cd35e67fbe347aca  # present (sign-dev uses it): no pull in the outage
docker compose stop app                                # ~10 s (the app ignores SIGTERM; compose waits 10 s)
/srv/devgit/hetzner/backup/sign-db-backup.sh           # dumps BOTH DBs, verifies, copies to the NAS; ~15 s
ls /srv/backups/sign/$I/ | sort | tail -1              # note the pre-cut-over dump name for the undo
# from the Mac: scp <branch>/$I/docker-compose.yml mad1:/srv/devgit/$I/docker-compose.yml
docker compose up -d app                               # migrations ~2 s, app ready ~15 s
docker logs sign-app 2>&1 | grep -iE 'migration|error'   # (sign-trumps-app) expect the two migrations below
docker inspect --format '{{.State.Health.Status}} {{.Image}}' sign-app   # healthy sha256:49f9e5ca…
```

`sign-db-backup.sh` on mad1 was byte-identical to `origin/main` on 2026-12-04 (md5 `aef7fb87ad24…`).
It reads the database containers only, so it runs fine with the app stopped. The dump taken
with the app stopped holds every signature up to the switch; nothing lands on the Mac.

**3.3 Verify from outside** (each instance):

1. `https://<host>/signup` answers 302 to `/signin`; `docker exec <app> printenv NEXT_PUBLIC_DISABLE_SIGNUP` is `true`.
2. A signing page opens: a throwaway envelope's link through Cloudflare, and the dialog opens on **Type**.
3. Real IP: on a phone on mobile data open `https://<host>/cdn-cgi/trace`, note `ip=`, sign the
   throwaway envelope on that phone; `"DocumentAuditLog"."ipAddress"` for it must equal that `ip=`
   and not be a Cloudflare range.
4. Forged header over WireGuard is ignored:
   `curl -k -H 'Host: <host>' -H 'CF-Connecting-IP: 203.0.113.9' https://10.10.0.1/sign/<test token>`;
   the audit row shows the WireGuard address, never `203.0.113.9`.
5. The throwaway envelope reaches COMPLETED (seal job; on `sign` this now runs over the loopback
   `NEXT_PRIVATE_INTERNAL_WEBAPP_URL`), and its certificate page still carries the MAD / Trumps logo.

**3.4 Mail jobs, report mode only.** Run both esign notifiers once without `--send` (paths and
flags per `~/.claude/skills/esign/SKILL.md`; the launchd jobs are `sg.mad.esign-notify` and
`sg.trumps.esign-notify`) and compare with a report-mode run taken just before the cut-over.
Expect the same plan (on 2026-12-04 both reported nothing due).

**Expected outage per instance** (from the timed rehearsal): stop ~10 s + backup ~15 s + start
~16 s to ready. Prod's healthcheck runs every 30 s and Traefik routes only a healthy container,
so the first passing probe lands ~30 s after start: **about 1 minute of 404/526 per instance**,
plus however long the copy step takes by hand. The rehearsal used a 5 s interval; with prod's
30 s it is unmeasured but bounded by one interval.

### Undo, per instance

**A. Image swap (the normal undo, rehearsed for both instances):**

```bash
cd /srv/devgit/$I
cp -p docker-compose.yml.bak-<date>-cutover docker-compose.yml
docker compose up -d app        # ~10 s stop + ~30 s to healthy
```

This brings back upstream 2.19.0 with the Typed-tab chunk mount, no trust flag and no strip
label. 🔴 `sign`'s `.bak` names `documenso/documenso:latest`: check first that the local tag is
still `a0592ef8…` (`docker image inspect --format '{{.Id}}' documenso/documenso:latest`), and
never `docker compose pull` before this undo. sign-trumps' `.bak` is pinned by digest. 2.19.0
starts on the migrated schema ("No pending migrations", no errors) and serves sign-in, signing
pages and signed PDFs, so nothing signed after the switch is lost. The two new tables and
`Session.isEmbed` stay behind, unused; a later re-upgrade sees its migrations already applied.

**B. Data restore (last resort only; loses everything signed after the switch):**

```bash
cd /srv/devgit/$I
docker compose stop app
docker exec <db> psql -U documenso -d postgres -c 'DROP DATABASE documenso WITH (FORCE)'
docker exec <db> psql -U documenso -d postgres -c 'CREATE DATABASE documenso OWNER documenso'
docker exec -i <db> pg_restore -U documenso -d documenso --no-owner --exit-on-error \
  < /srv/backups/sign/$I/<pre-cut-over dump>
cp -p docker-compose.yml.bak-<date>-cutover docker-compose.yml && docker compose up -d app
```

(`<db>` = `sign-db` / `sign-trumps-db`.) 🔴 **Not `pg_restore --clean`.** Rehearsed on the migrated
`sign` copy it exits 1 with 7 errors: the new `EmbedSignature` table's foreign key stops
`"Organisation"` and its type being dropped, so that table keeps its post-switch rows and the
new table survives. Drop and recreate the database instead (rehearsed: rc 0 in ~3 s, 164
migrations, the old image then serves every probe).

**Traefik:** `ssh mad1 rm /srv/traefik/dynamic/sign-realip.yml`, only after BOTH instances are
back on their `.bak` compose (the new labels reference its middleware).

## Prod cut-over rehearsal 2026-12-04 (throwaway copies on mad1)

Nothing live was touched: `sign-app`, `sign-db`, `sign-trumps-app`, `sign-trumps-db` and Traefik
were only read (`docker inspect` with named fields, the compose files, env NAMES). No email
could leave: each copy ran on its own `docker network create --internal rehearse-<instance>`
(no published ports, no Traefik network or labels; an egress probe to `https://1.1.1.1` failed
with curl rc 7), and prod has no SMTP configured. Secrets went from the live `.env` into the
containers by compose interpolation (`--env-file /srv/devgit/<instance>/.env`) and were never
printed; signing tokens were read from the throwaway databases into shell variables and only
HTTP status, content type and size were printed.

Method (scripts `gen.py` and `rehearse.sh`, kept in the session scratchpad, not committed):
`postgres:15` restored from the newest dump (`sign-2026-12-03-210154.dump`, 38.5 MB;
`sign-trumps-2026-12-03-210157.dump`, 35.5 MB; `pg_restore` rc 0 in 3 s, no errors, 164
migrations). The app services were generated from the LIVE compose (baseline) and the committed
`sign/cutover-files` compose (target), with only the container name, network and DB host
changed and labels dropped. `NEXT_PUBLIC_WEBAPP_URL` was left as the real host. GETs came from
a `curlimages/curl` container on the private network. The pending token picked is the signer
whose turn it is (no unsigned signer earlier in the order), plus one still waiting its turn.

| Step | sign | sign-trumps |
|---|---|---|
| Restored data (DOCUMENT envelopes) | 8 PENDING, 25 COMPLETED, 8 CANCELLED | 3 PENDING, 7 COMPLETED, 11 CANCELLED |
| Baseline 2.19.0 (`a0592ef8…`), up to healthy | 16.0 s, "No pending migrations" | 15.9 s, same |
| Stop app | 10.3 s | 10.5 s |
| Target fork (`49f9e5ca…`), up to healthy | 16.0 s | 16.0 s |
| Migrations applied by the target | `20260922002212_add_auth_handoff`, `20261019120000_add_embed_signature` (1 step each, finished) | same two |
| Rollback: 2.19.0 on the migrated DB | healthy in 16.5 s, "No pending migrations", 0 error lines | healthy in 16.0 s, same |
| `pg_restore --clean` undo | **rc 1, 7 errors** (see Undo B) | not run |
| Drop + create + restore undo | rc 0, 3.2 s | rc 0, 3.1 s, old image then healthy in 16.0 s |

Health times are to the first passing probe at a 5 s interval (prod uses 30 s). Apps listen
after ~15 s; migrations take about two seconds of that.

GETs, identical on baseline, target and rollback unless shown:

| GET | sign | sign-trumps |
|---|---|---|
| `/signin` | 200 html (27 KB; 29 KB on the fork) | 200 html (same) |
| `/signup` | 302 | 302 |
| `/sign/<pending, next to sign>` | 200 html (~120 KB) | 200 html (~126 KB) |
| `/sign/<pending, waiting turn>` | 302 to `/sign/<token>/waiting` | 200 (that envelope is not in sequential order) |
| `/api/files/token/<completed token>/envelopeItem/<id>/download/signed` | 200 `application/pdf`, starts `%PDF`, 1,096,542 bytes | 200 `application/pdf`, `%PDF`, 1,833,661 bytes |
| `/sign/<completed token>` | 302 | 302 |

Teardown: `docker ps -a | grep -c rehearse` = 0, and no `rehearse` network or volume remains.

Correction found by the rehearsal: an earlier probe picked a pending token by envelope date
alone, landed on the second signer of a two-signer envelope and got 302 `/waiting` from the fork
against 200 from 2.19.0. Picking the same recipient on both images gives the same answer on
both; the difference was the test, not the image.

**Not proven by the rehearsal:**

- Signing and sealing on the fork against a prod copy (no envelope was signed; sealing needs the
  timestamp authorities, which the private network blocks). Proven on sign-dev only.
- Prod's 30 s healthcheck interval, so the outage figure is an estimate bounded by one interval.
- Cloudflare-sourced traffic through `sign-realip.yml` (first exercised in step 3.3).
- `sign-db-backup.sh` under the outage (not run here: it writes to the NAS). Its 2026-12-03 19:50
  run took 14 s for both instances, NAS copies included.
- Startup mutates the database on every start ("Migrating deleted account service account …",
  both images); seen on all runs and harmless on the copies, noted because it is a write.

## Dev rehearsal 2026-12-04

Done on sign-dev only (vpn-only). sign-app, sign-db, sign-trumps-* and Traefik were not touched.
No email left the box: dev has no SMTP env (the mailer falls back to `127.0.0.1:2500`), envelopes were
created with `distributionMethod: NONE` to `@example.invalid` addresses, and the completion-email jobs
failed in the app log with `getaddrinfo ENOTFOUND 127.0.0.1:2500`.

1. **Image.** `mad` fast-forwarded `b471eed32` → `fec62355d` (pure ff, pushed as
   `git push origin fec62355d:mad`). Run `47190132240` ("MAD image") succeeded in about 11 min.
   `ghcr.io/astrocodecat/documenso-mad:fec62355dcbebb1ad5913b735e8653c6fe35493c`, index digest
   `sha256:f7c246d92225606d7a33a05f6db9b8aa3a27a86e71ac9507b4034473265bc738`.
2. **Deploy.** On mad1, `/srv/devgit/sign-dev/.env` and `docker-compose.yml` backed up as
   `*.bak-20261204-realip`. `IMAGE_TAG` in `.env` set to the full sha (only that line changed).
   `NEXT_PRIVATE_TRUST_CF_CONNECTING_IP: "true"` added under `NEXT_PUBLIC_DISABLE_SIGNUP` in the app
   environment. `docker compose pull app && docker compose up -d app` → healthy; "No pending
   migrations" (dev was already on 2.21.1). `docker inspect`: image `sha256:f7c246d9…`,
   `printenv NEXT_PRIVATE_TRUST_CF_CONNECTING_IP` → `true`.
3. **Test.** Two envelopes created through the API with `esign send --no-evidence`
   (`ESIGN_CONF` → a dev conf in a scratch dir, token from 1Password `Documenso Signing Dev`), one
   signer each at `realip-{cf,control}@example.invalid`. Each signed end to end in headless Chromium
   (Playwright, `--host-resolver-rules=MAP sign-dev.mad1.madcats.sg 10.10.0.1`): open link, click the
   signature field, Type tab, Next, Complete, Sign, landed on `/sign/<token>/complete`. The first
   context set `extraHTTPHeaders: {"CF-Connecting-IP": "203.0.113.7"}` on every request; the control
   set none. The Mac reaches 10.10.0.1 through the home router's WireGuard peer, so the real source
   seen by Traefik is `10.10.0.2` (the same address as all 224 earlier dev audit rows).

   `"DocumentAuditLog"` on `sign-dev-db`, read-only, per envelope and IP:

   | Envelope | Title | ipAddress | Rows | Event types |
   | --- | --- | --- | --- | --- |
   | `envelope_bwkrwvscrikwwlea` | DEV realip test cf 2026-12-04 | `203.0.113.7` | 6 | OPENED, VIEWED ×2, FIELD_INSERTED, RECIPIENT_COMPLETED, DOCUMENT_COMPLETED |
   | | | `10.10.0.2` | 3 | CREATED, FIELD_CREATED, SENT (API calls from the Mac, no header) |
   | | | null | 1 | FIELDS_AUTO_INSERTED (system) |
   | `envelope_xfzvtkzuilreyvth` | DEV realip test control 2026-12-04 | `10.10.0.2` | 8 | every event incl. OPENED, VIEWED, FIELD_INSERTED, RECIPIENT_COMPLETED, DOCUMENT_COMPLETED |
   | | | null | 1 | FIELDS_AUTO_INSERTED (system) |

   No row on either envelope carries a Cloudflare address. The sealed PDF's certificate page agrees:
   `pdftotext` shows `203.0.113.7` (7×) for the header envelope and only `10.10.0.2` for the control.
4. **Sealing.** Both envelopes reached `COMPLETED` within seconds of signing on the new image
   (`completedAt` 2026-12-03 20:10:23 and 20:10:48 UTC), and the downloaded PDFs are the sealed copies.
5. **Left running.** sign-dev stays on `fec62355d` with the flag on.
   **Undo:** on mad1, `cd /srv/devgit/sign-dev && cp -p .env.bak-20261204-realip .env &&
   cp -p docker-compose.yml.bak-20261204-realip docker-compose.yml && docker compose up -d app`
   (back to `b471eed3…`, digest `sha256:796d529d…`, no flag). Reverting `mad` itself:
   `git revert fec62355d` on `mad` and push (rebuilds `:mad`; nothing running changes until recreated).

Not proven by this rehearsal: the prod half. Prod still runs upstream 2.19.0, the Traefik
`sign-realip.yml` strip/route split is untested on mad1, and Cloudflare-sourced traffic (a real
`CF-Connecting-IP` set by the edge) was not exercised, since dev is not behind Cloudflare.
Playwright note: the worktree's own Playwright 1.56.1 (Chromium 1194) crashes at launch on this
macOS; the run used `~/gitdev/docview/node_modules/playwright` (Chromium 1234), never the shared Canary.

## Not done

- Authenticated origin pulls (closes the "another Cloudflare tenant" residual).
- Existing 1807 rows keep the edge address; there is no way to recover the real IP for them.

## Typed default on the fork, dev 2026-12-04

Mike's decision (Telegram 5712, 25 Nov): keep typed, draw and upload as signature methods,
with **typed as the default tab**. Prod (upstream 2.19.0) does this with a patched chunk,
`hetzner/sign/patches/signature-pad-dialog-CdndjNv_.js`, mounted into the container. The fork
now does it in source, so moving prod onto this image lets that mount go.

- **Commit:** `f299fd482` on `mad` (fast-forward on `fec62355d`), touching only
  `packages/ui/primitives/signature-pad/signature-pad.tsx`. The opening tab, when nothing is
  signed yet, is now text before draw. The tab list renders Type, Draw, Upload. Re-opening a
  field that already holds a signature still lands on that signature's tab (unchanged first
  pass). `tsc --noEmit -p packages/ui` passed.
- **Why the component and not a setting:** every signer path (sign link, envelope signer,
  direct template, embed v0/v1, multisign) reaches `SignaturePad` / `SignaturePadDialog` with
  only three on/off flags (`typed/draw/uploadSignatureEnabled`, from document or template
  meta). Team and organisation settings (`extractTeamSignatureSettings`) only enable or disable
  types. Nothing reads an order or a default, so the only setting that would make typed the
  default is switching draw off, which goes against the decision.
- **Image:** `ghcr.io/astrocodecat/documenso-mad:f299fd482464d04ccc2ed267bfa781192da94bc4`,
  digest `sha256:49f9e5ca73c3c35d6b3c9bd6693e6fb856b099bb41d814e4cd35e67fbe347aca`, built by
  "MAD image" run 47195663594. It carries the real-client-IP change too.
- **Deployed to sign-dev only:** `IMAGE_TAG` set in `/srv/devgit/sign-dev/.env` (backup
  `.env.bak-20261204-typed`, keys unchanged); `NEXT_PRIVATE_TRUST_CF_CONNECTING_IP` and
  `NEXT_PUBLIC_DISABLE_SIGNUP` still read `true` (they live in the compose file).
  Prod containers untouched.
- **Control (old image `fec62355d`), so the check can fail:** envelope
  `envelope_emuefwwbftvtfwad`, the signature dialog opened on **Draw** (tabs Draw, Type, Upload).
  Left PENDING on dev.
- **Proof on the new image**, docview's Playwright Chromium, `CF-Connecting-IP: 203.0.113.9`:

  | Viewport | Envelope | Dialog tabs (selected first) | Result |
  |---|---|---|---|
  | 1440×900 | `envelope_eruzludyyyombeyh` | **Type**, Draw, Upload | COMPLETED 20:34:15 UTC |
  | 390×844 mobile | `envelope_meynacfbbywnsbdh` | **Type**, Draw, Upload | COMPLETED 20:35:12 UTC |

  The Type tab opens pre-filled with the recipient's name. The DB holds
  `Signature.typedSignature = 'Dev Typed Tester'` with no image for both, so the typed path was used.
  Audit rows `DOCUMENT_VIEWED`, `OPENED`, `FIELD_INSERTED`, `RECIPIENT_COMPLETED` and `COMPLETED` all carry
  `203.0.113.9`, while the API calls made without the header (`DOCUMENT_CREATED`, `FIELD_CREATED`,
  `DOCUMENT_SENT`) carry the WireGuard client `10.10.0.2`. Both changes are proven together in one image.
- **Undo (dev):** `cd /srv/devgit/sign-dev && cp .env.bak-20261204-typed .env && docker compose up -d app`
  (back to `fec62355d`, digest `sha256:f7c246d9…c738`).
- **Branches:** this note lives on `fix/real-client-ip`. `mad` (`f299fd482`) and this branch each sit
  one commit past `fec62355d` (code there, docs here). It was kept off `mad` because every push to
  `mad` rebuilds the image and would move the branch head off the deployed sha.
- **Not done:** prod. Moving `sign.mad.sg` / `sign.trumps.sg` onto this image (and dropping the
  patched-chunk mount) is the customer-facing step and needs Mike's yes.
