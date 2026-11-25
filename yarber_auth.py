"""
The yarber-id relying-party client, in stdlib Python.

This is the Python half of `yarber-shared/auth/client.js`. Same five functions, same
cookie shape, same revalidation contract - the planner is stdlib-only Python with no
pip install step, so the JS module cannot simply be vendored here:

    begin_sign_in(next)                -> where to send them, and the cookie to set
    handle_callback(query, cookies)    -> they came back; here is who they are
    session_from(cookies)              -> who is this, on a normal request
    begin_sign_out(cookies)            -> end it here and at the IdP
    handle_backchannel_logout(body)    -> the IdP says a session ended; drop it locally

The session this creates is the PLANNER'S OWN, in the planner's own storage, under a
host-only cookie on kvk.wesyarber.net. It no longer borrows ProxyTable's `pt_session`.

--------------------------------------------------------------------------------
Two deliberate divergences from the JS client, both load-bearing
--------------------------------------------------------------------------------

1. **The id_token's signature is not verified locally.**

   yarber-id signs with EdDSA (Ed25519) and the Python standard library cannot verify
   Ed25519 - there is no `cryptography` package in this image and adding one to a
   roster app is a poor trade. Reimplementing curve25519 by hand would make the least
   reviewed code in the estate the thing that decides who is an admin.

   It is not needed here. The id_token is received as the direct response to our own
   POST to the token endpoint, over TLS, authenticated with our client secret. OIDC
   Core 1.0 section 3.1.3.7 point 6 says exactly this case may skip signature
   validation: the TLS connection to the issuer already establishes where the token
   came from. A signature would only matter if the token reached us second-hand, and
   it never does - there is no implicit flow and no front-channel id_token here.

   The CLAIMS are still checked (`_checked_claims`): issuer, audience, expiry, and the
   presence of a subject. What is skipped is only the signature.

2. **Backchannel logout is authenticated by asking the IdP, not by the token.**

   Same reason - we cannot check the logout token's signature. So the unverified token
   is used only to NAME a candidate sid, and then `/introspect` is asked whether that
   session is genuinely gone. The destructive step requires the IdP's own answer over a
   client-secret-authenticated call, so a forged logout token achieves nothing: the
   worst it can do is make us ask about a session that is still alive, and be told so.

   This is strictly stronger than the "verify the signature" version would be if the
   verification were shaky, and it costs one HTTP call on an already rare event.
"""

import base64
import hashlib
import hmac
import http.cookies
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone


class SignInError(Exception):
    """A sign-in round trip that cannot be completed.

    Carries `set_cookies` so the caller can still drop the in-flight state cookie, and
    is deliberately NOT retried automatically: a redirect loop between two hosts is the
    worst failure available here and it is invisible from the outside, it just spins.
    """

    def __init__(self, message, code="sign_in_failed", set_cookies=None, popup=False):
        super().__init__(message)
        self.code = code
        self.set_cookies = set_cookies or []
        # True when this failure happened inside the sign-in popup, so the caller
        # renders the little "tell the opener and close" page instead of an error page
        # nobody is looking at - the popup is 460px of window behind the real one.
        self.popup = popup


# --- small helpers -----------------------------------------------------------------


def b64url_encode(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def b64url_decode(text):
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + pad)


def parse_cookies(cookie_header):
    """Cookie header -> dict. Never raises: a malformed header means no cookies."""
    out = {}
    if not cookie_header:
        return out
    try:
        jar = http.cookies.SimpleCookie()
        jar.load(cookie_header)
    except Exception:
        return out
    for name, morsel in jar.items():
        out[name] = morsel.value
    return out


def serialize_cookie(name, value, max_age=None, path="/", domain=None,
                     secure=True, http_only=True, same_site="Lax"):
    """Host-only is the default and the right answer for a single-host app.

    `domain` exists only for an app that is genuinely several hosts sharing one session.
    The planner is one host, so it never passes one - which is what keeps this cookie
    off every other subdomain.
    """
    parts = ["%s=%s" % (name, urllib.parse.quote(value, safe="")),
             "Path=%s" % path, "SameSite=%s" % same_site]
    if domain:
        parts.append("Domain=%s" % domain)
    if http_only:
        parts.append("HttpOnly")
    if secure:
        parts.append("Secure")
    if max_age is not None:
        parts.append("Max-Age=%d" % int(max_age))
    return "; ".join(parts)


# The only `via=` values ever forwarded to the IdP as an idp_hint. Anything else is
# dropped rather than passed through.
KNOWN_IDP_HINTS = ("google",)


def new_session_token():
    return secrets.token_urlsafe(32)


def hash_session_token(token):
    """Sessions are stored hashed. A stolen copy of sessions.json is then a list of
    hashes rather than a drawer of live cookies - the exact defect the ProxyTable
    `sessions` table had, where the raw token was the primary key."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def safe_next(path):
    """Only ever return people to a path on this app, never to another host.

    `//evil.com` and `/\\evil.com` are both read by browsers as protocol-relative
    URLs, so both must be refused or `next` becomes an open redirect.
    """
    if not isinstance(path, str) or not path.startswith("/"):
        return "/"
    if path.startswith("//") or path.startswith("/\\"):
        return "/"
    return path


# --- the session store --------------------------------------------------------------


class JsonSessionStore:
    """Sessions in a JSON file under the planner's bind-mounted data dir.

    Matches the load/save/lock pattern the rest of server.py uses for its own state.
    Every write rewrites the whole file, which is fine at this size (a roster of a few
    hundred people, one row per signed-in device) and keeps it inspectable by hand.
    """

    def __init__(self, path, now=None):
        self.path = path
        self.lock = threading.Lock()
        self.now = now or (lambda: datetime.now(timezone.utc))

    def _read(self):
        if not os.path.exists(self.path):
            return {}
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception as e:
            print("Error loading %s: %s" % (self.path, e))
            return {}

    def _write(self, data):
        try:
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
            os.replace(tmp, self.path)
        except Exception as e:
            print("Error saving %s: %s" % (self.path, e))

    def put(self, row):
        with self.lock:
            data = self._read()
            data[row["token_hash"]] = row
            self._write(data)

    def get(self, token_hash):
        """Returns the row, or None when it is absent or expired.

        An expired row reads as absent even before the sweep removes it, so a session
        can never outlive its own expiry because nothing happened to clean up.
        """
        with self.lock:
            data = self._read()
            row = data.get(token_hash)
            if not row:
                return None
            if _parse_ts(row.get("expires_at")) <= self.now():
                return None
            return row

    def patch(self, token_hash, fields):
        with self.lock:
            data = self._read()
            row = data.get(token_hash)
            if not row:
                return
            row.update(fields)
            self._write(data)

    def remove(self, token_hash):
        with self.lock:
            data = self._read()
            if data.pop(token_hash, None) is not None:
                self._write(data)

    def remove_by_sid(self, sid):
        """Every device sharing one IdP session. This is what makes 'sign out
        everywhere' mean it."""
        with self.lock:
            data = self._read()
            doomed = [h for h, r in data.items() if r.get("sid") == sid]
            for h in doomed:
                del data[h]
            if doomed:
                self._write(data)
            return len(doomed)

    def sweep(self):
        """Drop rows that expired. Nothing depends on this running - `get` already
        refuses an expired row - it just stops the file growing forever."""
        with self.lock:
            data = self._read()
            now = self.now()
            doomed = [h for h, r in data.items() if _parse_ts(r.get("expires_at")) <= now]
            for h in doomed:
                del data[h]
            if doomed:
                self._write(data)
            return len(doomed)


def _parse_ts(text):
    if not text:
        return datetime.fromtimestamp(0, timezone.utc)
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return datetime.fromtimestamp(0, timezone.utc)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _iso(moment):
    return moment.astimezone(timezone.utc).isoformat()


# --- HTTP, injectable so the tests need no network ----------------------------------


class UrllibTransport:
    # Cloudflare answers `Python-urllib/3.12` with a 403 on wesyarber.net, so a
    # back-channel call that does leave the box needs to look like an ordinary client.
    # With `internal_base` set the calls never reach Cloudflare at all, but this stays
    # as the belt to that pair of braces - the failure it prevents is a total sign-in
    # outage caused by someone else's bot rules changing.
    USER_AGENT = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")

    def __init__(self, timeout=10):
        self.timeout = timeout

    def get_json(self, url):
        req = urllib.request.Request(url, headers={
            "Accept": "application/json", "User-Agent": self.USER_AGENT})
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def post_form(self, url, fields):
        body = urllib.parse.urlencode(fields).encode("utf-8")
        req = urllib.request.Request(url, data=body, method="POST", headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
            "User-Agent": self.USER_AGENT,
        })
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            try:
                return e.code, json.loads(raw)
            except ValueError:
                return e.code, {"error": "http_%d" % e.code, "error_description": raw[:200]}


# --- the client ---------------------------------------------------------------------


class YarberAuthClient:
    # Endpoints the BROWSER is sent to. These must always stay on the public issuer, no
    # matter what `internal_base` says - rewriting one of these to a container name
    # would hand the person a URL their phone cannot resolve.
    BROWSER_ENDPOINTS = ("authorization_endpoint", "end_session_endpoint")

    def __init__(self, issuer, client_id, client_secret, redirect_uri, store,
                 cookie_name="kvk_session", session_ttl_sec=30 * 24 * 3600,
                 revalidate_sec=300, secure=True, transport=None, now=None,
                 internal_base=None, sweep_every_sec=3600):
        if not (issuer and client_id and client_secret and redirect_uri):
            raise ValueError("YarberAuthClient needs issuer, client_id, client_secret and redirect_uri")
        self.issuer = issuer.rstrip("/")
        # Where back-channel calls (discovery, token, introspect) actually go. On this
        # box that is `http://yarber-id:8210` on the compose network, which keeps the
        # token exchange off the public internet entirely: it never leaves the host, it
        # is not subject to Cloudflare's bot rules, and it is a great deal faster than a
        # round trip out to the edge and back.
        self.internal_base = (internal_base or "").rstrip("/") or None
        self.client_id = client_id
        self.client_secret = client_secret
        self.redirect_uri = redirect_uri
        self.store = store
        self.cookie_name = cookie_name
        self.state_cookie = cookie_name + "_state"
        self.session_ttl_sec = session_ttl_sec
        self.revalidate_sec = revalidate_sec
        self.secure = secure
        self.transport = transport or UrllibTransport()
        self.now = now or (lambda: datetime.now(timezone.utc))
        # Expired rows are swept from `session_from` rather than by a caller that has
        # to remember to: on 2026-09-23 no app on the estate called its store's
        # sweep(), this one included. 0 turns it off. None means "never swept", so
        # the first request after a boot sweeps - this container restarts on every
        # deploy, and an hourly tick alone might never come round.
        self.sweep_every_sec = sweep_every_sec
        self._last_sweep_at = None
        self._meta = None
        self._meta_at = 0.0
        self._meta_lock = threading.Lock()

    # -- discovery, cached for an hour ----------------------------------------------

    def _internal(self, url):
        """Point a back-channel URL at the internal address, keeping its path.

        The discovery document always advertises public URLs - it has to, because the
        browser reads the same document - so the rewrite happens here rather than at
        the IdP.
        """
        if not self.internal_base or not url.startswith(self.issuer):
            return url
        return self.internal_base + url[len(self.issuer):]

    def metadata(self):
        with self._meta_lock:
            if self._meta and (time.time() - self._meta_at) < 3600:
                return self._meta
        base = self.internal_base or self.issuer
        meta = self.transport.get_json(base + "/.well-known/openid-configuration")
        # The document must still claim the PUBLIC issuer even when fetched internally,
        # which is what stops an internal_base typo from silently pointing this app at
        # some other service that happens to answer.
        if meta.get("issuer") != self.issuer:
            raise SignInError("discovery document is for %r, not %r" % (meta.get("issuer"), self.issuer),
                              code="bad_issuer")
        with self._meta_lock:
            self._meta = meta
            self._meta_at = time.time()
        return meta

    def _endpoint(self, name, fallback):
        """The advertised endpoint, rewritten to the internal address unless it is one
        the browser gets sent to."""
        try:
            url = self.metadata().get(name) or (self.issuer + fallback)
        except Exception:
            url = self.issuer + fallback
        return url if name in self.BROWSER_ENDPOINTS else self._internal(url)

    # -- the in-flight sign-in, signed into a cookie ---------------------------------

    def _sign(self, payload):
        body = b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        mac = hmac.new(self.client_secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256)
        return body + "." + b64url_encode(mac.digest())

    def _unsign(self, token):
        """A tampered value fails the MAC rather than becoming an open redirect."""
        if not token or token.count(".") != 1:
            return None
        body, mac = token.split(".")
        expected = b64url_encode(
            hmac.new(self.client_secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256).digest())
        if not hmac.compare_digest(mac, expected):
            return None
        try:
            payload = json.loads(b64url_decode(body).decode("utf-8"))
        except Exception:
            return None
        if payload.get("exp", 0) <= int(self.now().timestamp()):
            return None
        return payload

    def begin_sign_in(self, next_path="/", prompt=None, popup=False, idp_hint=None):
        """Where to send them, and the cookie that remembers this attempt.

        `popup` rides in the SIGNED state rather than as a query parameter on the
        callback, because the callback URL is fixed at the IdP and registered by hand -
        a redirect_uri that varies is a redirect_uri that fails an exact-match check.

        `idp_hint` skips the IdP's own chooser and goes straight to that provider, so
        "continue with Google" in the menu is one click rather than two. Only a name we
        recognize is ever passed on: this value becomes a query parameter on the IdP,
        and forwarding an arbitrary string invites somebody to try making it a URL.
        """
        self.metadata()  # fail loudly here if the IdP is unreachable, not mid-redirect
        verifier = b64url_encode(secrets.token_bytes(32))
        state = b64url_encode(secrets.token_bytes(16))
        challenge = b64url_encode(hashlib.sha256(verifier.encode("ascii")).digest())

        params = {
            "client_id": self.client_id,
            "redirect_uri": self.redirect_uri,
            "response_type": "code",
            "scope": "openid profile email",
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        if prompt:
            params["prompt"] = prompt
        if idp_hint in KNOWN_IDP_HINTS:
            params["idp_hint"] = idp_hint
        url = self._endpoint("authorization_endpoint", "/authorize") + "?" + urllib.parse.urlencode(params)

        payload = {
            "verifier": verifier,
            "state": state,
            "next": safe_next(next_path),
            "exp": int(self.now().timestamp()) + 600,
        }
        if popup:
            payload["popup"] = True
        packed = self._sign(payload)
        return url, [serialize_cookie(self.state_cookie, packed, max_age=600, secure=self.secure)]

    # -- coming back ------------------------------------------------------------------

    def handle_callback(self, query_string, cookie_header):
        """Finish the round trip. Returns (user, next_path, set_cookies, popup), or raises.

        `popup` says this leg is running inside the sign-in window rather than in the
        page itself, so the caller reports to the opener instead of redirecting.
        """
        query = urllib.parse.parse_qs(query_string or "")
        one = lambda k: (query.get(k) or [None])[0]
        drop = serialize_cookie(self.state_cookie, "", max_age=0, secure=self.secure)
        pending = self._unsign(parse_cookies(cookie_header).get(self.state_cookie))
        popup = bool(pending and pending.get("popup"))

        error = one("error")
        if error:
            raise SignInError(one("error_description") or error, code=error,
                              set_cookies=[drop], popup=popup)
        if not pending:
            raise SignInError("that sign-in expired; start again", code="expired_state",
                              set_cookies=[drop], popup=popup)
        state = one("state")
        if not state or not hmac.compare_digest(state, pending["state"]):
            raise SignInError("sign-in state did not match", code="bad_state",
                              set_cookies=[drop], popup=popup)
        code = one("code")
        if not code:
            raise SignInError("no authorization code", code="no_code",
                              set_cookies=[drop], popup=popup)

        status, payload = self.transport.post_form(self._endpoint("token_endpoint", "/token"), {
            "grant_type": "authorization_code",
            "code": code,
            "code_verifier": pending["verifier"],
            "redirect_uri": self.redirect_uri,
            "client_id": self.client_id,
            "client_secret": self.client_secret,
        })
        if status != 200:
            raise SignInError(payload.get("error_description") or "token exchange failed",
                              code=payload.get("error") or "exchange_failed",
                              set_cookies=[drop], popup=popup)

        claims = self._checked_claims(payload.get("id_token"), drop, popup)
        user = {
            "sub": claims["sub"],
            "sid": claims.get("sid"),
            "email": claims.get("email"),
            "emailVerified": bool(claims.get("email_verified")),
            "name": claims.get("name"),
            "amr": claims.get("amr") or [],
        }

        token = new_session_token()
        at = self.now()
        self.store.put({
            "token_hash": hash_session_token(token),
            "sid": user["sid"],
            "sub": user["sub"],
            "claims": user,
            "created_at": _iso(at),
            "expires_at": _iso(at + timedelta(seconds=self.session_ttl_sec)),
            "revalidate_at": _iso(at + timedelta(seconds=self.revalidate_sec)),
        })

        set_cookies = [
            serialize_cookie(self.cookie_name, token, max_age=self.session_ttl_sec, secure=self.secure),
            drop,
        ]
        return user, safe_next(pending["next"]), set_cookies, popup

    def _checked_claims(self, id_token, drop, popup=False):
        """Every check an id_token gets here EXCEPT the signature - see the module
        docstring for why that one is both impossible in stdlib Python and unnecessary
        for a token handed to us directly by the token endpoint over TLS."""
        if not id_token or id_token.count(".") != 2:
            raise SignInError("no id_token in the token response", code="no_id_token", set_cookies=[drop], popup=popup)
        try:
            claims = json.loads(b64url_decode(id_token.split(".")[1]).decode("utf-8"))
        except Exception:
            raise SignInError("id_token payload is not readable", code="bad_id_token", set_cookies=[drop], popup=popup)

        if claims.get("iss") != self.issuer:
            raise SignInError("id_token was issued by %r" % claims.get("iss"), code="bad_issuer", set_cookies=[drop], popup=popup)
        aud = claims.get("aud")
        aud = aud if isinstance(aud, list) else [aud]
        if self.client_id not in aud:
            raise SignInError("id_token is not for this client", code="bad_audience", set_cookies=[drop], popup=popup)
        if int(claims.get("exp") or 0) <= int(self.now().timestamp()):
            raise SignInError("id_token has expired", code="expired_id_token", set_cookies=[drop], popup=popup)
        if not claims.get("sub"):
            raise SignInError("id_token names no subject", code="no_subject", set_cookies=[drop], popup=popup)
        return claims

    # -- ordinary requests -------------------------------------------------------------

    def session_from(self, cookie_header):
        """Who is making this request? None when nobody is.

        Revalidates against the IdP no less often than `revalidate_sec`. That interval
        bounds how long a session signed out elsewhere can keep working here if the
        backchannel ping is missed.

        If the IdP is unreachable the session is KEPT, not dropped - an identity service
        having a bad minute must not sign the whole roster out. It just gets asked again
        in a minute rather than on every request.
        """
        self._maybe_sweep()
        token = parse_cookies(cookie_header).get(self.cookie_name)
        if not token:
            return None
        token_hash = hash_session_token(token)
        row = self.store.get(token_hash)
        if not row:
            return None

        if self.now() >= _parse_ts(row.get("revalidate_at")):
            try:
                status = self.introspect(row.get("sid"))
            except Exception as e:
                print("yarber-id introspection failed: %s" % e)
                status = None
            if status is not None and status.get("active") is False:
                self.store.remove(token_hash)
                return None
            if status is not None:
                refreshed = dict(row["claims"])
                refreshed["email"] = status.get("email")
                refreshed["emailVerified"] = bool(status.get("email_verified"))
                refreshed["name"] = status.get("name")
                if status.get("amr") is not None:
                    refreshed["amr"] = status.get("amr")
                self.store.patch(token_hash, {
                    "claims": refreshed,
                    "revalidate_at": _iso(self.now() + timedelta(seconds=self.revalidate_sec)),
                })
                return refreshed
            self.store.patch(token_hash, {"revalidate_at": _iso(self.now() + timedelta(seconds=60))})
        return row["claims"]

    def _maybe_sweep(self):
        """Drop expired session rows, at most once per `sweep_every_sec`.

        The stamp moves BEFORE the sweep, so requests arriving during a slow one do
        not each start another. A failure is printed and not retried until the next
        window: tidying old rows must never turn into a sign-in error.
        """
        if not (self.sweep_every_sec and self.sweep_every_sec > 0):
            return
        at = self.now()
        if self._last_sweep_at is not None and \
                (at - self._last_sweep_at).total_seconds() < self.sweep_every_sec:
            return
        self._last_sweep_at = at
        try:
            self.store.sweep()
        except Exception as e:
            print("session sweep failed: %s" % e)

    def introspect(self, sid):
        """Ask the IdP whether a session is still alive.

        WHICH FAILURES ARE FAIL-OPEN, AND WHY IT MATTERS THAT THEY ARE FEW.

        `session_from` KEEPS the session when this raises, because an identity service
        having a bad minute must not sign the whole roster out. That is right for a
        connection that was refused and wrong for everything else, and treating every
        non-200 the same way was live here until 2026-09-20: a 401 from a client secret
        that had been rotated at the IdP and not here would have left this app serving
        every session it could no longer verify, indefinitely and silently, because the
        retry is always sixty seconds away and always fails the same way.

        So the status is graded by what it actually says:

         - **4xx - the IdP answered, and the answer is no.** 400 and 404 say it has
           nothing for this sid. 401 and 403 say we could not authenticate, which means
           we cannot vouch for this session either; a rotated client secret should sign
           people out loudly and be fixed, not leave the planner trusting rows it has no
           way to check. Both come back inactive.
         - **5xx, a refused connection, a timeout, a body that is not JSON - the IdP is
           broken or absent.** We genuinely do not know, so this raises, and the caller
           keeps the session and asks again in a minute.

        The fail-open bucket is now only the case it was written for. This is the
        `auth:introspection-graded-by-status` capability, kept in step with
        `yarber-shared/auth/client.js` by deploy/check-parity.py over in site-wide-tools.
        """
        if not sid:
            return {"active": False}
        status, payload = self.transport.post_form(
            self._endpoint("introspection_endpoint", "/introspect"),
            {"sid": sid, "client_id": self.client_id, "client_secret": self.client_secret})
        if 400 <= status < 500:
            return {"active": False}
        if status != 200:
            raise RuntimeError("introspection failed: HTTP %s" % status)
        return payload

    # -- signing out --------------------------------------------------------------------

    def begin_sign_out(self, cookie_header, post_logout_redirect_uri=None):
        """End it here, and hand back the address that ends it at the IdP too.

        Without the second half, sign out then sign in puts the person straight back in
        with no prompt, because the IdP still holds a session - which reads as a button
        that does nothing.
        """
        token = parse_cookies(cookie_header).get(self.cookie_name)
        sid = None
        if token:
            token_hash = hash_session_token(token)
            row = self.store.get(token_hash)
            sid = row.get("sid") if row else None
            self.store.remove(token_hash)

        params = {"client_id": self.client_id}
        if post_logout_redirect_uri:
            params["post_logout_redirect_uri"] = post_logout_redirect_uri
        url = self._endpoint("end_session_endpoint", "/logout") + "?" + urllib.parse.urlencode(params)
        return url, sid, [serialize_cookie(self.cookie_name, "", max_age=0, secure=self.secure)]

    def handle_backchannel_logout(self, body):
        """The IdP POSTs here when a session ends anywhere.

        The logout token is parsed WITHOUT verifying its signature, and is used only to
        name a candidate sid; `/introspect` is then asked whether that session is really
        gone. A forged token therefore buys nothing - the IdP's own answer, over a call
        authenticated with our client secret, is what authorizes the removal.
        """
        form = urllib.parse.parse_qs(body if isinstance(body, str) else body.decode("utf-8", "replace"))
        token = (form.get("logout_token") or [""])[0]
        if not token or token.count(".") != 2:
            return 400, {"error": "invalid_request", "error_description": "not a logout token"}
        try:
            claims = json.loads(b64url_decode(token.split(".")[1]).decode("utf-8"))
        except Exception:
            return 400, {"error": "invalid_request", "error_description": "logout token is not readable"}

        if claims.get("iss") != self.issuer:
            return 400, {"error": "invalid_request", "error_description": "wrong issuer"}
        # A logout token carrying a nonce is a replayed id_token wearing a hat.
        if claims.get("nonce"):
            return 400, {"error": "invalid_request", "error_description": "logout token must not carry a nonce"}
        events = claims.get("events") or {}
        if "http://schemas.openid.net/event/backchannel-logout" not in events:
            return 400, {"error": "invalid_request", "error_description": "not a logout token"}
        sid = claims.get("sid")
        if not sid:
            return 400, {"error": "invalid_request", "error_description": "logout token names no session"}

        # The authorization step: only the IdP saying "that session is gone" removes it.
        try:
            status = self.introspect(sid)
        except Exception as e:
            return 502, {"error": "temporarily_unavailable", "error_description": str(e)}
        if status.get("active"):
            return 400, {"error": "invalid_request", "error_description": "that session is still active"}

        return 200, {"ok": True, "removed": self.store.remove_by_sid(sid)}


def google_verified(user):
    """The planner's editor rights need a GOOGLE-verified address, not merely a
    verified one: a password account at the IdP whose owner typed an allowlisted
    address must not inherit an editor's rights from it."""
    if not user:
        return False
    return bool(user.get("emailVerified")) and "google" in (user.get("amr") or [])


# --- the /auth/* routes, including the ones that keep sign-in inside the page ---------


class AuthResponse:
    """One HTTP answer. `headers` is a list of pairs rather than a dict because
    Set-Cookie legitimately repeats, and a dict silently keeps only the last one."""

    __slots__ = ("status", "headers", "body")

    def __init__(self, status, headers, body):
        self.status = status
        self.headers = list(headers)
        self.body = body if isinstance(body, bytes) else str(body).encode("utf-8")


def escape_html(text):
    return (str("" if text is None else text)
            .replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;").replace("'", "&#39;"))


class AuthRoutes:
    """Every `/auth/*` route this app needs, as one `handle()` call.

    The Python half of `yarber-shared/auth/routes.js`, route for route, so the shared
    widget.js works here unchanged:

        GET  /auth/start     begin. ?popup=1 remembers this is a popup window;
                             ?via=google skips the IdP's chooser and goes to Google.
        GET  /auth/callback  come back. In popup mode the answer is a small page that
                             tells the window that opened it, not a redirect.
        GET  /auth/me        "who is this?", as JSON, for the in-page menu - and
                             `canSignIn`, whether a sign-in begun on THIS origin can
                             come back to it at all.
        GET  /auth/signout   end it. ?popup=1 comes back to /auth/done.
        GET  /auth/done      the popup's last stop: report to the opener, close.
        POST /auth/backchannel-logout   the IdP saying a session ended.
        GET  /auth/widget.js, /auth/widget.css   the in-page menu itself.

    Why a popup WINDOW and not an overlay holding the login form: the form belongs to
    id.wesyarber.net, and an app that could read it would be an app that could harvest
    passwords. This page never sees a credential - it sees a menu, then a window, then a
    message saying it worked. An iframe would keep it visually inside the page, but
    Safari does not send the IdP's cookie into a third-party frame (so single sign-on
    would look broken on the phone this roster is mostly read on) and Google refuses to
    be framed at all.
    """

    ASSETS = {"widget.js": "text/javascript; charset=utf-8",
              "widget.css": "text/css; charset=utf-8"}

    def __init__(self, client, public_url, base_path="/auth", account_url=None,
                 asset_dir=None, signed_out_redirect="/", resolve_user=None,
                 can_sign_in=None):
        self.client = client
        self.origin = (public_url or "").rstrip("/")
        self.base = base_path.rstrip("/")
        self.account_url = account_url
        self.asset_dir = asset_dir or os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                                   "vendor", "yarber")
        self.signed_out_redirect = signed_out_redirect
        # Who `/auth/me` says you are. The default is this client's own cookie; an app
        # that resolves more than one session shape passes its own resolver, so the menu
        # and the page never disagree about who is signed in. The planner does: it still
        # honors a pre-cutover `pt_session`, and without this the button would say
        # "sign in" to somebody who is demonstrably signed in.
        self.resolve_user = resolve_user
        # An app serving more than one hostname off one process knows better than the
        # default below: it passes its own `can_sign_in`, a boolean or a function of the
        # request hostname. See `_sign_in_available`.
        self.can_sign_in = can_sign_in
        self._assets = {}

    # -- answers ----------------------------------------------------------------------

    def _html(self, body, status=200, set_cookies=()):
        headers = [("Content-Type", "text/html; charset=utf-8"),
                   ("Cache-Control", "no-store"),
                   # These pages exist to talk to the window that opened them, so they
                   # have to stay in its browsing context group. A COOP of `same-origin`
                   # here - or anywhere along the sign-in route - severs `window.opener`,
                   # the message never arrives, AND `popup.closed` reads true from the
                   # moment the window navigates. An app that wants COOP on its own pages
                   # wants `same-origin-allow-popups`, never `same-origin`.
                   ("Cross-Origin-Opener-Policy", "unsafe-none")]
        headers += [("Set-Cookie", c) for c in set_cookies]
        return AuthResponse(status, headers, body)

    def _json(self, obj, status=200, set_cookies=()):
        headers = [("Content-Type", "application/json; charset=utf-8"),
                   ("Cache-Control", "no-store")]
        headers += [("Set-Cookie", c) for c in set_cookies]
        return AuthResponse(status, headers, json.dumps(obj))

    def _redirect(self, location, set_cookies=()):
        headers = [("Location", location), ("Cache-Control", "no-store"),
                   ("Cross-Origin-Opener-Policy", "unsafe-none")]
        headers += [("Set-Cookie", c) for c in set_cookies]
        return AuthResponse(302, headers, b"")

    # -- dispatch ----------------------------------------------------------------------

    def handle(self, method, path, query_string="", cookie_header="", body=b"", host=""):
        """The response for this request, or None when the path is not ours.

        `host` is the request's Host header, and only `/auth/me` reads it: it is how
        this app answers whether sign-in works on the address the browser actually
        typed, rather than on the one address it was configured with.
        """
        if path != self.base and not path.startswith(self.base + "/"):
            return None
        route = path[len(self.base):] or "/"
        method = "GET" if method == "HEAD" else method

        # An allowlist, not a path join: this name arrives off the URL, and a join is
        # how `/auth/../server.py` gets served. This line IS the check - `_asset` trusts
        # what reaches it.
        if method == "GET" and route[1:] in self.ASSETS:
            return self._asset(route[1:])
        if method == "POST" and route == "/backchannel-logout":
            if not self.client:
                return self._json({"ok": False, "error": "sign-in is not configured"}, 503)
            status, payload = self.client.handle_backchannel_logout(body)
            return self._json(payload, status)

        if not self.client:
            # Everything below needs an IdP client. Saying so beats a 404 that reads
            # like the route was never deployed. `/auth/me` still answers, because a
            # legacy session can be resolvable without an IdP client and a menu that
            # cannot ask who you are is worse than one that cannot sign you in.
            if method == "GET" and route == "/me" and self.resolve_user:
                return self._me(cookie_header, host)
            if method == "GET" and route == "/me":
                return self._json(dict({"signedIn": False, "accountUrl": self.account_url},
                                       **self._availability(host)))
            return self._html("<h1>Sign-in is not configured</h1>"
                              "<p>YARBER_ID_CLIENT_SECRET is not set on this server.</p>", 503)

        query = urllib.parse.parse_qs(query_string or "")
        one = lambda k: (query.get(k) or [None])[0]

        if method == "GET" and route == "/start":
            return self._start(one)
        if method == "GET" and route == "/callback":
            return self._callback(query_string, cookie_header)
        if method == "GET" and route == "/me":
            return self._me(cookie_header, host)
        if method in ("GET", "POST") and route in ("/signout", "/logout"):
            return self._signout(one, cookie_header)
        if method == "GET" and route == "/done":
            return self._html(self.popup_page("signed-out", next_path=self.signed_out_redirect))
        return None

    # -- the routes ---------------------------------------------------------------------

    def _start(self, one):
        popup = one("popup") == "1"
        try:
            url, cookies = self.client.begin_sign_in(
                one("next") or "/", popup=popup, idp_hint=one("via"))
        except Exception as e:
            print("yarber-id: could not start a sign-in: %s" % e)
            body = ("<h1>Sign-in is unavailable</h1>"
                    "<p>The login service could not be reached. Try again shortly.</p>")
            return self._html(body, 503)
        return self._redirect(url, cookies)

    def _callback(self, query_string, cookie_header):
        try:
            user, next_path, cookies, popup = self.client.handle_callback(query_string, cookie_header)
        except SignInError as e:
            # Rendered, never retried: a sign-in loop between two hosts is the worst
            # failure available here and it is invisible from outside, it just spins.
            if e.popup:
                return self._html(self.popup_page("error", str(e)), 400, e.set_cookies)
            body = ('<h1>Sign-in failed</h1><p>%s</p><p><a href="%s/start">Try again</a></p>'
                    % (escape_html(str(e)), escape_html(self.base)))
            return self._html(body, 400, e.set_cookies)
        print("yarber-id: signed in %s (%s)" % (user.get("email"), user.get("sub")))
        if popup:
            # `next_path` goes onto the popup page too, not just onto the redirect. A
            # window that cannot reach its opener - or that the browser refuses to
            # close, which on iOS is every one of them - navigates there rather than
            # dead-ending on "you can close this window".
            return self._html(self.popup_page("signed-in", next_path=next_path), 200, cookies)
        return self._redirect(next_path, cookies)

    @staticmethod
    def hostname_of(value):
        """The bare hostname in a URL or a Host header, or None.

        Takes `kvk.wesyarber.net`, `kvk.wesyarber.net:8090`, `[::1]:8090` and a whole
        `https://kvk.wesyarber.net/auth/callback` alike, because it is asked about both
        a configured redirect_uri and a header off the wire.
        """
        value = (value or "").strip()
        if not value:
            return None
        if "//" not in value:
            value = "//" + value
        try:
            # `.hostname` is already lowercased and already has the port and any
            # brackets off it, so there is nothing left to normalize here. A `.lower()`
            # on top reads like the thing making the comparison case-insensitive while
            # being incapable of changing any answer, which is worse than none.
            return urllib.parse.urlsplit(value).hostname or None
        except ValueError:
            # A malformed authority (an unclosed bracket, a bad port) raises rather than
            # returning nothing. It is not a hostname either way.
            return None

    def sign_in_available(self, host):
        """Would a sign-in begun on THIS host come back to this host? True / False /
        None for "this deployment cannot say".

        It compares HOSTNAME, not origin. Behind nginx the app sees the scheme and port
        the proxy speaks to it on - http, 8090 - never the https/443 the browser used,
        so an origin comparison answers False for every correctly proxied app.

        None is a real answer and is deliberately not False: a reader coerces a null to
        False, which is the one value it cannot tell apart from a measurement. Absent
        grades as UNGRADED, which is the honest state.
        """
        if callable(self.can_sign_in):
            return bool(self.can_sign_in(host))
        if isinstance(self.can_sign_in, bool):
            return self.can_sign_in
        if not self.client:
            # Sign-in is not configured at all here - YARBER_ID_CLIENT_SECRET is unset,
            # /auth/start answers 503 - so no, and that is measured, not guessed.
            return False
        here = self.hostname_of(host)
        there = self.hostname_of(getattr(self.client, "redirect_uri", None))
        if not here or not there:
            return None
        return here == there

    def _availability(self, host):
        """`{"canSignIn": bool}`, or nothing at all when we cannot answer. Merged in
        rather than written as a literal so that "we do not know" is an ABSENT field on
        the wire and never a null."""
        available = self.sign_in_available(host)
        return {} if available is None else {"canSignIn": available}

    def _me(self, cookie_header, host=""):
        claims = (self.resolve_user or self.client.session_from)(cookie_header)
        payload = {"signedIn": bool(claims), "accountUrl": self.account_url}
        payload.update(self._availability(host))
        if claims:
            payload["user"] = {"sub": claims.get("sub"), "email": claims.get("email"),
                               "name": claims.get("name")}
        return self._json(payload)

    def _signout(self, one, cookie_header):
        popup = one("popup") == "1"
        after = self.origin + (self.base + "/done" if popup else self.signed_out_redirect)
        try:
            url, _sid, drop = self.client.begin_sign_out(cookie_header, after)
        except Exception as e:
            # The IdP being unreachable must not make signing out here fail, and must
            # not leave the cookie behind either.
            print("yarber-id: could not build the end-session URL: %s" % e)
            drop = [serialize_cookie(self.client.cookie_name, "", max_age=0,
                                     secure=self.client.secure)]
            url = after
        return self._redirect(url, drop)

    def _asset(self, name):
        """The widget's own files, read once and held. Only ever called with a name the
        dispatcher already matched against ASSETS."""
        content_type = self.ASSETS.get(name, "text/plain; charset=utf-8")
        if name not in self._assets:
            try:
                with open(os.path.join(self.asset_dir, name), "r", encoding="utf-8") as f:
                    self._assets[name] = f.read()
            except OSError as e:
                print("yarber-id: cannot read %s: %s" % (name, e))
                return AuthResponse(404, [("Content-Type", "text/plain")], b"not found")
        return AuthResponse(200, [
            ("Content-Type", content_type),
            # Unhashed filenames behind Cloudflare, whose default edge TTL for .js and
            # .css is four hours and whose cache this box cannot purge.
            ("Cache-Control", "no-store"),
        ], self._assets[name])

    def popup_page(self, result, message="", next_path="/"):
        """What the sign-in window ends on. No inline script anywhere in it: this estate
        serves `script-src 'self'` with no unsafe-inline, so an inline handler would be
        dropped in silence and the window would just sit there. The result rides on a
        data attribute and widget.js reads it."""
        if result == "error":
            said = "Sign-in failed: " + escape_html(message)
            title = "Sign-in failed"
        else:
            said = "Signed out." if result == "signed-out" else "Signed in."
            title = "Done"
        extra = ' data-yarber-auth-message="%s"' % escape_html(message) if result == "error" else ""
        # The same rule every other `next` gets: a same-origin path, or the front
        # page. This one becomes both a link and a `location.replace`, so an
        # attacker-supplied `//evil.example` would be an open redirect out of the one
        # page somebody is guaranteed to be signed in on.
        back = safe_next(next_path)
        return """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>%s</title>
<link rel="stylesheet" href="%s/widget.css">
</head>
<body class="ya-popup" data-yarber-auth-result="%s" data-yarber-auth-next="%s"%s>
<p class="ya-popup-said">%s</p>
<p class="ya-popup-close">You can close this window. <a href="%s">Back to the site</a></p>
<script src="%s/widget.js"></script>
</body>
</html>""" % (title, escape_html(self.base), escape_html(result), escape_html(back),
              extra, said, escape_html(back), escape_html(self.base))
