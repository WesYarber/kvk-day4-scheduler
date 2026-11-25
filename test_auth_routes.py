"""The /auth/* routes, including the ones that keep sign-in inside the page.

Run with:  python3 -m unittest test_auth_routes

These drive `AuthRoutes` directly rather than booting the planner, because that is
where every decision the popup flow adds actually lives - the popup-versus-redirect
branch, the `via=` allowlist, the COOP header, the asset allowlist. The client half
(PKCE, the token exchange, sessions) is covered in test_yarber_auth.py.

The one thing no test here can catch is stated in the module it tests: a
Cross-Origin-Opener-Policy of `same-origin` anywhere along the sign-in route severs
`window.opener`, and every signal the popup can give the page then lies. That only
appears in a real browser. What is testable is that we serve `unsafe-none` ourselves,
and that is asserted below.
"""

import json
import os
import urllib.parse
import unittest

from test_yarber_auth import CLIENT_ID, ISSUER, REDIRECT, SUB, AuthTestCase, jwt
from yarber_auth import AuthRoutes

# Same hostname as REDIRECT on purpose: an app whose public URL and whose
# registered redirect_uri disagree is the broken case, not the fixture.
ORIGIN = "https://kvk.example.net"


class RoutesTestCase(AuthTestCase):
    def setUp(self):
        super().setUp()
        self.routes = self.make_routes()

    def make_routes(self, client="default", **kw):
        return AuthRoutes(
            self.client if client == "default" else client,
            ORIGIN,
            account_url=ISSUER + "/account",
            asset_dir=os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor", "yarber"),
            **kw
        )

    def get(self, path, cookie_header="", routes=None, host="kvk.example.net"):
        url = urllib.parse.urlparse(path)
        return (routes or self.routes).handle("GET", url.path, url.query, cookie_header,
                                              host=host)

    @staticmethod
    def header(res, name):
        for key, value in res.headers:
            if key.lower() == name.lower():
                return value
        return None

    @staticmethod
    def headers(res, name):
        return [v for k, v in res.headers if k.lower() == name.lower()]

    @staticmethod
    def body(res):
        return res.body.decode("utf-8")

    def start_then_come_back(self, start_path):
        """Follow /auth/start all the way to the answer /auth/callback gives."""
        started = self.get(start_path)
        self.assertEqual(started.status, 302)
        code, state = self.idp.issue_code(self.header(started, "Location"))
        jar = self.cookie_header(self.headers(started, "Set-Cookie"))
        query = urllib.parse.urlencode({"code": code, "state": state})
        return started, self.get("/auth/callback?" + query, jar)


class TestPopupState(RoutesTestCase):
    """The popup flag rides in the SIGNED state, not on the callback URL - the callback
    is registered by hand at the IdP and matched exactly, so it cannot vary."""

    def test_a_popup_sign_in_comes_back_marked_as_one(self):
        _user, _next, _cookies, popup = self.sign_in_popup(popup=True)
        self.assertTrue(popup)

    def test_an_ordinary_sign_in_does_not(self):
        _user, _next, _cookies, popup = self.sign_in_popup(popup=False)
        self.assertFalse(popup)

    def test_the_callback_url_never_varies(self):
        for popup in (True, False):
            url, _ = self.client.begin_sign_in("/", popup=popup)
            q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            self.assertEqual(q["redirect_uri"], [REDIRECT])
            self.assertNotIn("popup", q)


class TestIdpHint(RoutesTestCase):
    def test_via_google_skips_the_chooser(self):
        res = self.get("/auth/start?popup=1&via=google")
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.header(res, "Location")).query)
        self.assertEqual(q["idp_hint"], ["google"])

    def test_a_hint_we_did_not_write_is_dropped(self):
        # This value becomes a query parameter on the IdP. Passing an arbitrary string
        # through is how somebody gets to try making it a URL.
        res = self.get("/auth/start?via=https://evil.example/steal")
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.header(res, "Location")).query)
        self.assertNotIn("idp_hint", q)

    def test_no_hint_at_all_is_the_default(self):
        res = self.get("/auth/start")
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.header(res, "Location")).query)
        self.assertNotIn("idp_hint", q)


class TestCallback(RoutesTestCase):
    def test_a_popup_gets_a_page_that_reports_back_not_a_redirect(self):
        _started, res = self.start_then_come_back("/auth/start?popup=1&next=/schedule")
        self.assertEqual(res.status, 200)
        body = self.body(res)
        self.assertIn('data-yarber-auth-result="signed-in"', body)
        self.assertIn("widget.js", body)
        # The session cookie is still set here - the page reports a sign-in that has
        # already happened, it does not cause one.
        self.assertTrue(any(c.startswith("kvk_session=") for c in self.headers(res, "Set-Cookie")))

    def test_the_popup_page_knows_where_they_were(self):
        # A window that cannot reach its opener, or that the browser refuses to close -
        # which on iOS is every one of them, since every popup there is a tab - goes
        # here instead of sitting on "you can close this window". Without the path it
        # would land them on the front page rather than where they pressed sign in.
        _started, res = self.start_then_come_back("/auth/start?popup=1&next=/schedule")
        body = self.body(res)
        self.assertIn('data-yarber-auth-next="/schedule"', body)
        self.assertIn('href="/schedule"', body)

    def test_a_next_that_leaves_the_site_never_survives_the_round_trip(self):
        # Belt: the signed state carries `next` through safe_next on the way in, so by
        # the time the popup page is rendered it is already a path on this app.
        _started, res = self.start_then_come_back("/auth/start?popup=1&next=//evil.example/")
        body = self.body(res)
        self.assertIn('data-yarber-auth-next="/"', body)
        self.assertNotIn("evil.example", body)

    def test_the_popup_page_refuses_one_on_its_own_account(self):
        # Braces: what goes on that attribute becomes a location.replace on the one
        # page somebody is guaranteed to be signed in on. It does not get to assume
        # whoever called it already checked.
        for bad in ("//evil.example/", "/\\evil.example", "https://evil.example",
                    "javascript:alert(1)"):
            self.assertIn('data-yarber-auth-next="/"',
                          self.routes.popup_page("signed-in", next_path=bad))
        self.assertIn('data-yarber-auth-next="/schedule"',
                      self.routes.popup_page("signed-in", next_path="/schedule"))

    def test_an_ordinary_sign_in_still_redirects_where_it_was_going(self):
        _started, res = self.start_then_come_back("/auth/start?next=/schedule")
        self.assertEqual(res.status, 302)
        self.assertEqual(self.header(res, "Location"), "/schedule")

    def test_the_popup_page_stays_in_its_opener_context(self):
        # COOP: same-origin here would sever window.opener, the message would never
        # arrive, and popup.closed would read true the moment the window navigated.
        _started, res = self.start_then_come_back("/auth/start?popup=1")
        self.assertEqual(self.header(res, "Cross-Origin-Opener-Policy"), "unsafe-none")

    def test_the_popup_page_carries_no_inline_script(self):
        # The estate serves script-src 'self' with no unsafe-inline, so an inline
        # handler would be dropped in silence and the window would just sit there.
        _started, res = self.start_then_come_back("/auth/start?popup=1")
        body = self.body(res)
        self.assertIn('<script src="/auth/widget.js"></script>', body)
        self.assertNotIn("onload=", body)
        self.assertNotIn("<script>", body)

    def test_a_failure_in_the_popup_is_reported_in_the_popup(self):
        started = self.get("/auth/start?popup=1")
        jar = self.cookie_header(self.headers(started, "Set-Cookie"))
        res = self.get("/auth/callback?" + urllib.parse.urlencode(
            {"error": "access_denied", "error_description": "no thanks"}), jar)
        self.assertEqual(res.status, 400)
        self.assertIn('data-yarber-auth-result="error"', self.body(res))

    def test_a_failure_outside_the_popup_is_an_ordinary_page(self):
        started = self.get("/auth/start")
        jar = self.cookie_header(self.headers(started, "Set-Cookie"))
        res = self.get("/auth/callback?" + urllib.parse.urlencode({"error": "access_denied"}), jar)
        self.assertEqual(res.status, 400)
        self.assertNotIn("data-yarber-auth-result", self.body(res))

    def test_the_failure_message_is_escaped(self):
        started = self.get("/auth/start?popup=1")
        jar = self.cookie_header(self.headers(started, "Set-Cookie"))
        res = self.get("/auth/callback?" + urllib.parse.urlencode(
            {"error": "access_denied", "error_description": '<script>alert(1)</script>'}), jar)
        body = self.body(res)
        self.assertNotIn("<script>alert", body)
        self.assertIn("&lt;script&gt;", body)


class TestMe(RoutesTestCase):
    def test_nobody_is_signed_out(self):
        res = self.get("/auth/me")
        self.assertEqual(json.loads(self.body(res)),
                         {"signedIn": False, "accountUrl": ISSUER + "/account", "canSignIn": True})

    def test_a_signed_in_person_is_named(self):
        _user, _next, cookies = self.sign_in()
        res = self.get("/auth/me", self.cookie_header(cookies))
        payload = json.loads(self.body(res))
        self.assertTrue(payload["signedIn"])
        self.assertEqual(payload["user"]["sub"], SUB)
        self.assertEqual(payload["user"]["email"], "wes@example.net")

    def test_it_is_never_cached(self):
        # An unhashed URL behind Cloudflare whose answer differs per person. A cached
        # /auth/me is one person's name shown to another.
        self.assertEqual(self.header(self.get("/auth/me"), "Cache-Control"), "no-store")

    def test_an_app_with_a_second_session_shape_answers_for_it_too(self):
        # The planner still honors a pre-cutover pt_session. Without this the menu says
        # "sign in" to somebody who is demonstrably signed in.
        routes = self.make_routes(resolve_user=lambda ch: (
            {"sub": "legacy-1", "email": "old@example.net", "name": "Legacy"}
            if "pt_session=" in ch else None))
        payload = json.loads(self.body(self.get("/auth/me", "pt_session=abc", routes)))
        self.assertTrue(payload["signedIn"])
        self.assertEqual(payload["user"]["sub"], "legacy-1")
        self.assertFalse(json.loads(self.body(self.get("/auth/me", "", routes)))["signedIn"])

    def test_it_answers_even_when_sign_in_is_not_configured(self):
        routes = self.make_routes(client=None, resolve_user=lambda ch: None)
        self.assertFalse(json.loads(self.body(self.get("/auth/me", "", routes)))["signedIn"])


class TestCanSignIn(RoutesTestCase):
    """`canSignIn` on /auth/me: whether a person could actually sign in HERE.

    The finding this exists to answer, filed 2026-09-20: a registered redirect_uri that
    answers is not the same as a door somebody can use. An app that consolidated two
    hostnames onto one process served /auth/callback perfectly on both while the page
    hid its sign-in button on one of them, and every HTTP-level check on the estate
    passed. Only a screenshot caught it. So the app says so itself.
    """

    def me(self, host, routes=None, cookie_header=""):
        return json.loads(self.body(self.get("/auth/me", cookie_header, routes, host=host)))

    def test_the_door_we_registered_is_a_door_you_can_use(self):
        self.assertIs(self.me("kvk.example.net")["canSignIn"], True)

    def test_a_hostname_the_sign_in_would_not_come_back_to_says_so(self):
        # A second hostname on the same process. Sign-in begun here lands on
        # kvk.example.net, so this door is shut - and it can say which it is.
        self.assertIs(self.me("old-planner.example.net")["canSignIn"], False)

    def test_it_is_a_real_json_boolean(self):
        # The grader compares with `is True` / `is False`. A string "true" or a 1 is
        # read as UNGRADED rather than coerced, deliberately: coercing means stating a
        # confident opinion about a field nobody understood.
        for host in ("kvk.example.net", "elsewhere.example.net"):
            raw = self.body(self.get("/auth/me", host=host))
            self.assertRegex(raw, r'"canSignIn":\s*(true|false)')

    def test_it_ignores_the_port_the_proxy_speaks_to_us_on(self):
        # Behind nginx the app sees http and its own container port, never the
        # https/443 the browser used. Comparing origins would answer False for every
        # correctly proxied app on this estate.
        self.assertIs(self.me("kvk.example.net:8090")["canSignIn"], True)

    def test_a_host_of_a_different_case_is_the_same_host(self):
        self.assertIs(self.me("KVK.Example.NET")["canSignIn"], True)

    def test_a_request_that_named_no_host_says_nothing_rather_than_no(self):
        # Absent, never null: a reader coerces a null to False, which is the one value
        # it cannot tell apart from a measurement. An absent field grades as UNGRADED.
        payload = self.me("")
        self.assertNotIn("canSignIn", payload)
        self.assertNotIn("null", self.body(self.get("/auth/me", host="")))

    def test_a_signed_in_person_is_told_too(self):
        # The field is about the door, not about the visitor, so it is on both answers.
        _user, _next, cookies = self.sign_in()
        payload = self.me("kvk.example.net", cookie_header=self.cookie_header(cookies))
        self.assertTrue(payload["signedIn"])
        self.assertIs(payload["canSignIn"], True)

    def test_an_app_with_no_idp_client_at_all_says_no(self):
        # YARBER_ID_CLIENT_SECRET unset: /auth/start answers 503, so nobody can sign in
        # here. That is measured, not guessed, and False is the honest answer.
        routes = self.make_routes(client=None, resolve_user=lambda ch: None)
        self.assertIs(self.me("kvk.example.net", routes)["canSignIn"], False)

    def test_an_app_serving_two_hostnames_can_answer_for_itself(self):
        both = {"kvk.example.net", "planner.example.net"}
        routes = self.make_routes(can_sign_in=lambda host: host.split(":")[0] in both)
        self.assertIs(self.me("planner.example.net", routes)["canSignIn"], True)
        self.assertIs(self.me("nope.example.net", routes)["canSignIn"], False)

    def test_an_explicit_answer_beats_the_hostname_guess(self):
        routes = self.make_routes(can_sign_in=False)
        self.assertIs(self.me("kvk.example.net", routes)["canSignIn"], False)
        routes = self.make_routes(client=None, resolve_user=lambda ch: None, can_sign_in=True)
        self.assertIs(self.me("anything.example.net", routes)["canSignIn"], True)

    def test_a_malformed_host_is_not_a_hostname(self):
        # An unclosed bracket makes urlsplit raise rather than return nothing.
        self.assertNotIn("canSignIn", self.me("[::1"))


class TestSignOut(RoutesTestCase):
    def test_the_popup_is_sent_to_our_own_landing_page(self):
        _user, _next, cookies = self.sign_in()
        res = self.get("/auth/signout?popup=1", self.cookie_header(cookies))
        self.assertEqual(res.status, 302)
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.header(res, "Location")).query)
        self.assertEqual(q["post_logout_redirect_uri"], [ORIGIN + "/auth/done"])

    def test_an_ordinary_sign_out_comes_back_to_the_site(self):
        _user, _next, cookies = self.sign_in()
        res = self.get("/auth/signout", self.cookie_header(cookies))
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.header(res, "Location")).query)
        self.assertEqual(q["post_logout_redirect_uri"], [ORIGIN + "/"])

    def test_signing_out_drops_the_cookie_and_the_session(self):
        _user, _next, cookies = self.sign_in()
        jar = self.cookie_header(cookies)
        res = self.get("/auth/signout?popup=1", jar)
        self.assertTrue(any("kvk_session=" in c and "Max-Age=0" in c
                            for c in self.headers(res, "Set-Cookie")))
        self.assertIsNone(self.client.session_from(jar))

    def test_the_landing_page_says_signed_out_and_keeps_its_opener(self):
        res = self.get("/auth/done")
        self.assertIn('data-yarber-auth-result="signed-out"', self.body(res))
        self.assertEqual(self.header(res, "Cross-Origin-Opener-Policy"), "unsafe-none")

    def test_the_landing_page_sends_them_wherever_this_app_sends_signed_out_people(self):
        # A window that cannot close itself goes there instead of standing open.
        bye = self.make_routes(signed_out_redirect="/goodbye")
        res = self.get("/auth/done", routes=bye)
        self.assertIn('data-yarber-auth-next="/goodbye"', self.body(res))
        self.assertIn('href="/goodbye"', self.body(res))


class TestAssets(RoutesTestCase):
    def test_the_widget_serves_itself(self):
        res = self.get("/auth/widget.js")
        self.assertEqual(res.status, 200)
        self.assertIn("javascript", self.header(res, "Content-Type"))
        self.assertIn("data-yarber-auth", self.body(res))

    def test_the_stylesheet_too(self):
        res = self.get("/auth/widget.css")
        self.assertIn("text/css", self.header(res, "Content-Type"))
        self.assertIn(".ya-panel", self.body(res))

    def test_they_are_never_cached(self):
        # Unhashed filenames behind Cloudflare, whose default edge TTL for .js and .css
        # is four hours and whose cache this box cannot purge.
        self.assertEqual(self.header(self.get("/auth/widget.js"), "Cache-Control"), "no-store")

    def test_only_these_two_files_are_reachable(self):
        # An allowlist, not a path join: the name arrives off the URL.
        for path in ("/auth/../server.py", "/auth/server.py", "/auth/widget.js.map",
                     "/auth/%2e%2e/server.py"):
            self.assertIsNone(self.get(path), path)

    def test_the_assets_serve_without_an_idp_client(self):
        # The menu's own files must load even when sign-in is not configured, or the
        # page has an unstyled button that does nothing and says nothing.
        routes = self.make_routes(client=None)
        self.assertEqual(self.get("/auth/widget.js", routes=routes).status, 200)


class TestDispatch(RoutesTestCase):
    def test_it_declines_paths_that_are_not_ours(self):
        for path in ("/", "/api/me", "/authorize", "/authx/start"):
            self.assertIsNone(self.get(path), path)

    def test_head_is_treated_as_get(self):
        res = self.routes.handle("HEAD", "/auth/me", "", "")
        self.assertEqual(res.status, 200)

    def test_starting_a_sign_in_without_a_client_says_so(self):
        res = self.get("/auth/start", routes=self.make_routes(client=None))
        self.assertEqual(res.status, 503)
        self.assertIn("not configured", self.body(res))

    def test_the_backchannel_logout_still_arrives(self):
        _user, _next, cookies = self.sign_in()
        del self.idp.sessions["sid-1"]  # the IdP now says that session is gone
        body = urllib.parse.urlencode({"logout_token": jwt(
            {"iss": ISSUER, "aud": CLIENT_ID, "sid": "sid-1",
             "events": {"http://schemas.openid.net/event/backchannel-logout": {}}})})
        res = self.routes.handle("POST", "/auth/backchannel-logout", "", "", body)
        self.assertEqual(res.status, 200)
        self.assertIsNone(self.client.session_from(self.cookie_header(cookies)))


class TestTheHostReachesTheRoutes(unittest.TestCase):
    """The wiring, not the rule.

    `canSignIn` is computed from the hostname the browser actually asked for, so it is
    only as good as the Host header reaching `AuthRoutes.handle`. Every other test in
    this file drives the routes directly and would stay green if `server.py` stopped
    forwarding it - and the live answer would quietly lose the field, which grades as
    UNGRADED: nothing watching whether a person can sign in.
    """

    def forward(self, headers):
        import server

        seen = {}

        class Spy:
            def handle(self, method, path, query_string="", cookie_header="", body=b"",
                       host=""):
                seen.update(method=method, path=path, host=host)
                return None

        original = server.auth_routes
        server.auth_routes = Spy()
        try:
            handler = object.__new__(server.ProxyHandler)
            handler.headers = headers
            server.ProxyHandler._try_auth_routes(
                handler, "GET", urllib.parse.urlparse("/auth/me"))
        finally:
            server.auth_routes = original
        return seen

    def test_the_host_header_is_handed_to_the_auth_routes(self):
        seen = self.forward({"Host": "kvk.wesyarber.net", "Cookie": ""})
        self.assertEqual(seen["host"], "kvk.wesyarber.net")

    def test_a_request_with_no_host_forwards_nothing_rather_than_failing(self):
        self.assertEqual(self.forward({})["host"], "")


if __name__ == "__main__":
    unittest.main()
