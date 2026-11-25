"""Player ID verification - the fallback that keeps signup working when
kingshot.net's /api/player-info is down.

Run with:  python3 -m unittest test_player_lookup

On 2026-08-11 player-info answered every lookup with PLAYER_API_UNAVAILABLE, and
because it was the only thing that could confirm a player who is not already in
our CSV, cache or roster, the submission form told every new player "Invalid
Player ID". The whole point of the code under test is the three-way answer:
exists / missing / unknown. Collapsing "unknown" into "missing" is the bug, so
most of what is asserted here is that an inconclusive upstream stays inconclusive
all the way to the player's screen.

These drive the parsing and the retry/caching logic directly. Nothing here talks
to the network: probe_player_once is the seam, and it is stubbed.
"""

import unittest

import server


# Real response bodies, captured from kingshot.net on 2026-08-11.
REAL_PLAYER = {
    "status": "fail", "data": None,
    "message": "Gift code not found or invalid.",
    "meta": {"code": "VALIDATION_ERROR", "errorKey": "GIFT_CODE_NOT_FOUND", "details": None},
}
FAKE_PLAYER = {
    "status": "fail", "data": None,
    "message": "Please check whether the Player ID and Kingdom are correct.",
    "meta": {"code": "VALIDATION_ERROR", "errorKey": "PLAYER_OR_KINGDOM_INVALID", "details": None},
}
API_DOWN = {
    "status": "fail", "data": None,
    "message": "Unknown player info error.",
    "meta": {"code": "VALIDATION_ERROR", "errorKey": "PLAYER_API_UNAVAILABLE", "details": None},
}


class VerdictParsingTest(unittest.TestCase):
    """player_verdict_from_redeem: what a redemption response says about the PLAYER."""

    def test_code_rejected_means_the_player_was_accepted(self):
        # The API validates the player before the code, so any complaint about
        # the code is proof it got past the player.
        self.assertEqual(server.player_verdict_from_redeem(REAL_PLAYER), "exists")

    def test_player_rejected(self):
        self.assertEqual(server.player_verdict_from_redeem(FAKE_PLAYER), "missing")

    def test_upstream_outage_is_not_a_verdict_about_the_player(self):
        # The regression this whole module exists for.
        self.assertEqual(server.player_verdict_from_redeem(API_DOWN), "unknown")

    def test_every_code_complaint_clears_the_player(self):
        for key in ("GIFT_CODE_EXPIRED", "GIFT_CODE_ALREADY_REDEEMED",
                    "GIFT_CODE_MAX_USE_REACHED", "MAX_USE_REACHED",
                    "CODE_EXPIRED", "ALREADY_REDEEMED", "INVALID_CODE"):
            with self.subTest(key=key):
                payload = {"status": "fail", "meta": {"errorKey": key}}
                self.assertEqual(server.player_verdict_from_redeem(payload), "exists")

    def test_our_own_malformed_request_is_never_blamed_on_the_player(self):
        # These mean we failed to send a field. Reading them as "missing" would
        # tell a real player their ID is bad because of a bug on our side.
        for key in ("MISSING_PLAYER_ID", "MISSING_GIFT_CODE", "MISSING_KINGDOM_ID"):
            with self.subTest(key=key):
                payload = {"status": "fail", "meta": {"errorKey": key}}
                self.assertEqual(server.player_verdict_from_redeem(payload), "unknown")

    def test_rate_limiting_is_not_a_verdict(self):
        payload = {"status": "fail", "meta": {"errorKey": "RATE_LIMITED"}}
        self.assertEqual(server.player_verdict_from_redeem(payload), "unknown")

    def test_unrecognized_error_key_is_unknown_not_missing(self):
        # An errorKey upstream invents tomorrow must fail open, not lock players out.
        payload = {"status": "fail", "meta": {"errorKey": "SOME_NEW_KEY_2027"}}
        self.assertEqual(server.player_verdict_from_redeem(payload), "unknown")

    def test_error_key_is_matched_case_insensitively(self):
        payload = {"status": "fail", "meta": {"errorKey": "player_or_kingdom_invalid"}}
        self.assertEqual(server.player_verdict_from_redeem(payload), "missing")

    def test_message_text_is_ignored(self):
        # Both real responses name the player ID in the message, which is exactly
        # why substring sniffing used to mark valid players invalid.
        payload = {"status": "fail",
                   "message": "Please check whether the Player ID and Kingdom are correct.",
                   "meta": {"errorKey": "GIFT_CODE_NOT_FOUND"}}
        self.assertEqual(server.player_verdict_from_redeem(payload), "exists")

    def test_success_means_the_player_is_real(self):
        self.assertEqual(server.player_verdict_from_redeem({"status": "success"}), "exists")

    def test_garbage_input(self):
        for payload in (None, "", [], 7, {}, {"meta": None}, {"meta": {}}):
            with self.subTest(payload=payload):
                self.assertEqual(server.player_verdict_from_redeem(payload), "unknown")


class BlacklistGuardTest(unittest.TestCase):
    """player_info_rejects_player gates invalid_players.json, which is permanent:
    an ID written there is skipped forever after."""

    def test_outage_never_blacklists(self):
        self.assertFalse(server.player_info_rejects_player(API_DOWN))

    def test_a_genuinely_missing_player_does_blacklist(self):
        self.assertTrue(server.player_info_rejects_player(FAKE_PLAYER))
        self.assertTrue(server.player_info_rejects_player(
            {"status": "fail", "meta": {"errorKey": "PLAYER_NOT_FOUND"}}))

    def test_success_never_blacklists(self):
        self.assertFalse(server.player_info_rejects_player(
            {"status": "success", "data": {"name": "Someone"}}))

    def test_unrecognized_and_malformed_never_blacklist(self):
        for payload in (None, {}, {"meta": {"errorKey": "WHAT_IS_THIS"}},
                        {"status": "fail", "meta": {"errorKey": "MISSING_PLAYER_ID"}}):
            with self.subTest(payload=payload):
                self.assertFalse(server.player_info_rejects_player(payload))


class VerifyPlayerExistsTest(unittest.TestCase):
    """The retry + cache layer around the probe."""

    def setUp(self):
        self.calls = []
        self._real_probe = server.probe_player_once
        self._real_sleep = server.time.sleep
        server.time.sleep = lambda *_: None
        server._verify_cache.clear()

    def tearDown(self):
        server.probe_player_once = self._real_probe
        server.time.sleep = self._real_sleep
        server._verify_cache.clear()

    def stub(self, *verdicts):
        """Answer with each verdict in turn, repeating the last one forever."""
        def fake(player_id, kingdom):
            self.calls.append((player_id, kingdom))
            return verdicts[min(len(self.calls) - 1, len(verdicts) - 1)]
        server.probe_player_once = fake

    def test_a_definite_yes_returns_immediately(self):
        self.stub("exists")
        self.assertEqual(server.verify_player_exists("225961597", now=1000), "exists")
        self.assertEqual(len(self.calls), 1)

    def test_a_definite_no_is_not_retried(self):
        # Retrying a settled answer would triple the load for nothing.
        self.stub("missing")
        self.assertEqual(server.verify_player_exists("111111111", now=1000), "missing")
        self.assertEqual(len(self.calls), 1)

    def test_an_inconclusive_answer_is_retried(self):
        self.stub("unknown", "exists")
        self.assertEqual(server.verify_player_exists("225961597", now=1000), "exists")
        self.assertEqual(len(self.calls), 2)

    def test_persistently_inconclusive_stays_unknown(self):
        # Never "missing". This is the line between "try again in a minute" and
        # "your ID is wrong" on the player's screen.
        self.stub("unknown")
        self.assertEqual(server.verify_player_exists("225961597", now=1000), "unknown")
        self.assertEqual(len(self.calls), 2)

    def test_attempts_is_honored(self):
        self.stub("unknown")
        server.verify_player_exists("225961597", attempts=4, now=1000)
        self.assertEqual(len(self.calls), 4)

    def test_at_least_one_attempt_is_always_made(self):
        self.stub("exists")
        self.assertEqual(server.verify_player_exists("2", attempts=0, now=1000), "exists")
        self.assertEqual(len(self.calls), 1)

    def test_the_configured_kingdom_is_sent(self):
        self.stub("exists")
        server.verify_player_exists("225961597", now=1000)
        self.assertEqual(self.calls[0][1], server.KINGDOM_ID)

    def test_an_explicit_kingdom_overrides_the_default(self):
        self.stub("exists")
        server.verify_player_exists("225961597", kingdom=42, now=1000)
        self.assertEqual(self.calls[0][1], 42)

    def test_a_definite_answer_is_cached(self):
        self.stub("exists")
        server.verify_player_exists("225961597", now=1000)
        server.verify_player_exists("225961597", now=1000 + server.VERIFY_CACHE_TTL - 1)
        self.assertEqual(len(self.calls), 1)

    def test_the_cache_expires(self):
        self.stub("exists")
        server.verify_player_exists("225961597", now=1000)
        server.verify_player_exists("225961597", now=1000 + server.VERIFY_CACHE_TTL + 1)
        self.assertEqual(len(self.calls), 2)

    def test_an_outage_is_never_cached(self):
        # Caching "unknown" would keep serving the outage back to players long
        # after upstream recovered.
        self.stub("unknown")
        server.verify_player_exists("225961597", now=1000)
        self.calls.clear()
        self.stub("exists")
        self.assertEqual(server.verify_player_exists("225961597", now=1001), "exists")
        self.assertEqual(len(self.calls), 1)

    def test_the_cache_is_keyed_per_player(self):
        self.stub("exists")
        server.verify_player_exists("111", now=1000)
        server.verify_player_exists("222", now=1000)
        self.assertEqual(len(self.calls), 2)

    def test_the_cache_is_keyed_per_kingdom(self):
        # The same ID can be real in one kingdom and not another; one cache entry
        # for both would answer the wrong question.
        self.stub("exists")
        server.verify_player_exists("111", kingdom=1522, now=1000)
        server.verify_player_exists("111", kingdom=1523, now=1000)
        self.assertEqual(len(self.calls), 2)

    def test_the_id_is_normalized_before_it_is_sent_or_cached(self):
        self.stub("exists")
        server.verify_player_exists("  225961597 ", now=1000)
        self.assertEqual(self.calls[0][0], "225961597")
        server.verify_player_exists("225961597", now=1000)
        self.assertEqual(len(self.calls), 1)


class ResolvePlayerLookupTest(unittest.TestCase):
    """What /api/kingshot-player finally answers with."""

    @staticmethod
    def resolve(details, verdict="unknown", player_id="225961597"):
        return server.resolve_player_lookup(dict(details), player_id, verify=lambda _pid: verdict)

    def test_a_known_player_is_never_re_verified(self):
        # We already have their record; spending a probe on it would be waste.
        def explode(_pid):
            raise AssertionError("upstream must not be probed for a known player")
        out = server.resolve_player_lookup({"found": True, "name": "Kabuki"}, "1", verify=explode)
        self.assertTrue(out["found"])
        self.assertEqual(out["lookupStatus"], "exists")

    def test_an_unknown_player_verified_upstream_gets_in(self):
        # The bug Wes hit: 225961597 is real, is in no local record, and was
        # being turned away because player-info was down.
        out = self.resolve({"found": False}, verdict="exists")
        self.assertTrue(out["found"])
        self.assertEqual(out["lookupStatus"], "exists")
        self.assertTrue(out["detailsUnavailable"])

    def test_a_player_upstream_rejects_stays_out(self):
        out = self.resolve({"found": False}, verdict="missing")
        self.assertFalse(out["found"])
        self.assertEqual(out["lookupStatus"], "missing")

    def test_an_outage_is_reported_as_unknown_not_missing(self):
        # 'missing' is what makes the form say "your ID is wrong". An outage
        # must not be able to produce it.
        out = self.resolve({"found": False}, verdict="unknown")
        self.assertFalse(out["found"])
        self.assertEqual(out["lookupStatus"], "unknown")
        self.assertNotIn("detailsUnavailable", out)

    def test_details_unavailable_is_only_set_for_a_probe_only_pass(self):
        # A player we have full details for must not be flagged as detail-less.
        out = server.resolve_player_lookup({"found": True}, "1", verify=lambda _p: "exists")
        self.assertNotIn("detailsUnavailable", out)

    def test_the_kingdom_is_always_reported(self):
        # The form names it in its error text, so it must be there on every path.
        for verdict in ("exists", "missing", "unknown"):
            with self.subTest(verdict=verdict):
                self.assertEqual(self.resolve({"found": False}, verdict)["kingdomId"],
                                 server.KINGDOM_ID)
        self.assertEqual(self.resolve({"found": True})["kingdomId"], server.KINGDOM_ID)

    def test_existing_details_are_preserved(self):
        out = self.resolve({"found": False, "name": "Warrior_1597", "tcLevel": "TG1"},
                           verdict="exists")
        self.assertEqual(out["name"], "Warrior_1597")
        self.assertEqual(out["tcLevel"], "TG1")


if __name__ == "__main__":
    unittest.main()
