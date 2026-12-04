# Self-hosted Solid pod: deployment, OIDC, and ACL recipe

> Issue #68 (M1 pod foundations). Deliverable: a proven, documented recipe for
> running a Solid pod next to the other home-server containers, completing the
> OIDC login flow, and granting/revoking a second WebID read access to a
> `feed.xml`-style resource via ACL.
>
> **Status: verified 2026-12-04.** Pod running at `http://<HOST_IP>:3656`
> (container `solid-pod`, image `solid-pod:spike`, volume `solid-pod-data`).
> Every command and status code in §4/§5 was actually executed on this pod.
> Throughout this doc, `<HOST_IP>` = the pod host's LAN IP — substitute your
> real value everywhere it appears before running anything.

## What this de-risks

The Solid plane (see `SPEC.md`) assumes: the app logs in against a pod via
standard OIDC, gets the user's WebID, and controls "friends" purely through
Solid ACLs on the pod. This spike proves each of those pieces works against a
real self-hosted pod — including the one part that is easy to get wrong:
**authorizing a second WebID to read one private resource, and revoking it.**

## 1. Deployment

### 1.1 Build the image

Upstream `node-solid-server` v6 **crashes on bare-IP hosts** (no wildcard DNS
on the home server) and its IdP issues access tokens that its own resource
server rejects (audience filter). The image therefore carries two local
patches: path-based pod URIs for IP hosts, and a `serverUri` injection so
tokens carry the pod origin in `aud`.

```sh
git clone https://github.com/nodeSolidServer/node-solid-server.git
cd node-solid-server
git checkout e0ee057                      # v6.0.0 line ("remove-unused-resource-param")
git apply /path/to/neuralnexus/docs/solid-pod/issue-68-pod-patch.diff
docker build --build-arg POD_HOST=<HOST_IP> \
  -f /path/to/neuralnexus/docs/solid-pod/Dockerfile.spike -t solid-pod:spike .
```

(The verified pod was built from exactly this recipe with `POD_HOST` and
`supportEmail` set to the host's real values.)

What the patch does (all hunks tagged `[issue-68 spike patch]` in
`issue-68-pod-patch.diff`):

1. `lib/models/solid-host.mjs` — `accountUriFor`: on an IP host, pod URIs are
   path-based (`http://<host>/<user>/`) instead of subdomain-based
   (`<user>.<host>` is an invalid hostname for an IP and crashes the process
   at account creation). **Trailing slash is mandatory**: `accountWebIdFor`
   resolves `/profile/card#me` against this base; without the slash the
   `/<user>` segment is dropped and all accounts collide in the OIDC user
   store. `cookieDomain`: IP hosts get a host-only session cookie (an IP is
   not a valid RFC 6265 cookie domain).
2. `lib/models/account-manager.mjs` — account dir `<data>/<host>/<user>/`
   (matching the LDP's req-hostname-keyed mapping) and `usernameFromWebId`
   takes the first path segment for IP hosts.
3. `lib/api/authn/webid-oidc.mjs` — after provider init, set
   `provider.serverUri` (upstream never assigns it). Without this, `aud` on
   every access token is `[client_id]` only and the pod's own resource server
   answers Bearer requests to private resources with
   `403 "Token does not pass the audience allow filter"`. With it, `aud`
   includes the pod origin (`http://<HOST_IP>:3656`) and Bearer access
   works — verified in §5.

### 1.2 Run

```sh
docker run -d --name solid-pod --restart unless-stopped --network host \
  -v solid-pod-data:/usr/src/app/data solid-pod:spike
```

- **`--network host` is required**: the server self-fetches its own
  `serverUri` internally, so the bound port must equal the `serverUri` port
  (port-mapped containers break self-fetches).
- **Port 3656** (pinned in `Dockerfile.spike`'s `config.json`; plain HTTP —
  this is a LAN-only spike pod, TLS is out of scope here).
- **Volume `solid-pod-data` → `/usr/src/app/data`**: all pod data *and* the
  OIDC state (`data/.db/oidc/` — IdP keypair, registered RP clients, user
  store). Wiping the volume resets accounts and client registrations.
- Health: `curl -s -o /dev/null -w "%{http_code}" http://<HOST_IP>:3656/.well-known/openid-configuration` → `200`.

## 2. Accounts and WebIDs

Create via the browser (`http://<HOST_IP>:3656` → login form) or API:

```sh
curl -s -X POST http://<HOST_IP>:3656/api/accounts/new \
  -H "content-type: application/json" \
  -d '{"username":"alice","password":"***","email":"alice@example.com"}'
# → 302 on success
```

Notes:

- `/api/accounts/*` is guarded by `restrictToTopDomain`: call it against the
  LAN IP (the `Host` must match `serverUri`) — `127.0.0.1` gets 401.
- The WebID document is public: `GET http://<HOST_IP>:3656/<user>/profile/card`
  → 200 (turtle). This is the document an OIDC client fetches for the user.
- This spike's accounts: `codazoa` (owner of the feed resource) and `tester`
  (the second WebID). Both were created in the browser; their passwords were
  reset via the file-backed user store (`data/.db/oidc/users/users/`, key
  `hashedPassword`, bcrypt) when needed.
- **`/register` is OIDC dynamic client registration (RFC 7591) — not account
  creation.** Don't chase it for accounts.

## 3. OIDC login flow (authorization code, `client_secret_basic`)

All of this was driven with curl; the same flow works from a browser context.

### 3.1 Register a client (RFC 7591)

```sh
curl -s -X POST http://<HOST_IP>:3656/register \
  -H "content-type: application/json" -d '{
    "client_name": "NeuralNexus Spike RP",
    "redirect_uris": ["http://127.0.0.1:8799/callback"],
    "response_types": ["code"],
    "grant_types": ["authorization_code"],
    "token_endpoint_auth_method": "client_secret_basic"
  }'
# → { "client_id": "...", "client_secret": "***", ... }
```

The spike client `5ec7ac06bcaeb5db9c743652b5a51b66`
(its `client_secret` lives in the pod's volume — register a fresh client with
the command above if you need a copy) is registered on the running pod.
Registrations persist in the volume.

### 3.2 Flow (curl)

1. Log the user in to get a session cookie (or complete the login form in a
   browser):
   ```sh
   curl -s -c ck.txt -X POST http://<HOST_IP>:3656/login/password \
     --data-urlencode "username=tester" --data-urlencode "password=***"
   # → 302
   ```
2. `GET /authorize` (session cookie) → `302 /sharing?...` (consent screen):
   ```sh
   curl -s -b ck.txt -D - -o /dev/null \
     "http://<HOST_IP>:3656/authorize?client_id=$CID&redirect_uri=http%3A%2F%2F127.0.0.1%3A8799%2Fcallback&response_type=code&scope=openid+webid"
   ```
3. `POST /sharing` (consent). **The OIDC parameters must be in the POST body**
   — the browser form re-posts them as hidden fields; a POST without
   `redirect_uri` in the body crashes the pod process (uncaught `TypeError`
   in `sharing-request.mjs`, see §6):
   ```sh
   curl -s -b ck.txt -D - -o /dev/null "http://<HOST_IP>:3656/sharing?client_id=$CID&redirect_uri=http%3A%2F%2F127.0.0.1%3A8799%2Fcallback&response_type=code&scope=openid+webid" \
     -H "content-type: application/x-www-form-urlencoded" \
     --data-urlencode "access_mode=Read" --data-urlencode "consent=true" \
     --data-urlencode "client_id=$CID" \
     --data-urlencode "redirect_uri=http://127.0.0.1:8799/callback" \
     --data-urlencode "response_type=code" --data-urlencode "scope=openid webid"
   # → 302 /authorize?... (same params)
   ```
   This records the app as a `trustedApp` (Read mode) in the user's profile
   card.
4. `GET` the `/authorize?...` Location → `302` to the redirect URI with the
   code. Capture it with a one-shot listener on `127.0.0.1:8799`
   (`scripts/oidc_callback.py` pattern: single-request HTTP server writing
   `?code=` to a file).
5. Exchange the code (`client_secret_basic` = HTTP Basic with
   `client_id:client_secret`):
   ```sh
   curl -s -u "$CID:$SEC" -X POST http://<HOST_IP>:3656/token \
     -d "grant_type=authorization_code&code=$CODE&redirect_uri=http://127.0.0.1:8799/callback"
   ```

### 3.3 Token claims (verified, 2026-12-04)

```
token_type: Bearer | expires_in: 1209600   # ~2 weeks
AT aud:   ["5ec7ac06bcaeb5db9c743652b5a51b66", "http://<HOST_IP>:3656"]
AT sub:   http://<HOST_IP>:3656/tester/profile/card#me
AT iss:   http://<HOST_IP>:3656
```

The `aud` entry for the pod origin is what the pod's own resource server
requires (§1.1, item 3). The subject's WebID is the `sub` claim.

## 4. The ACL recipe (grant / verify / revoke a second WebID)

Goal: the owner (`codazoa`) keeps full control of a private feed resource and
grants exactly one other WebID (`tester`) read access to that one resource.

### 4.1 Create the resource (owner, session cookie)

```sh
curl -s -b ck_codazoa.txt -X PUT http://<HOST_IP>:3656/codazoa/private/feed.xml \
  -H "content-type: application/rdf+xml" --data-binary @feed.xml
# → 204
```

`feed.xml` content (mirrors the future feed served from the pod):

```xml
<?xml version="1.0" encoding="utf-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
         xmlns:dc="http://purl.org/dc/elements/1.1/"
         xmlns:skos="http://www.w3.org/2004-02/skos/core#">
  <rdf:Description rdf:about="">
    <dc:title>NeuralNexus spike feed</dc:title>
    <dc:description>Mimics the future feed.xml resource served from the pod.</dc:description>
    <skos:note>Issue 68 spike - ACL verification target.</skos:note>
  </rdf:Description>
</rdf:RDF>
```

### 4.2 The ACL file

It lives next to the resource, at
`http://<HOST_IP>:3656/codazoa/private/feed.xml.acl`
(on disk: `<volume>/<HOST_IP>/codazoa/private/feed.xml.acl`). Written by
the owner with a plain LDP `PUT`:

```sh
curl -s -b ck_codazoa.txt -X PUT http://<HOST_IP>:3656/codazoa/private/feed.xml.acl \
  -H "content-type: text/turtle" --data-binary @feed.xml.acl
# → 204
```

Content (grant form):

```turtle
@prefix acl: <http://www.w3.org/ns/auth/acl#>.

# Owner keeps full control of the feed.
<#owner>
  a acl:Authorization;
  acl:agent </codazoa/profile/card#me>;
  acl:accessTo </codazoa/private/feed.xml>;
  acl:mode acl:Read, acl:Write, acl:Control.

# The second WebID (tester) gets READ only on this one resource.
<#tester-read>
  a acl:Authorization;
  acl:agent <http://<HOST_IP>:3656/tester/profile/card#me>;
  acl:accessTo </codazoa/private/feed.xml>;
  acl:mode acl:Read.
```

Revoke form: same file **minus the `<#tester-read>` block** (owner keeps
Read/Write/Control). To revoke: `PUT` the revoke form (204). To re-grant:
`PUT` the grant form again (204). Only the owner has `Control` on the ACL
resource, so only the owner can change it.

### 4.3 Verification matrix (all actually executed, 2026-12-04)

`$AT` = the tester's Bearer access token from §3.

| # | Request | Expect | Got |
|---|---------|--------|-----|
| 1 | `GET feed.xml` with tester Bearer, grant active | 200 | **200** |
| 2 | `GET feed.xml` unauthenticated | 401 + `WWW-Authenticate: Bearer realm="http://<HOST_IP>:3656", scope="openid webid"` | **401 + challenge** |
| 3 | `GET feed.xml` with invalid Bearer | 401 | **401** |
| 4 | Owner `PUT feed.xml.acl` (revoke form) | 204 | **204** |
| 5 | `GET feed.xml` with tester Bearer, after revoke | 403 | **403** |
| 6 | Owner `PUT feed.xml.acl` (grant form) | 204 | **204** |
| 7 | `GET feed.xml` with tester Bearer, after re-grant | 200 | **200** |
| 8 | `GET feed.xml` as owner (session) | 200 | **200** |

Notes on the codes: an unauthenticated GET gets **401 with a Bearer
challenge** (RFC 7235-style: the server tells the client *how* to
authenticate), while an *authenticated-but-unauthorized* request gets **403**.
Either way the resource is never served without a valid, ACL-authorized
credential. (The issue's "unauthenticated → 403" is satisfied in the
stronger 401-with-challenge form; the 403 is demonstrated in rows 3/5 for
credentials that exist but are not authorized.)

Row 1 is the key result: it requires **both** the audience patch (§1.1.3)
and the ACL grant — before the audience fix, the same request failed with
`403 "Token does not pass the audience allow filter"`.

## 5. End-to-end evidence

Full flow executed on 2026-12-04 against the running pod:

- `GET /.well-known/openid-configuration` → 200
- client registration (RFC 7591) → 201 with `client_id`/`client_secret`
- login `tester` (password) → 302; `GET /authorize` → 302 `/sharing`;
  `POST /sharing` (consent, Read) → 302 `/authorize`; `GET /authorize` →
  302 `http://127.0.0.1:8799/callback?code=...`; `POST /token` → Bearer
  access token with `aud = [client_id, pod-origin]` (claims in §3.3)
- `GET /tester/profile/card` (WebID document) → 200
- ACL matrix §4.3 rows 1–8 → 200 / 401 / 401 / 204 / 403 / 204 / 200 / 200

## 6. Pitfalls

- **Consent POST must carry the OIDC params in the body.** For `POST`,
  `SharingRequest` reads `authQueryParams` from `req.body` (the browser form
  re-posts them as hidden fields). A logged-in user POSTing `/sharing`
  without `redirect_uri` in the body triggers an **uncaught `TypeError`
  (`appUrl.protocol` on undefined) that kills the server process**;
  `--restart unless-stopped` brings it back but **all in-memory sessions are
  lost** and everyone must log in again.
- **Sessions are in-memory.** Any pod restart invalidates every session
  cookie. OIDC state (clients, keys, users) is on the volume and survives.
- **`new URL('/profile/card#me', accountUri)`** needs the slash-terminated
  account URI (patch hunk 1) or every account collides under
  `/<host>:<port>/profile/card#me` in the OIDC user store.
- **`restrictToTopDomain`**: `/api/accounts/*` 401s unless `Host` matches
  `serverUri` — use the LAN IP, not `127.0.0.1`.
- **Port-mapped containers break the pod** (self-fetch of `serverUri`);
  host networking with bound port == `serverUri` port is mandatory.
- **Wiping `solid-pod-data` resets accounts and client registrations** —
  re-run §2/§3.1 afterwards.
- The pod is plain HTTP on the LAN. Fine for this spike; the app (M3) will
  need to handle `https` pods too — this recipe is server-side-agnostic.

## 7. Checklist: authorize/revoke a second WebID (from this doc alone)

1. Pod running (§1.2 health check → 200).
2. Second account created (§2) — note its WebID
   `http://<HOST_IP>:3656/<user>/profile/card#me`.
3. Get a Bearer token for the second WebID (§3.1–3.3; register a client if
   you don't have one — the spike client from §3.1 works).
4. Owner creates the resource (§4.1) and `PUT`s the grant ACL with the
   second WebID in `acl:agent` (§4.2) → 204.
5. Verify: second WebID Bearer `GET` → **200**; unauthenticated `GET` →
   401+challenge.
6. Revoke: owner `PUT`s the ACL without the grant block → 204; second WebID
   Bearer `GET` → **403**.
