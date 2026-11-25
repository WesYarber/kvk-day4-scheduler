"""
The KvK planner's relying-party client, against a fake yarber-id.

    python3 -m unittest test_yarber_auth -v

The transport is stubbed rather than mocked at the urllib level, so these run with no
network and no database. The claims that actually matter - that a tampered state cookie
is refused, that an id_token for another client is refused, that a signed-out session
stops resolving, that an unreachable IdP does NOT sign everyone out - are all here.
"""

import base64
import hashlib
import json
import os
import tempfile
import unittest
import urllib.parse
from datetime import datetime, timedelta, timezone

from yarber_auth import (
    JsonSessionStore, SignInError, YarberAuthClient,
    b64url_encode, google_verified, hash_session_token, parse_cookies,
    safe_next, serialize_cookie, _iso,
)

ISSUER = "https://id.example.net"
CLIENT_ID = "kvk-planner"
SECRET = "s3cr3t-for-tests"
REDIRECT = "https://kvk.example.net/auth/callback"
SUB = "2626b83f-1111-2222-3333-444455556666"


def jwt(claims):
    """A JWT with a junk signature. Nothing under test verifies signatures - see the
    module docstring in yarber_auth.py for why - so the payload is the whole point."""
    head = b64url_encode(json.dumps({"alg": "EdDSA", "typ": "JWT"}).encode())
    body = b64url_encode(json.dumps(claims).encode())
    return "%s.%s.%s" % (head, body, b64url_encode(b"not-a-real-signature"))


class FakeIdp:
    """Stands in for yarber-id. Records what it was asked, so the tests can assert on
    the PKCE verifier and the client secret actually being sent."""

    def __init__(self, now):
        self.now = now
        self.calls = []
        self.sessions = {}          # sid -> claims dict, absent means signed out
        self.code_to_sid = {}
        self.pending_challenge = {}  # code -> code_challenge
        self.token_status = 200
        self.token_error = {"error": "invalid_grant", "error_description": "nope"}
        self.id_token_override = None
        self.unreachable = False
        # None means "answer the introspection honestly". Set it to a status code to
        # make the IdP fail that call the way a real one does when it is broken (5xx)
        # or when it has definitively refused us (4xx).
        self.introspect_status = None

    def get_json(self, url):
        if self.unreachable:
            raise OSError("connection refused")
        self.calls.append(("GET", url, None))
        return {
            "issuer": ISSUER,
            "authorization_endpoint": ISSUER + "/authorize",
            "token_endpoint": ISSUER + "/token",
            "userinfo_endpoint": ISSUER + "/userinfo",
            "introspection_endpoint": ISSUER + "/introspect",
            "end_session_endpoint": ISSUER + "/logout",
            "jwks_uri": ISSUER + "/jwks.json",
        }

    def post_form(self, url, fields):
        if self.unreachable:
            raise OSError("connection refused")
        self.calls.append(("POST", url, dict(fields)))
        if url.endswith("/token"):
            return self._token(fields)
        if url.endswith("/introspect"):
            return self._introspect(fields)
        raise AssertionError("unexpected POST to " + url)

    def _token(self, fields):
        if self.token_status != 200:
            return self.token_status, self.token_error
        code = fields["code"]
        # PKCE, checked for real: S256(verifier) must equal the challenge we were given.
        want = self.pending_challenge.get(code)
        got = b64url_encode(hashlib.sha256(fields["code_verifier"].encode()).digest())
        if want is not None and want != got:
            return 400, {"error": "invalid_grant", "error_description": "PKCE verifier does not match"}
        if fields.get("client_secret") != SECRET:
            return 401, {"error": "invalid_client"}
        sid = self.code_to_sid[code]
        token = self.id_token_override or jwt({
            "iss": ISSUER, "sub": SUB, "aud": CLIENT_ID, "sid": sid,
            "exp": int(self.now().timestamp()) + 300,
            "iat": int(self.now().timestamp()),
            "email": "wes@example.net", "email_verified": True,
            "name": "Wes", "amr": ["google"],
        })
        return 200, {"access_token": "at", "id_token": token, "token_type": "Bearer", "expires_in": 300}

    def _introspect(self, fields):
        if self.introspect_status is not None:
            return self.introspect_status, {"error": "forced", "error_description": "test"}
        if fields.get("client_secret") != SECRET:
            return 401, {"error": "invalid_client"}
        sid = fields.get("sid")
        claims = self.sessions.get(sid)
        if not claims:
            return 200, {"active": False}
        return 200, dict(claims, active=True, sid=sid)

    # -- helpers the tests drive it with --------------------------------------------

    def issue_code(self, auth_url, sid="sid-1"):
        """Play the part of a person approving the sign-in at the IdP."""
        q = urllib.parse.parse_qs(urllib.parse.urlparse(auth_url).query)
        code = "code-%s" % sid
        self.pending_challenge[code] = q["code_challenge"][0]
        self.code_to_sid[code] = sid
        self.sessions[sid] = {"sub": SUB, "email": "wes@example.net",
                              "email_verified": True, "name": "Wes", "amr": ["google"]}
        return code, q["state"][0]


class AuthTestCase(unittest.TestCase):
    def setUp(self):
        self.clock = datetime(2026, 8, 7, 12, 0, 0, tzinfo=timezone.utc)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.idp = FakeIdp(self.now)
        self.store = JsonSessionStore(os.path.join(self.tmp.name, "sessions.json"), now=self.now)
        self.client = YarberAuthClient(
            issuer=ISSUER, client_id=CLIENT_ID, client_secret=SECRET, redirect_uri=REDIRECT,
            store=self.store, cookie_name="kvk_session", revalidate_sec=300,
            transport=self.idp, now=self.now)

    def now(self):
        return self.clock

    def advance(self, **kw):
        self.clock = self.clock + timedelta(**kw)

    # -- a full round trip ------------------------------------------------------------

    def sign_in(self, sid="sid-1", next_path="/"):
        """A whole round trip, as (user, next_path, set_cookies). The popup flag the
        client also returns is only interesting to the popup tests, which call
        `sign_in_popup` instead."""
        return self.sign_in_popup(sid, next_path, popup=False)[:3]

    def sign_in_popup(self, sid="sid-1", next_path="/", popup=True, idp_hint=None):
        url, cookies = self.client.begin_sign_in(next_path, popup=popup, idp_hint=idp_hint)
        state_cookie = self.cookie_header(cookies)
        code, state = self.idp.issue_code(url, sid)
        query = urllib.parse.urlencode({"code": code, "state": state})
        return self.client.handle_callback(query, state_cookie)

    @staticmethod
    def cookie_header(set_cookies):
        """Turn Set-Cookie headers back into the Cookie header a browser would send,
        dropping the ones that were cleared (Max-Age=0)."""
        jar = {}
        for raw in set_cookies:
            first = raw.split(";")[0]
            name, _, value = first.partition("=")
            if "Max-Age=0" in raw:
                jar.pop(name, None)
            else:
                jar[name] = urllib.parse.unquote(value)
        return "; ".join("%s=%s" % kv for kv in jar.items())


class TestSignIn(AuthTestCase):
    def test_a_round_trip_signs_someone_in(self):
        user, next_path, cookies = self.sign_in()
        self.assertEqual(user["sub"], SUB)
        self.assertEqual(user["email"], "wes@example.net")
        self.assertEqual(user["amr"], ["google"])
        self.assertEqual(next_path, "/")
        self.assertTrue(self.client.session_from(self.cookie_header(cookies)))

    def test_the_authorize_url_carries_pkce_and_this_client(self):
        url, _ = self.client.begin_sign_in("/")
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        self.assertEqual(q["client_id"], [CLIENT_ID])
        self.assertEqual(q["redirect_uri"], [REDIRECT])
        self.assertEqual(q["response_type"], ["code"])
        self.assertEqual(q["code_challenge_method"], ["S256"])
        self.assertIn("code_challenge", q)
        # The verifier itself must never appear in the URL - that is the whole point.
        self.assertNotIn("code_verifier", q)

    def test_the_session_cookie_is_host_only_and_httponly(self):
        _, _, cookies = self.sign_in()
        session = [c for c in cookies if c.startswith("kvk_session=")][0]
        self.assertIn("HttpOnly", session)
        self.assertIn("Secure", session)
        self.assertIn("SameSite=Lax", session)
        # No Domain= at all: this cookie must not leak onto table. or click.
        self.assertNotIn("Domain=", session)

    def test_the_token_is_stored_hashed_never_in_the_clear(self):
        _, _, cookies = self.sign_in()
        token = parse_cookies(self.cookie_header(cookies))["kvk_session"]
        with open(self.store.path, encoding="utf-8") as f:
            raw = f.read()
        self.assertNotIn(token, raw)
        self.assertIn(hash_session_token(token), raw)

    def test_next_is_carried_through_the_round_trip(self):
        _, next_path, _ = self.sign_in(next_path="/submit.html?player=42")
        self.assertEqual(next_path, "/submit.html?player=42")

    def test_the_state_cookie_is_dropped_afterwards(self):
        _, _, cookies = self.sign_in()
        state = [c for c in cookies if c.startswith("kvk_session_state=")][0]
        self.assertIn("Max-Age=0", state)


class TestSignInRefusals(AuthTestCase):
    def test_a_tampered_state_cookie_is_refused(self):
        url, cookies = self.client.begin_sign_in("/")
        code, state = self.idp.issue_code(url)
        header = self.cookie_header(cookies)
        # Flip a character in the signed body; the MAC no longer matches.
        name, _, value = header.partition("=")
        body, _, mac = value.partition(".")
        tampered = "%s=%s.%s" % (name, body[:-1] + ("A" if body[-1] != "A" else "B"), mac)
        with self.assertRaises(SignInError) as caught:
            self.client.handle_callback(urllib.parse.urlencode({"code": code, "state": state}), tampered)
        self.assertEqual(caught.exception.code, "expired_state")

    def test_a_mismatched_state_is_refused(self):
        url, cookies = self.client.begin_sign_in("/")
        code, _ = self.idp.issue_code(url)
        with self.assertRaises(SignInError) as caught:
            self.client.handle_callback(
                urllib.parse.urlencode({"code": code, "state": "not-the-state"}), self.cookie_header(cookies))
        self.assertEqual(caught.exception.code, "bad_state")

    def test_an_expired_state_cookie_is_refused(self):
        url, cookies = self.client.begin_sign_in("/")
        code, state = self.idp.issue_code(url)
        self.advance(seconds=601)
        with self.assertRaises(SignInError) as caught:
            self.client.handle_callback(
                urllib.parse.urlencode({"code": code, "state": state}), self.cookie_header(cookies))
        self.assertEqual(caught.exception.code, "expired_state")

    def test_an_id_token_for_another_client_is_refused(self):
        self.idp.id_token_override = jwt({
            "iss": ISSUER, "sub": SUB, "aud": "proxy-table", "sid": "sid-1",
            "exp": int(self.now().timestamp()) + 300,
        })
        with self.assertRaises(SignInError) as caught:
            self.sign_in()
        self.assertEqual(caught.exception.code, "bad_audience")

    def test_an_id_token_from_another_issuer_is_refused(self):
        self.idp.id_token_override = jwt({
            "iss": "https://evil.example", "sub": SUB, "aud": CLIENT_ID, "sid": "sid-1",
            "exp": int(self.now().timestamp()) + 300,
        })
        with self.assertRaises(SignInError) as caught:
            self.sign_in()
        self.assertEqual(caught.exception.code, "bad_issuer")

    def test_an_expired_id_token_is_refused(self):
        self.idp.id_token_override = jwt({
            "iss": ISSUER, "sub": SUB, "aud": CLIENT_ID, "sid": "sid-1",
            "exp": int(self.now().timestamp()) - 1,
        })
        with self.assertRaises(SignInError) as caught:
            self.sign_in()
        self.assertEqual(caught.exception.code, "expired_id_token")

    def test_an_error_from_the_idp_is_surfaced_not_retried(self):
        url, cookies = self.client.begin_sign_in("/")
        query = urllib.parse.urlencode({"error": "access_denied", "error_description": "user said no"})
        with self.assertRaises(SignInError) as caught:
            self.client.handle_callback(query, self.cookie_header(cookies))
        self.assertEqual(caught.exception.code, "access_denied")
        self.assertIn("user said no", str(caught.exception))

    def test_a_failed_token_exchange_is_surfaced(self):
        self.idp.token_status = 400
        with self.assertRaises(SignInError) as caught:
            self.sign_in()
        self.assertEqual(caught.exception.code, "invalid_grant")

    def test_the_pkce_verifier_is_actually_checked_by_the_idp(self):
        """Guards against the client sending a verifier that does not match what it
        committed to - which would make PKCE decorative."""
        url, cookies = self.client.begin_sign_in("/")
        code, state = self.idp.issue_code(url)
        self.idp.pending_challenge[code] = b64url_encode(hashlib.sha256(b"a different verifier").digest())
        with self.assertRaises(SignInError) as caught:
            self.client.handle_callback(
                urllib.parse.urlencode({"code": code, "state": state}), self.cookie_header(cookies))
        self.assertEqual(caught.exception.code, "invalid_grant")


class TestSessionResolution(AuthTestCase):
    def test_no_cookie_is_nobody(self):
        self.assertIsNone(self.client.session_from(""))
        self.assertIsNone(self.client.session_from("other=1"))

    def test_an_unknown_token_is_nobody(self):
        self.assertIsNone(self.client.session_from("kvk_session=made-up"))

    def test_no_revalidation_before_the_interval_is_up(self):
        _, _, cookies = self.sign_in()
        header = self.cookie_header(cookies)
        before = len(self.idp.calls)
        self.advance(seconds=299)
        self.assertTrue(self.client.session_from(header))
        self.assertEqual(len(self.idp.calls), before, "should not have called the IdP yet")

    def test_revalidation_happens_once_the_interval_is_up(self):
        _, _, cookies = self.sign_in()
        header = self.cookie_header(cookies)
        self.advance(seconds=301)
        self.assertTrue(self.client.session_from(header))
        self.assertTrue(any(url.endswith("/introspect") for _, url, _ in self.idp.calls))

    def test_a_session_signed_out_at_the_idp_stops_resolving(self):
        _, _, cookies = self.sign_in(sid="sid-1")
        header = self.cookie_header(cookies)
        del self.idp.sessions["sid-1"]          # signed out somewhere else
        self.advance(seconds=301)
        self.assertIsNone(self.client.session_from(header))
        self.assertIsNone(self.store.get(hash_session_token(parse_cookies(header)["kvk_session"])))

    def test_an_unreachable_idp_does_not_sign_everyone_out(self):
        _, _, cookies = self.sign_in()
        header = self.cookie_header(cookies)
        self.advance(seconds=301)
        self.idp.unreachable = True
        self.assertIsNotNone(self.client.session_from(header), "a bad minute at the IdP must not sign the roster out")
        # ...and it backs off to a minute rather than retrying on every single request.
        self.idp.unreachable = False
        before = len(self.idp.calls)
        self.assertIsNotNone(self.client.session_from(header))
        self.assertEqual(len(self.idp.calls), before)

    def test_a_broken_idp_keeps_the_session_but_a_refusing_one_does_not(self):
        """The fail-open bucket is only the case it was written for.

        A 5xx is the IdP being broken and we genuinely do not know, so the session is
        kept. A 4xx is the IdP ANSWERING - it has nothing for this sid, or it will not
        authenticate us - and either way we can no longer vouch for the session.
        """
        _, _, cookies = self.sign_in(sid="sid-1")
        header = self.cookie_header(cookies)

        self.idp.introspect_status = 503
        self.advance(seconds=301)
        self.assertIsNotNone(self.client.session_from(header),
                             "a 5xx is a broken IdP, not a verdict")

        self.idp.introspect_status = 400
        self.advance(seconds=61)
        self.assertIsNone(self.client.session_from(header),
                          "a 4xx is the IdP saying it has nothing for this sid")

    def test_a_rotated_client_secret_signs_people_out_rather_than_going_quiet(self):
        """The reason this grading exists at all.

        Rotate the planner's secret at the IdP and not here and every introspection
        comes back 401. Ungraded, that landed in the same bucket as a dead socket: the
        session is kept, the retry is always sixty seconds away, and it always fails the
        same way - so the planner would serve sessions it could no longer verify, for
        ever, with nothing anywhere saying so.
        """
        _, _, cookies = self.sign_in(sid="sid-1")
        header = self.cookie_header(cookies)
        self.idp.introspect_status = 401
        self.advance(seconds=301)
        self.assertIsNone(self.client.session_from(header))
        self.assertIsNone(self.store.get(hash_session_token(parse_cookies(header)["kvk_session"])),
                          "the row is dropped, not left to be retried for ever")

    def test_a_renamed_account_is_picked_up_on_revalidation(self):
        _, _, cookies = self.sign_in(sid="sid-1")
        header = self.cookie_header(cookies)
        self.idp.sessions["sid-1"]["name"] = "Wesley"
        self.advance(seconds=301)
        self.assertEqual(self.client.session_from(header)["name"], "Wesley")

    def test_an_expired_session_reads_as_absent_before_it_is_swept(self):
        _, _, cookies = self.sign_in()
        header = self.cookie_header(cookies)
        self.advance(days=31)
        self.assertIsNone(self.client.session_from(header))

    def test_two_devices_are_two_rows_under_one_sid(self):
        _, _, a = self.sign_in(sid="sid-1")
        _, _, b = self.sign_in(sid="sid-1")
        self.assertTrue(self.client.session_from(self.cookie_header(a)))
        self.assertTrue(self.client.session_from(self.cookie_header(b)))
        with open(self.store.path, encoding="utf-8") as f:
            self.assertEqual(len(json.load(f)), 2)


class TestSelfSweep(AuthTestCase):
    """The client sweeps expired rows itself; nothing else on the box calls sweep()."""

    def dead_row(self, h="dead"):
        self.store.put({"token_hash": h, "sid": "s", "claims": {"sub": "u"},
                        "created_at": _iso(self.clock - timedelta(days=31)),
                        "expires_at": _iso(self.clock - timedelta(seconds=1)),
                        "revalidate_at": _iso(self.clock)})

    def rows(self):
        return self.store._read()

    def test_the_first_request_after_boot_sweeps(self):
        self.dead_row()
        self.client.session_from("")
        self.assertNotIn("dead", self.rows())

    def test_a_second_sweep_waits_for_the_interval(self):
        self.client.session_from("")
        self.dead_row("later")
        self.advance(seconds=3599)
        self.client.session_from("")
        self.assertIn("later", self.rows())
        self.advance(seconds=1)
        self.client.session_from("")
        self.assertNotIn("later", self.rows())

    def test_zero_turns_it_off(self):
        self.client.sweep_every_sec = 0
        self.dead_row()
        self.client.session_from("")
        self.assertIn("dead", self.rows())

    def test_a_failing_sweep_is_not_a_sign_in_error_and_waits_its_turn(self):
        _, _, cookies = self.sign_in()
        calls = []

        def boom():
            calls.append(1)
            raise OSError("disk")
        self.store.sweep = boom
        header = self.cookie_header(cookies)
        self.assertTrue(self.client.session_from(header))
        self.assertTrue(self.client.session_from(header))
        self.assertEqual(len(calls), 1, "stamped before sweeping, so not retried per request")

    def test_a_request_arriving_during_a_slow_sweep_does_not_start_another(self):
        # The server is threaded: a second request can reach session_from while
        # the first is still inside sweep(). Simulated by re-entering from it.
        calls = []

        def slow():
            calls.append(1)
            if len(calls) == 1:
                self.client.session_from("")
            return 0
        self.store.sweep = slow
        self.client.session_from("")
        self.assertEqual(len(calls), 1)

    def test_a_live_session_survives_the_sweep(self):
        _, _, cookies = self.sign_in()
        self.assertTrue(self.client.session_from(self.cookie_header(cookies)))


class TestSignOut(AuthTestCase):
    def test_signing_out_ends_it_here_and_hands_back_the_idp_address(self):
        _, _, cookies = self.sign_in()
        header = self.cookie_header(cookies)
        url, sid, drop = self.client.begin_sign_out(header, "https://kvk.example.net/")
        self.assertEqual(sid, "sid-1")
        self.assertIsNone(self.client.session_from(header))
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        self.assertEqual(q["client_id"], [CLIENT_ID])
        self.assertEqual(q["post_logout_redirect_uri"], ["https://kvk.example.net/"])
        self.assertIn("Max-Age=0", drop[0])

    def test_signing_out_with_no_session_still_works(self):
        url, sid, drop = self.client.begin_sign_out("")
        self.assertIsNone(sid)
        self.assertIn("/logout", url)


class TestBackchannelLogout(AuthTestCase):
    LOGOUT_EVENT = {"http://schemas.openid.net/event/backchannel-logout": {}}

    def logout_token(self, **over):
        claims = {"iss": ISSUER, "aud": CLIENT_ID, "sid": "sid-1", "events": self.LOGOUT_EVENT}
        claims.update(over)
        return urllib.parse.urlencode({"logout_token": jwt(claims)})

    def test_it_drops_every_device_on_that_session(self):
        _, _, a = self.sign_in(sid="sid-1")
        _, _, b = self.sign_in(sid="sid-1")
        _, _, other = self.sign_in(sid="sid-2")
        del self.idp.sessions["sid-1"]          # the IdP really did end it

        status, payload = self.client.handle_backchannel_logout(self.logout_token())
        self.assertEqual(status, 200)
        self.assertEqual(payload["removed"], 2)
        self.assertIsNone(self.client.session_from(self.cookie_header(a)))
        self.assertIsNone(self.client.session_from(self.cookie_header(b)))
        self.assertIsNotNone(self.client.session_from(self.cookie_header(other)),
                             "an unrelated session must survive")

    def test_a_forged_logout_for_a_live_session_removes_nothing(self):
        """The load-bearing claim of the introspect-instead-of-verify design: anyone can
        mint a syntactically perfect logout token, and it still achieves nothing while
        the IdP says the session is alive."""
        _, _, cookies = self.sign_in(sid="sid-1")
        status, payload = self.client.handle_backchannel_logout(self.logout_token())
        self.assertEqual(status, 400)
        self.assertIsNotNone(self.client.session_from(self.cookie_header(cookies)))

    def test_a_logout_token_from_another_issuer_is_refused(self):
        self.sign_in(sid="sid-1")
        status, _ = self.client.handle_backchannel_logout(self.logout_token(iss="https://evil.example"))
        self.assertEqual(status, 400)

    def test_a_logout_token_carrying_a_nonce_is_refused(self):
        """That is a replayed id_token wearing a hat."""
        self.sign_in(sid="sid-1")
        status, _ = self.client.handle_backchannel_logout(self.logout_token(nonce="abc"))
        self.assertEqual(status, 400)

    def test_a_token_without_the_logout_event_is_refused(self):
        self.sign_in(sid="sid-1")
        status, _ = self.client.handle_backchannel_logout(self.logout_token(events={}))
        self.assertEqual(status, 400)

    def test_junk_is_refused_rather_than_crashing(self):
        for body in ["", "logout_token=", "logout_token=not.a.jwt", "logout_token=onepart"]:
            status, _ = self.client.handle_backchannel_logout(body)
            self.assertEqual(status, 400, body)

    def test_an_unreachable_idp_leaves_the_session_alone(self):
        _, _, cookies = self.sign_in(sid="sid-1")
        del self.idp.sessions["sid-1"]
        self.idp.unreachable = True
        status, _ = self.client.handle_backchannel_logout(self.logout_token())
        self.assertEqual(status, 502)

    def test_a_broken_idp_is_retried_and_a_refusing_one_is_believed(self):
        """Same grading, seen from the other call site.

        A 5xx is nothing to act on, so this asks the IdP to send the ping again. A 4xx
        is the IdP saying it has no such session, which is precisely what a logout ping
        is claiming - so the session goes, and the IdP stops retrying.
        """
        _, _, cookies = self.sign_in(sid="sid-1")
        self.idp.introspect_status = 500
        status, _ = self.client.handle_backchannel_logout(self.logout_token())
        self.assertEqual(status, 502, "a broken IdP must not be taken as a verdict")
        self.assertIsNotNone(self.client.session_from(self.cookie_header(cookies)))

        self.idp.introspect_status = 404
        status, payload = self.client.handle_backchannel_logout(self.logout_token())
        self.assertEqual(status, 200)
        self.assertEqual(payload["removed"], 1)
        self.assertIsNone(self.client.session_from(self.cookie_header(cookies)))


class TestInternalBase(AuthTestCase):
    """Back-channel calls go straight to the container; the browser never does.

    Getting this backwards is invisible in code review and total in production: the
    person's phone would be redirected to `http://yarber-id:8210/authorize`, a name only
    the Docker network can resolve.
    """

    INTERNAL = "http://yarber-id:8210"

    def setUp(self):
        super().setUp()
        self.client = YarberAuthClient(
            issuer=ISSUER, client_id=CLIENT_ID, client_secret=SECRET, redirect_uri=REDIRECT,
            store=self.store, cookie_name="kvk_session", revalidate_sec=300,
            transport=self.idp, now=self.now, internal_base=self.INTERNAL)

    def test_the_browser_is_sent_to_the_public_issuer(self):
        url, _ = self.client.begin_sign_in("/")
        self.assertTrue(url.startswith(ISSUER + "/authorize"), url)
        self.assertNotIn("yarber-id:8210", url)

    def test_the_sign_out_url_is_public_too(self):
        url, _, _ = self.client.begin_sign_out("")
        self.assertTrue(url.startswith(ISSUER + "/logout"), url)

    def test_discovery_and_token_and_introspect_go_internal(self):
        _, _, cookies = self.sign_in()
        self.advance(seconds=301)
        self.client.session_from(self.cookie_header(cookies))
        reached = [url for _, url, _ in self.idp.calls]
        self.assertTrue(any(u.startswith(self.INTERNAL + "/.well-known") for u in reached), reached)
        self.assertIn(self.INTERNAL + "/token", reached)
        self.assertIn(self.INTERNAL + "/introspect", reached)
        self.assertFalse([u for u in reached if u.startswith(ISSUER)],
                         "no back-channel call should have left for the public issuer")

    def test_a_document_claiming_another_issuer_is_refused(self):
        """An internal_base typo pointing at some other service that happens to answer
        must not be accepted as the IdP."""
        self.idp.get_json = lambda url: {"issuer": "https://something-else.example"}
        with self.assertRaises(SignInError) as caught:
            self.client.begin_sign_in("/")
        self.assertEqual(caught.exception.code, "bad_issuer")


class TestHelpers(unittest.TestCase):
    def test_safe_next_refuses_anything_off_this_host(self):
        self.assertEqual(safe_next("/submit.html"), "/submit.html")
        self.assertEqual(safe_next("/"), "/")
        for bad in ["//evil.com", "/\\evil.com", "https://evil.com", "evil.com", None, 42, ""]:
            self.assertEqual(safe_next(bad), "/", bad)

    def test_cookies_survive_a_malformed_header(self):
        self.assertEqual(parse_cookies(None), {})
        self.assertEqual(parse_cookies(""), {})
        self.assertEqual(parse_cookies("a=1; b=2")["b"], "2")

    def test_a_cookie_value_is_url_encoded(self):
        self.assertIn("a%3Db", serialize_cookie("x", "a=b"))

    def test_google_verified_needs_both_a_google_amr_and_a_verified_address(self):
        self.assertTrue(google_verified({"emailVerified": True, "amr": ["google"]}))
        self.assertFalse(google_verified({"emailVerified": False, "amr": ["google"]}))
        self.assertFalse(google_verified({"emailVerified": True, "amr": ["pwd"]}))
        self.assertFalse(google_verified({"emailVerified": True}))
        self.assertFalse(google_verified(None))


class TestStore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.clock = datetime(2026, 8, 7, 12, 0, 0, tzinfo=timezone.utc)
        self.store = JsonSessionStore(os.path.join(self.tmp.name, "s.json"), now=lambda: self.clock)

    def row(self, h, sid="sid", days=30):
        return {"token_hash": h, "sid": sid, "sub": SUB, "claims": {"sub": SUB},
                "created_at": self.clock.isoformat(),
                "expires_at": (self.clock + timedelta(days=days)).isoformat(),
                "revalidate_at": (self.clock + timedelta(seconds=300)).isoformat()}

    def test_a_missing_file_is_no_sessions_not_a_crash(self):
        self.assertIsNone(self.store.get("nope"))

    def test_a_corrupt_file_is_survivable(self):
        with open(self.store.path, "w", encoding="utf-8") as f:
            f.write("{ not json")
        self.assertIsNone(self.store.get("nope"))
        self.store.put(self.row("h1"))
        self.assertIsNotNone(self.store.get("h1"))

    def test_sweep_removes_only_what_expired(self):
        self.store.put(self.row("live", days=30))
        self.store.put(self.row("dead", days=1))
        self.clock = self.clock + timedelta(days=2)
        self.assertEqual(self.store.sweep(), 1)
        self.assertIsNotNone(self.store.get("live"))

    def test_remove_by_sid_takes_every_device_on_it(self):
        self.store.put(self.row("a", sid="x"))
        self.store.put(self.row("b", sid="x"))
        self.store.put(self.row("c", sid="y"))
        self.assertEqual(self.store.remove_by_sid("x"), 2)
        self.assertIsNotNone(self.store.get("c"))


if __name__ == "__main__":
    unittest.main()
