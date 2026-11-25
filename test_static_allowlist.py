"""What the planner's file server is allowed to hand out.

Run with:  python3 -m unittest test_static_allowlist

Written on 2026-09-15 after measuring the live site: this app is a
SimpleHTTPRequestHandler serving /app, so every path no route claimed fell
through to the source tree and the bind-mounted data directory.
`https://kvk.wesyarber.net/data/confirmations.json` answered 200 with 95
players, 36 real email addresses, and all 95 confirm tokens -- the token being
the entire authorization for `/confirm?pid=...&k=...`, so anyone who fetched
that file could flip any player's combat-day answer. `/data/sessions.json`,
`/data/editors.json`, `/data/` as an index, and `/server.py` were public too.

These tests are about the CLASS of mistake, not those five paths: the
interesting cases below are the ones that reach a forbidden file by a spelling
the allowlist never sees -- percent-encoding, traversal, a query string, a
trailing slash.
"""

import os
import unittest

import server


class StaticRelpathTest(unittest.TestCase):
    """Resolution happens before the decision, or the decision is bypassable."""

    ROOT = "/app"

    def rel(self, path):
        return server.static_relpath(path, self.ROOT)

    def test_a_plain_file(self):
        self.assertEqual(self.rel("/app.js"), "app.js")

    def test_the_root_is_the_directory_itself(self):
        self.assertEqual(self.rel("/"), ".")

    def test_a_query_string_is_not_part_of_the_path(self):
        # Every asset on both pages is loaded with ?v=N, so an allowlist that
        # compared the raw request line would refuse all of them.
        self.assertEqual(self.rel("/styles.css?v=5"), "styles.css")

    def test_a_fragment_is_not_part_of_the_path(self):
        self.assertEqual(self.rel("/index.html#top"), "index.html")

    def test_percent_encoding_is_decoded_first(self):
        # /%64ata/sessions.json is /data/sessions.json to the file server.
        self.assertEqual(self.rel("/%64ata/sessions.json"), "data/sessions.json")

    def test_traversal_is_collapsed_first(self):
        self.assertEqual(self.rel("/avatars/../data/sessions.json"),
                         "data/sessions.json")

    def test_no_spelling_of_the_request_line_escapes_the_root(self):
        # translate_path DROPS '..' rather than resolving it, so a traversal
        # lands back inside the root under a name the allowlist then refuses.
        # This is what makes it safe for static_allowed to have no escape case.
        for path in ("/../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd",
                     "/..%2f..%2fetc/passwd", "//../etc/passwd",
                     "/a/../../../../etc/passwd", "/.."):
            with self.subTest(path=path):
                rel = self.rel(path)
                self.assertFalse(rel.startswith(".."), f"{path} escaped as {rel}")

    def test_a_space_in_a_filename_survives(self):
        self.assertEqual(self.rel("/1522%20KvK%204%20Combat%20Day%20%20(Answers)%20-%20Answers.csv"),
                         "1522 KvK 4 Combat Day  (Answers) - Answers.csv")


class StaticAllowedTest(unittest.TestCase):
    def allowed(self, path, root="/app"):
        return server.static_allowed(server.static_relpath(path, root))

    # --- what the pages actually load, all of which must keep working --------

    def test_every_page_asset_is_allowed(self):
        for path in ("/", "/index.html", "/submit.html", "/styles.css?v=5",
                     "/submit.css?v=3", "/app.js?v=17", "/submit.js?v=11",
                     "/landing.js?v=2", "/scheduling.js?v=2",
                     "/translations.js?v=2", "/i18n.js?v=2", "/i18n-dom.js?v=1",
                     "/avatars.js?v=1", "/combat_day_answers.csv"):
            with self.subTest(path=path):
                self.assertTrue(self.allowed(path))

    def test_a_player_avatar_is_allowed(self):
        self.assertTrue(self.allowed("/avatars/224454209.png"))

    def test_a_vendored_font_is_allowed(self):
        self.assertTrue(self.allowed("/vendor/outfit-v11/font.css"))
        self.assertTrue(self.allowed("/vendor/outfit-v11/QGYsz.woff2"))

    def test_the_shared_sign_in_widget_is_allowed(self):
        self.assertTrue(self.allowed("/vendor/yarber/auth/widget.js"))

    # --- what was public and must not be ------------------------------------

    def test_the_leaked_files_are_refused(self):
        for path in ("/data/confirmations.json", "/data/sessions.json",
                     "/data/editors.json", "/data/roster.json",
                     "/data/account_links.json", "/data/global_schedule.json",
                     "/data/archives/", "/data/", "/submissions.json",
                     "/players_cache.json", "/server.py", "/yarber_auth.py",
                     "/deploy.sh", "/Dockerfile"):
            with self.subTest(path=path):
                self.assertFalse(self.allowed(path))

    def test_the_test_suite_itself_is_refused(self):
        # The image does not carry these, but the dev server runs from a
        # directory that does, and "it 404s in production" is not a policy.
        self.assertFalse(self.allowed("/test_static_allowlist.py"))
        self.assertFalse(self.allowed("/mutation_sweep.py"))

    def test_traversal_cannot_reach_a_refused_file(self):
        self.assertFalse(self.allowed("/avatars/../data/sessions.json"))
        self.assertFalse(self.allowed("/vendor/yarber/../../server.py"))

    def test_percent_encoding_cannot_reach_a_refused_file(self):
        self.assertFalse(self.allowed("/%64ata/sessions.json"))
        self.assertFalse(self.allowed("/data/%73essions.json"))

    def test_escaping_the_root_entirely_is_refused(self):
        self.assertFalse(self.allowed("/../../etc/passwd"))

    def test_a_directory_is_never_listed_except_the_root(self):
        # SimpleHTTPRequestHandler generates an index for any directory with no
        # index.html in it, which is how /data/ became a menu of the leak.
        self.assertFalse(self.allowed("/data"))
        self.assertFalse(self.allowed("/avatars/"))
        self.assertFalse(self.allowed("/vendor/"))

    # --- the allowlisted DIRECTORIES are still typed -------------------------

    def test_a_stray_file_in_an_allowed_directory_is_still_refused(self):
        # The point of pinning each directory to its extensions: a backup, a
        # note or a data file dropped into avatars/ or vendor/ is not public
        # just because its neighbors are.
        self.assertFalse(self.allowed("/avatars/notes.json"))
        self.assertFalse(self.allowed("/vendor/secrets.env"))
        self.assertFalse(self.allowed("/vendor/outfit-v11/source.py"))

    def test_a_prefix_match_is_not_a_directory_match(self):
        # "vendorX/" starts with neither "vendor/" nor anything else allowed.
        self.assertFalse(self.allowed("/vendor-backup/dump.json"))

    def test_an_allowed_directory_name_nested_deeper_is_not_allowed(self):
        # Found by the mutation sweep: matching the prefix ANYWHERE in the path
        # rather than at its start survived every other test here. It would make
        # a whole refused subtree public the moment anything inside it happened
        # to be called avatars/ or vendor/ - and data/archives/ is exactly the
        # kind of place a dated copy of the avatars directory ends up.
        self.assertFalse(self.allowed("/data/archives/avatars/224454209.png"))
        self.assertFalse(self.allowed("/data/vendor/dump.js"))
        self.assertFalse(self.allowed("/_codebak/vendor/old.css"))


class AllowlistMatchesTheRepoTest(unittest.TestCase):
    """The allowlist and the pages cannot drift apart silently."""

    HERE = os.path.dirname(os.path.abspath(__file__))

    def test_every_asset_the_pages_reference_is_allowed_and_present(self):
        import re
        refs = set()
        for page in ("index.html", "submit.html"):
            with open(os.path.join(self.HERE, page), encoding="utf-8") as f:
                html = f.read()
            for ref in re.findall(r'(?:src|href)="([^":]+\.(?:js|css))(?:\?v=\d+)?"', html):
                refs.add(ref)
        self.assertTrue(refs, "found no assets at all -- the regex stopped matching")
        # A root-relative ref is a route the app answers out of memory rather
        # than a file the static server ever sees -- /auth/widget.js and
        # /auth/widget.css are served by yarber_auth.AuthRoutes. deploy.sh
        # makes the same split. Named explicitly so that a NEW absolute ref
        # cannot quietly exempt itself from this check.
        app_served = {r for r in refs if r.startswith("/")}
        self.assertEqual(app_served, {"/auth/widget.js", "/auth/widget.css"},
                         "a page grew an absolute asset ref -- is it really a route?")
        for ref in sorted(refs - app_served):
            with self.subTest(ref=ref):
                self.assertTrue(server.static_allowed(server.static_relpath("/" + ref, "/app")),
                                f"{ref} is loaded by a page but the allowlist refuses it")
                self.assertTrue(os.path.exists(os.path.join(self.HERE, ref)),
                                f"{ref} is loaded by a page but is not in this directory")

    def test_no_data_file_is_reachable(self):
        for name in sorted(os.listdir(os.path.join(self.HERE, "data"))):
            with self.subTest(name=name):
                self.assertFalse(
                    server.static_allowed(server.static_relpath("/data/" + name, "/app")))


class ImmutableVendorTest(unittest.TestCase):
    """Only a version-stamped vendor directory may be cached."""

    def match(self, path):
        return bool(server.IMMUTABLE_VENDOR_RE.match(
            server.static_relpath(path, "/app") or ""))

    def test_a_versioned_vendor_directory_is_immutable(self):
        self.assertTrue(self.match("/vendor/outfit-v11/font.css"))
        self.assertTrue(self.match("/vendor/fira-code-v27/x.woff2"))

    def test_an_unversioned_vendor_directory_is_not(self):
        # vendor/yarber/ is re-synced in place from yarber-shared, so its bytes
        # DO change at a fixed path. Caching it for a year would pin a stale
        # sign-in widget onto every returning player.
        self.assertFalse(self.match("/vendor/yarber/auth/widget.js"))

    def test_an_ordinary_asset_is_not_immutable(self):
        self.assertFalse(self.match("/styles.css?v=5"))
        self.assertFalse(self.match("/api/submissions"))
        self.assertFalse(self.match("/"))


class ServedOverHttpTest(unittest.TestCase):
    """The allowlist as the running server applies it, not as a function.

    A correct `static_allowed` that nothing calls is a green suite and a live
    leak, so these boot the real ProxyHandler against a throwaway directory and
    ask it over a socket. HEAD is asked separately for a reason: do_HEAD does
    not go through do_GET, so a guard placed in do_GET would leave HEAD
    answering 200 with a Content-Length -- which confirms the file exists and
    how big it is to anyone probing.
    """

    @classmethod
    def setUpClass(cls):
        import functools
        import http.server
        import tempfile
        import threading

        cls.tmp = tempfile.TemporaryDirectory()
        root = cls.tmp.name
        os.makedirs(os.path.join(root, "data"))
        os.makedirs(os.path.join(root, "vendor", "outfit-v11"))
        with open(os.path.join(root, "index.html"), "w") as f:
            f.write("<!doctype html><title>planner</title>")
        with open(os.path.join(root, "app.js"), "w") as f:
            f.write("// app")
        with open(os.path.join(root, "server.py"), "w") as f:
            f.write("# the source")
        with open(os.path.join(root, "data", "confirmations.json"), "w") as f:
            f.write('{"1":{"token":"leaked","email":"someone@example.com"}}')
        with open(os.path.join(root, "vendor", "outfit-v11", "font.css"), "w") as f:
            f.write("@font-face{}")

        handler = functools.partial(server.ProxyHandler, directory=root)
        cls.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)
        cls.tmp.cleanup()

    def request(self, path, method="GET"):
        import urllib.error
        import urllib.request
        url = f"http://127.0.0.1:{self.port}{path}"
        req = urllib.request.Request(url, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as response:
                return response.status, response.read(), dict(response.headers)
        except urllib.error.HTTPError as err:
            return err.code, err.read(), dict(err.headers)

    def test_an_allowed_asset_is_served(self):
        status, body, _ = self.request("/app.js?v=17")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"// app")

    def test_the_root_still_serves_the_page(self):
        status, body, _ = self.request("/")
        self.assertEqual(status, 200)
        self.assertIn(b"planner", body)

    def test_the_leaked_data_file_is_404_and_empty(self):
        status, body, _ = self.request("/data/confirmations.json")
        self.assertEqual(status, 404)
        self.assertNotIn(b"leaked", body)
        self.assertNotIn(b"someone@example.com", body)

    def test_the_source_is_404(self):
        status, body, _ = self.request("/server.py")
        self.assertEqual(status, 404)
        self.assertNotIn(b"the source", body)

    def test_head_cannot_confirm_a_refused_file(self):
        status, _, headers = self.request("/data/confirmations.json", method="HEAD")
        self.assertEqual(status, 404)
        # A 200 with a Content-Length would report the file's exact size.
        self.assertNotIn("Last-Modified", headers)

    def test_the_data_directory_is_not_listed(self):
        status, body, _ = self.request("/data/")
        self.assertEqual(status, 404)
        self.assertNotIn(b"confirmations.json", body)

    def test_traversal_over_the_wire_is_refused(self):
        status, body, _ = self.request("/avatars/../data/confirmations.json")
        self.assertEqual(status, 404)
        self.assertNotIn(b"leaked", body)

    def test_percent_encoding_over_the_wire_is_refused(self):
        status, body, _ = self.request("/%64ata/confirmations.json")
        self.assertEqual(status, 404)
        self.assertNotIn(b"leaked", body)

    def test_a_versioned_vendor_asset_is_cached_for_a_year(self):
        status, _, headers = self.request("/vendor/outfit-v11/font.css")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"],
                         "public, max-age=31536000, immutable")
        # The no-store companions must not ride along and contradict it.
        self.assertNotIn("Pragma", headers)
        self.assertNotIn("Expires", headers)

    def test_a_vendored_font_is_served_as_a_font(self):
        # python 3.12's mimetypes table has no .woff2 entry, so the image would
        # otherwise serve these as application/octet-stream.
        import mimetypes
        self.assertEqual(mimetypes.guess_type("x.woff2")[0], "font/woff2")

    def test_everything_else_is_still_no_store(self):
        status, _, headers = self.request("/app.js")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"],
                         "no-cache, no-store, must-revalidate")


if __name__ == "__main__":
    unittest.main()
