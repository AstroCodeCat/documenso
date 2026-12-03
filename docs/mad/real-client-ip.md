# Real client IP in signing audit events (MAD fork)

Branch `fix/real-client-ip` (this repo) + branch `sign/real-client-ip` (hetzner repo).
Written 2026-12-03. **Only sign-dev runs this (since 2026-12-04, see Dev rehearsal); prod does not.** Every step below that touches mad1 is a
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
an upgrade 2.19.0 to 2.21.1 with Prisma migrations, and it drops the Typed-tab patch: both prod
composes overmount `signature-pad-dialog-CdndjNv_.js`, a 2.19.0 chunk that does not exist in the
fork image. The committed `mad` branch still defaults to Draw; the Typed default exists only as
uncommitted work in the main checkout (`packages/ui/primitives/signature-pad/signature-pad.tsx`).
Land that on `mad` first, or accept Draw as the default.

Also: prod pins `:latest`. A routine `docker compose pull` there could change version
unannounced; pin by digest whatever is decided.

## Deploy sequence (each step: do, verify, undo)

Deploys on mad1 are copy-based: `/srv/devgit/sign`, `/srv/devgit/sign-dev`,
`/srv/devgit/sign-trumps` are standalone directories (not git checkouts), and
`/srv/devgit/hetzner` on mad1 is 124 commits behind origin, so copy from a local checkout of the
merged hetzner branch, not from mad1's checkout. Before each copy, `cp` the live file to
`<file>.bak-<date>-realip`.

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

### 3. Traefik (prod routing: network change, ask first)

```bash
scp traefik/dynamic/sign-realip.yml mad1:/srv/traefik/dynamic/   # watched, hot-reloads
ssh mad1 'docker logs --since 2m traefik 2>&1 | grep -i error'     # expect nothing
```

Nothing new becomes reachable: the new routers match a subset of the same hosts, on the same
entrypoint, behind the same `default-access`. With the old app this step changes nothing visible
(2.19.0 still reads `X-Forwarded-For` first). Verify `https://sign.mad.sg/` and
`https://sign.trumps.sg/` still answer 302, and the direct-origin forged probe still gets 403.
Undo: `ssh mad1 rm /srv/traefik/dynamic/sign-realip.yml` (only after step 4's labels are
removed, or those routers lose their middleware).

### 4. Prod sign.mad.sg (customer-facing, ask first)

```bash
ssh mad1 'docker exec sign-db pg_dump -U documenso -Fc documenso' > sign-pre-realip-<date>.dump
# compose: branch version, plus image -> ghcr.io/astrocodecat/documenso-mad@sha256:<digest>,
# and remove the signature-pad-dialog-CdndjNv_.js mount (2.19.0 only)
cd /srv/devgit/sign && docker compose pull app && docker compose up -d app
docker logs -f sign-app     # migrations, then healthy
```

Verify from outside, as a signer would:
1. On a phone on mobile data, open `https://sign.mad.sg/cdn-cgi/trace` and note `ip=`
   (the address Cloudflare sees).
2. Sign a throwaway envelope on that phone.
3. `"DocumentAuditLog"."ipAddress"` for that envelope must equal that `ip=` and must not be in a
   Cloudflare range.
4. Forge check over WireGuard: request a signing page of a test envelope with
   `curl -k -H 'Host: sign.mad.sg' -H 'CF-Connecting-IP: 203.0.113.9' https://10.10.0.1/sign/<token>`;
   the audit row must show the WireGuard address, never `203.0.113.9`.

Undo: restore `docker-compose.yml.bak-<date>-realip` (image
`documenso/documenso@sha256:a0592ef8edbc8d74e5e236d9c2dffb3fc4f0104a3ea1c52baaae4673799d8d91`,
no flag, no strip label) and `docker compose up -d app`. To undo only the IP behaviour, delete
the env line and recreate. The 2.21.1 migrations are forward-only: if 2.19.0 will not start on
the migrated database, the full undo is `pg_restore --clean` of the dump, which loses anything
signed after the switch.

### 5. Prod sign.trumps.sg

Same as step 4 with `sign-trumps-db` / `/srv/devgit/sign-trumps` / host `sign.trumps.sg`. Same
undo digest (`a0592ef8…`). Its compose also carries the Typed-tab patch mount to remove.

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
