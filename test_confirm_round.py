"""Is the confirm-your-time round open? The switch behind the whole landing.

Run with:  python3 -m unittest test_confirm_round

Wes, 2026-08-12: "Just make sure that any account that opens this page until I
archive it receives this pop up." It was not happening, and the reason was here:
`notifiedAt` on global_schedule.json is the only thing that puts the site into
confirm mode, it is written by exactly one route (the bulk email), and every
OTHER write to that file rebuilt the document from three keys. So the first slot
an organizer moved after emailing the times deleted the flag and the prompt went
quiet for all 40 players. The live board was in precisely that state when this
was written: times emailed 00:41Z, players re-slotted 00:46Z and 01:29Z, no
notifiedAt.

Two defenses are pinned here. next_schedule_doc merges instead of replacing, so
a board edit cannot drop the flag again. derive_notified_at reconstructs the
round from the emails that were actually sent, so a flag lost some other way
heals itself — while still going quiet the moment an archive clears the board.
"""

import json
import os
import shutil
import tempfile
import unittest

import server


class NextScheduleDocTest(unittest.TestCase):
    """A board edit rewrites the assignments and nothing else."""

    def test_the_new_assignments_and_stamp_are_written(self):
        doc = server.next_schedule_doc(
            {"assignments": {"Wes": 20}, "lastUpdated": "old", "updatedBy": "someone"},
            {"Wes": 34}, "2026-08-12T02:00:00Z", "Wes Yarber")
        self.assertEqual(doc["assignments"], {"Wes": 34})
        self.assertEqual(doc["lastUpdated"], "2026-08-12T02:00:00Z")
        self.assertEqual(doc["updatedBy"], "Wes Yarber")

    def test_notifiedAt_SURVIVES_an_organizer_moving_a_slot(self):
        # The bug, stated as a test. Without the merge this key is gone and the
        # confirm prompt stops for every player on the board.
        doc = server.next_schedule_doc(
            {"assignments": {"Wes": 20}, "notifiedAt": "2026-08-12T00:41:42Z"},
            {"Wes": 34}, "2026-08-12T01:29:43Z", "Wes Yarber")
        self.assertEqual(doc["notifiedAt"], "2026-08-12T00:41:42Z")

    def test_any_other_key_on_the_file_survives_too(self):
        # Nothing else lives there today, but the failure mode was "a writer
        # that does not know about a key silently destroys it", and that is a
        # property of rebuilding the document, not of notifiedAt in particular.
        doc = server.next_schedule_doc(
            {"notifiedAt": "t", "somethingLater": {"a": 1}}, {}, "now", "ed")
        self.assertEqual(doc["somethingLater"], {"a": 1})

    def test_a_first_ever_save_needs_no_existing_document(self):
        for existing in ({}, None):
            doc = server.next_schedule_doc(existing, {"Wes": 1}, "now", "ed")
            self.assertEqual(doc["assignments"], {"Wes": 1})
            self.assertNotIn("notifiedAt", doc)

    def test_the_document_it_returns_is_not_the_one_handed_in(self):
        # The callers hold the schedule lock and write what comes back; mutating
        # the caller's dict in place would make that a different operation.
        existing = {"assignments": {"Wes": 20}, "notifiedAt": "t"}
        server.next_schedule_doc(existing, {"Wes": 34}, "now", "ed")
        self.assertEqual(existing["assignments"], {"Wes": 20})


class DeriveNotifiedAtTest(unittest.TestCase):
    """Rebuilding the round from the emails that were actually sent."""

    def names(self, mapping):
        return lambda pid: mapping.get(str(pid), str(pid))

    def test_an_email_for_the_slot_the_player_still_holds_opens_the_round(self):
        got = server.derive_notified_at(
            {"Wes": 47},
            {"224454209": {"emailedSlot": 47, "emailedAt": "2026-08-12T00:41:42Z"}},
            self.names({"224454209": "Wes"}))
        self.assertEqual(got, "2026-08-12T00:41:42Z")

    def test_an_email_for_a_slot_they_no_longer_hold_is_not_evidence(self):
        # Being re-slotted after the emails is normal; on its own it says
        # nothing about whether THIS round's times have gone out.
        got = server.derive_notified_at(
            {"Wes": 34},
            {"224454209": {"emailedSlot": 47, "emailedAt": "2026-08-12T00:41:42Z"}},
            self.names({"224454209": "Wes"}))
        self.assertEqual(got, "")

    def test_last_kvks_emails_do_not_reopen_a_round_that_was_archived(self):
        # confirmations.json is never cleared between KvKs — it carries each
        # player's confirm token — so it is full of stale emailedSlot values.
        # An empty board is what retires them.
        got = server.derive_notified_at(
            {},
            {"227968940": {"emailedSlot": 31, "emailedAt": "2026-07-16T00:01:06Z"}},
            self.names({"227968940": "KarYar"}))
        self.assertEqual(got, "")

    def test_slot_zero_is_evidence_like_any_other_slot(self):
        # Midnight UTC. `if not current` here would ignore the one player at the
        # top of the day and, if they were the only one emailed, report the
        # whole round closed.
        got = server.derive_notified_at(
            {"Nightowl": 0},
            {"1": {"emailedSlot": 0, "emailedAt": "2026-08-12T00:41:42Z"}},
            self.names({"1": "Nightowl"}))
        self.assertEqual(got, "2026-08-12T00:41:42Z")

    def test_the_earliest_email_is_when_the_round_opened(self):
        got = server.derive_notified_at(
            {"A": 1, "B": 2},
            {"1": {"emailedSlot": 1, "emailedAt": "2026-08-12T05:00:00Z"},
             "2": {"emailedSlot": 2, "emailedAt": "2026-08-12T00:41:42Z"}},
            self.names({"1": "A", "2": "B"}))
        self.assertEqual(got, "2026-08-12T00:41:42Z")

    def test_evidence_with_no_timestamp_still_opens_the_round(self):
        # A record can carry emailedSlot without emailedAt. Returning '' there
        # would read as "the round is closed" — the failure this whole function
        # exists to prevent — so it falls back to the board's own stamp.
        got = server.derive_notified_at(
            {"Wes": 47}, {"224454209": {"emailedSlot": 47}},
            self.names({"224454209": "Wes"}), fallback="2026-08-12T01:29:43Z")
        self.assertEqual(got, "2026-08-12T01:29:43Z")

    def test_evidence_with_no_timestamp_and_no_fallback_is_still_open(self):
        got = server.derive_notified_at(
            {"Wes": 47}, {"224454209": {"emailedSlot": 47}},
            self.names({"224454209": "Wes"}))
        self.assertTrue(got)

    def test_a_player_who_was_never_emailed_is_not_evidence(self):
        got = server.derive_notified_at(
            {"Wes": 47}, {"224454209": {"status": "pending"}},
            self.names({"224454209": "Wes"}))
        self.assertEqual(got, "")

    def test_a_scheduled_board_nobody_was_emailed_about_is_not_open_yet(self):
        # Organizers build the board for hours before sending anything. Opening
        # the round here would prompt every player about a draft.
        got = server.derive_notified_at(
            {"Wes": 47, "KarYar": 34}, {}, self.names({}))
        self.assertEqual(got, "")

    def test_a_slot_stored_as_a_string_still_matches(self):
        got = server.derive_notified_at(
            {"Wes": 47}, {"224454209": {"emailedSlot": "47", "emailedAt": "t"}},
            self.names({"224454209": "Wes"}))
        self.assertEqual(got, "t")

    def test_junk_in_a_record_is_skipped_rather_than_raising(self):
        got = server.derive_notified_at(
            {"Wes": 47}, {"224454209": {"emailedSlot": "not-a-slot", "emailedAt": "t"}},
            self.names({"224454209": "Wes"}))
        self.assertEqual(got, "")

    def test_no_confirmations_at_all_does_not_raise(self):
        self.assertEqual(server.derive_notified_at({"Wes": 47}, None, self.names({})), "")

    def test_a_missing_board_is_an_empty_one_rather_than_a_crash(self):
        # global_schedule.json is allowed to be absent or to carry a null
        # `assignments` between KvKs, and this is read on every visit to the
        # public landing — raising here would 500 the page for every player.
        for board in (None, {}):
            self.assertEqual(
                server.derive_notified_at(
                    board, {"1": {"emailedSlot": 4, "emailedAt": "t"}},
                    self.names({"1": "NightOwl"})),
                "")


class ScheduleNotifiedAtTest(unittest.TestCase):
    """The end-to-end read, including the self-repair."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old_cwd = os.getcwd()
        os.chdir(self.tmp)
        os.makedirs("data", exist_ok=True)
        self.addCleanup(os.chdir, self.old_cwd)
        self.addCleanup(shutil.rmtree, self.tmp, True)
        for attr, path in (("GLOBAL_SCHEDULE_PATH", "data/global_schedule.json"),
                           ("CONFIRMATIONS_PATH", "data/confirmations.json"),
                           ("ROSTER_PATH", "data/roster.json")):
            old = getattr(server, attr)
            setattr(server, attr, os.path.join(self.tmp, path))
            self.addCleanup(setattr, server, attr, old)

    def write(self, name, data):
        with open(os.path.join(self.tmp, name), "w", encoding="utf-8") as f:
            json.dump(data, f)

    def read_schedule(self):
        with open(os.path.join(self.tmp, "data/global_schedule.json"), encoding="utf-8") as f:
            return json.load(f)

    def test_a_stamped_schedule_reports_its_own_stamp(self):
        self.write("data/global_schedule.json",
                   {"assignments": {"Wes": 47}, "notifiedAt": "2026-08-12T00:41:42Z"})
        self.assertEqual(server.schedule_notified_at(), "2026-08-12T00:41:42Z")

    def test_a_board_with_no_schedule_file_at_all_is_not_open(self):
        self.assertEqual(server.schedule_notified_at(), "")

    def test_a_draft_board_is_not_open(self):
        self.write("data/global_schedule.json", {"assignments": {"Wes": 47}})
        self.write("data/confirmations.json", {})
        self.assertEqual(server.schedule_notified_at(), "")

    def test_a_LOST_stamp_is_rebuilt_from_the_emails_and_written_back(self):
        # Reproduces the live board on 2026-08-12 exactly: emailed, then edited,
        # so the flag is gone while the emails are still in confirmations.json.
        self.write("data/global_schedule.json",
                   {"assignments": {"Wes": 47}, "lastUpdated": "2026-08-12T01:29:43Z"})
        self.write("submissions.json", {"224454209": {"name": "Wes"}})
        self.write("data/confirmations.json",
                   {"224454209": {"emailedSlot": 47, "emailedAt": "2026-08-12T00:41:42Z"}})
        self.assertEqual(server.schedule_notified_at(), "2026-08-12T00:41:42Z")
        # ...and healed on disk, so /api/my-slot and the dashboard now agree
        # without each having to re-derive it.
        self.assertEqual(self.read_schedule()["notifiedAt"], "2026-08-12T00:41:42Z")

    def test_healing_does_not_disturb_the_assignments(self):
        self.write("data/global_schedule.json", {"assignments": {"Wes": 47, "KarYar": 34}})
        self.write("submissions.json", {"224454209": {"name": "Wes"}})
        self.write("data/confirmations.json",
                   {"224454209": {"emailedSlot": 47, "emailedAt": "t"}})
        server.schedule_notified_at()
        self.assertEqual(self.read_schedule()["assignments"], {"Wes": 47, "KarYar": 34})

    def test_the_player_name_is_found_through_the_roster_when_they_have_not_resubmitted(self):
        # After an archive-reset the roster is the only thing that still knows a
        # returning player's name, and the schedule is keyed by name.
        self.write("data/global_schedule.json", {"assignments": {"KarYar": 34}})
        self.write("submissions.json", {})
        self.write("data/roster.json", {"227968940": {"name": "KarYar"}})
        self.write("data/confirmations.json",
                   {"227968940": {"emailedSlot": 34, "emailedAt": "t"}})
        self.assertEqual(server.schedule_notified_at(), "t")

    def test_this_cycles_submission_name_beats_the_stale_roster_one(self):
        # A player who renamed in game: the schedule was built from the name
        # they submitted under, so that is the one that has to be matched.
        self.write("data/global_schedule.json", {"assignments": {"NewName": 47}})
        self.write("submissions.json", {"224454209": {"name": "NewName"}})
        self.write("data/roster.json", {"224454209": {"name": "OldName"}})
        self.write("data/confirmations.json",
                   {"224454209": {"emailedSlot": 47, "emailedAt": "t"}})
        self.assertEqual(server.schedule_notified_at(), "t")

    def test_an_archived_board_stops_reporting_open(self):
        # What archive-reset leaves behind: no assignments, and confirmations
        # still full of last cycle's emails.
        self.write("data/global_schedule.json",
                   {"assignments": {}, "lastUpdated": "2026-08-13T00:00:00Z"})
        self.write("data/confirmations.json",
                   {"224454209": {"emailedSlot": 47, "emailedAt": "2026-08-12T00:41:42Z"}})
        self.assertEqual(server.schedule_notified_at(), "")
        self.assertNotIn("notifiedAt", self.read_schedule())

    def test_an_unreadable_schedule_file_does_not_take_the_endpoint_down(self):
        with open(os.path.join(self.tmp, "data/global_schedule.json"), "w") as f:
            f.write("{ not json")
        self.assertEqual(server.schedule_notified_at(), "")



class RetireRoundAnswersTest(unittest.TestCase):
    """What an archived KvK is allowed to leave on a confirmation record.

    The bug this closes: `test_an_archived_board_stops_reporting_open` above
    proved the round goes quiet the moment the board is emptied, and stopped
    there. It does -- until the next board is built. Then a stale `emailedSlot`
    or a stale `confirmed` matches on nothing but a slot NUMBER, and with 48
    slots and ~49 players roughly one player per cycle collides. Measured on the
    live file the day this was written: 30 records carried an emailedSlot and 64
    carried a 'confirmed' from a round Wes had already archived.
    """

    LIVE_SHAPED = {
        "token": "0gFarRGQsXdCBbc5m5GHITpDIcwPDzOt",
        "status": "confirmed",
        "name": "Wes",
        "email": "player@example.com",
        "timeZone": "America/Chicago",
        "slot": 31,
        "updatedAt": "2026-09-09T01:15:52Z",
        "emailedAt": "2026-08-12T00:41:42Z",
        "emailedSlot": 47,
        "manualBy": "organizer@example.com",
    }

    def retired(self, rec=None):
        return server.retire_round_answers({"224454209": rec or self.LIVE_SHAPED})["224454209"]

    def test_the_confirm_token_survives_the_archive(self):
        # The whole reason this file was never cleared: the token is the entire
        # authorization for /confirm?pid=...&k=..., and the next round's emails
        # carry it. Losing it silently breaks every confirm link.
        self.assertEqual(self.retired()["token"], self.LIVE_SHAPED["token"])

    def test_the_contact_details_survive_too(self):
        # name/email/timeZone are how the next round reaches the player at all,
        # and a player who does not re-submit is only reachable through these.
        got = self.retired()
        for key in ("name", "email", "timeZone"):
            self.assertEqual(got[key], self.LIVE_SHAPED[key], key)

    def test_last_rounds_answer_does_not(self):
        got = self.retired()
        self.assertEqual(got["status"], "pending")
        self.assertNotIn("slot", got)
        self.assertNotIn("updatedAt", got)

    def test_last_rounds_email_stamp_does_not(self):
        got = self.retired()
        self.assertNotIn("emailedAt", got)
        self.assertNotIn("emailedSlot", got)

    def test_an_organizers_manual_confirmation_is_an_answer_too(self):
        # A slot an editor ticked off by hand on the board is as round-specific
        # as one the player clicked; manualBy naming last cycle's organizer on
        # this cycle's record is a lie about who did what.
        self.assertNotIn("manualBy", self.retired())

    def test_a_pending_record_comes_out_pending(self):
        rec = {"token": "t", "name": "Wes", "status": "pending"}
        self.assertEqual(self.retired(rec), {"token": "t", "name": "Wes", "status": "pending"})

    def test_an_unavailable_answer_is_retired_like_a_confirmed_one(self):
        # 'I cannot make that time' was about a time that no longer exists.
        rec = {"token": "t", "status": "unavailable", "slot": 12}
        self.assertEqual(self.retired(rec)["status"], "pending")

    def test_every_player_is_carried_over_not_just_the_answered_ones(self):
        before = {"1": {"token": "a", "status": "confirmed", "slot": 1},
                  "2": {"token": "b"},
                  "3": {"token": "c", "status": "pending"}}
        self.assertEqual(sorted(server.retire_round_answers(before)), ["1", "2", "3"])

    def test_the_records_handed_in_are_not_modified(self):
        # It runs on the way to overwriting the live file; a caller still
        # holding the pre-archive dict (the snapshot does) must keep it whole.
        original = dict(self.LIVE_SHAPED)
        before = {"224454209": self.LIVE_SHAPED}
        server.retire_round_answers(before)
        self.assertEqual(before["224454209"], original)

    def test_no_confirmations_at_all_is_an_empty_file_not_a_crash(self):
        self.assertEqual(server.retire_round_answers({}), {})
        self.assertEqual(server.retire_round_answers(None), {})

    def test_junk_in_a_record_is_passed_through_rather_than_raising(self):
        # This is the last thing that runs before the live file is overwritten.
        self.assertEqual(server.retire_round_answers({"1": "nonsense"}), {"1": "nonsense"})


class RetiredRecordsCannotDecideTest(unittest.TestCase):
    """The two decisions, fed a retired record against a brand new board.

    Both of these fail against an un-retired record -- that is the bug -- so
    they are the regression, not the unit test.
    """

    STALE = {"token": "t", "status": "confirmed", "name": "Wes",
             "slot": 47, "emailedSlot": 47, "emailedAt": "2026-08-12T00:41:42Z"}

    def names(self, mapping):
        return lambda pid: mapping.get(str(pid))

    def test_a_retired_record_cannot_open_a_round_nobody_was_emailed_about(self):
        new_board = {"Wes": 47}  # re-scheduled onto the same slot number
        retired = server.retire_round_answers({"224454209": self.STALE})
        self.assertNotEqual(
            server.derive_notified_at(new_board, {"224454209": self.STALE},
                                      self.names({"224454209": "Wes"})),
            "", "the un-retired record is what this test exists to catch")
        self.assertEqual(
            server.derive_notified_at(new_board, retired,
                                      self.names({"224454209": "Wes"})),
            "")

    def test_a_retired_record_cannot_answer_for_a_slot_this_round(self):
        retired = server.retire_round_answers({"224454209": self.STALE})["224454209"]
        self.assertEqual(
            server.build_my_slot_payload("224454209", "Wes", "a@b.c", "UTC", 47,
                                         self.STALE, "2026-09-25T00:00:00Z", True)["status"],
            "confirmed", "the un-retired record is what this test exists to catch")
        self.assertIsNone(
            server.build_my_slot_payload("224454209", "Wes", "a@b.c", "UTC", 47,
                                         retired, "2026-09-25T00:00:00Z", True)["status"])


class BuildArchiveSnapshotTest(unittest.TestCase):
    """What a past KvK keeps. Retiring the answers makes this load-bearing."""

    def snap(self, **kw):
        args = dict(label="Past KvK", timestamp="2026-09-20T00:00:00Z",
                    archived_by="wes@example.com", submissions={"1": {"name": "Wes"}},
                    schedule={"assignments": {"Wes": 47}}, csv_text="header\n",
                    confirmations={"1": {"status": "confirmed", "slot": 47}})
        args.update(kw)
        return server.build_archive_snapshot(**args)

    def test_the_answers_are_archived_now_that_they_are_cleared(self):
        # Before this, the reset kept the schedule but threw away who actually
        # agreed to it -- and the live file was the only copy.
        self.assertEqual(self.snap()["confirmations"], {"1": {"status": "confirmed", "slot": 47}})

    def test_it_still_carries_everything_it_always_did(self):
        got = self.snap()
        self.assertEqual(got["label"], "Past KvK")
        self.assertEqual(got["archivedAt"], "2026-09-20T00:00:00Z")
        self.assertEqual(got["archivedBy"], "wes@example.com")
        self.assertEqual(got["submissions"], {"1": {"name": "Wes"}})
        self.assertEqual(got["schedule"], {"assignments": {"Wes": 47}})
        self.assertEqual(got["csv"], "header\n")


class PerformArchiveResetTest(unittest.TestCase):
    """The most destructive thing the app does, driven end to end on real files.

    It had no test at all before this: it lived inside a route body that needs
    an admin session and a socket. The route is now auth, a label and a
    response, and everything that touches Wes's data is here.
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old_cwd = os.getcwd()
        os.chdir(self.tmp)
        os.makedirs("data/archives", exist_ok=True)
        self.addCleanup(os.chdir, self.old_cwd)
        self.addCleanup(shutil.rmtree, self.tmp, True)
        for attr, path in (("GLOBAL_SCHEDULE_PATH", "data/global_schedule.json"),
                           ("SCHEDULE_HISTORY_PATH", "data/schedule_history.json"),
                           ("CONFIRMATIONS_PATH", "data/confirmations.json"),
                           ("ROSTER_PATH", "data/roster.json"),
                           ("ARCHIVE_DIR", "data/archives")):
            old = getattr(server, attr)
            setattr(server, attr, os.path.join(self.tmp, path))
            self.addCleanup(setattr, server, attr, old)
        self.write("submissions.json", {"224454209": {
            "name": "Wes", "alliance": "1522", "tcLevel": "30",
            "timeZone": "America/Chicago", "intervals": [[0, 4]], "speedups": 900}})
        self.write("data/global_schedule.json",
                   {"assignments": {"Wes": 47}, "notifiedAt": "2026-08-12T00:41:42Z"})
        self.write("data/confirmations.json", {"224454209": {
            "token": "keepme", "status": "confirmed", "name": "Wes",
            "email": "wes@example.com", "timeZone": "America/Chicago", "slot": 47,
            "emailedSlot": 47, "emailedAt": "2026-08-12T00:41:42Z"}})

    def write(self, name, data):
        with open(os.path.join(self.tmp, name), "w", encoding="utf-8") as f:
            json.dump(data, f)

    def read(self, name):
        with open(os.path.join(self.tmp, name), encoding="utf-8") as f:
            return json.load(f)

    def archive(self):
        files = sorted(os.listdir(os.path.join(self.tmp, "data/archives")))
        self.assertEqual(len(files), 1, files)
        return self.read(os.path.join("data/archives", files[0]))

    def test_it_reports_what_it_did(self):
        got = server.perform_archive_reset("KvK 12", "wes@example.com")
        self.assertTrue(got["success"])
        self.assertTrue(got["archive"].startswith("kvk_"))
        self.assertEqual(got["rosterCount"], 1)
        self.assertEqual(got["confirmationsRetired"], 1)

    def test_the_snapshot_holds_the_whole_round_including_the_answers(self):
        server.perform_archive_reset("KvK 12", "wes@example.com")
        snap = self.archive()
        self.assertEqual(snap["label"], "KvK 12")
        self.assertEqual(snap["submissions"]["224454209"]["name"], "Wes")
        self.assertEqual(snap["schedule"]["assignments"], {"Wes": 47})
        self.assertEqual(snap["confirmations"]["224454209"]["status"], "confirmed")
        self.assertEqual(snap["confirmations"]["224454209"]["slot"], 47)

    def test_the_live_round_is_cleared(self):
        server.perform_archive_reset("KvK 12", "wes@example.com")
        self.assertEqual(self.read("submissions.json"), {})
        self.assertEqual(self.read("data/global_schedule.json")["assignments"], {})
        self.assertNotIn("notifiedAt", self.read("data/global_schedule.json"))
        self.assertEqual(self.read("data/schedule_history.json"), [])

    def test_the_confirmations_keep_their_tokens_and_lose_their_answers(self):
        server.perform_archive_reset("KvK 12", "wes@example.com")
        rec = self.read("data/confirmations.json")["224454209"]
        self.assertEqual(rec["token"], "keepme")
        self.assertEqual(rec["email"], "wes@example.com")
        self.assertEqual(rec["status"], "pending")
        self.assertNotIn("slot", rec)
        self.assertNotIn("emailedSlot", rec)

    def test_the_next_board_cannot_be_opened_by_the_round_just_archived(self):
        # The whole point, driven through the real files: archive, build the
        # next schedule, put a player back on the number they held -- and the
        # site must still say the confirm round is closed.
        server.perform_archive_reset("KvK 12", "wes@example.com")
        self.write("data/global_schedule.json",
                   {"assignments": {"Wes": 47}, "lastUpdated": "2026-09-25T00:00:00Z"})
        self.assertEqual(server.schedule_notified_at(), "")
        self.assertNotIn("notifiedAt", self.read("data/global_schedule.json"))

    def test_the_player_is_remembered_on_the_roster_without_their_speedups(self):
        server.perform_archive_reset("KvK 12", "wes@example.com")
        rec = self.read("data/roster.json")["224454209"]
        self.assertEqual(rec["name"], "Wes")
        self.assertEqual(rec["intervals"], [[0, 4]])
        self.assertNotIn("speedups", rec)

    def test_a_blank_board_archives_without_raising(self):
        # Wes can reset twice, or reset a KvK nobody submitted to.
        server.perform_archive_reset("KvK 12", "wes@example.com")
        again = server.perform_archive_reset("KvK 13", "wes@example.com")
        self.assertTrue(again["success"])
        self.assertEqual(again["confirmationsRetired"], 1)



class ConfirmLinkBetweenKvKsTest(unittest.TestCase):
    """Last cycle's email, clicked after the archive.

    The retirement clears the answers once. This is the way they came back: the
    email link carries the old slot in ?s=, so act mode recorded a brand new
    'confirmed' against a board that no longer exists -- and the next schedule
    that put that player on the same number would read it as this round's
    answer and skip their prompt. One player at a time, the bug reassembles.
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old_cwd = os.getcwd()
        os.chdir(self.tmp)
        os.makedirs("data", exist_ok=True)
        self.addCleanup(os.chdir, self.old_cwd)
        self.addCleanup(shutil.rmtree, self.tmp, True)
        old = server.CONFIRMATIONS_PATH
        server.CONFIRMATIONS_PATH = os.path.join(self.tmp, "data/confirmations.json")
        self.addCleanup(setattr, server, "CONFIRMATIONS_PATH", old)
        with open(server.CONFIRMATIONS_PATH, "w", encoding="utf-8") as f:
            json.dump({"224454209": {"token": "keepme", "name": "Wes",
                                     "timeZone": "UTC", "status": "pending"}}, f)

    def click(self, action, assigned, round_open):
        """Drive the real route with the board in a chosen state."""
        handler = object.__new__(server.ProxyHandler)
        sent = {}
        handler._send_html = lambda html, status=200: sent.update(html=html, status=status)
        handler._current_assignment_for = lambda name: assigned
        handler._schedule_notified = lambda: "2026-09-25T00:00:00Z" if round_open else ""
        query = {"pid": ["224454209"], "k": ["keepme"], "s": ["47"], "a": [action]}
        handler.handle_confirm_link(query)
        with open(server.CONFIRMATIONS_PATH, encoding="utf-8") as f:
            return sent, json.load(f)["224454209"]

    def test_confirming_between_kvks_records_nothing(self):
        sent, rec = self.click("confirm", assigned=None, round_open=False)
        self.assertEqual(sent["status"], 200)
        self.assertIn("no schedule to confirm", sent["html"])
        self.assertEqual(rec["status"], "pending")
        self.assertNotIn("slot", rec)

    def test_declining_between_kvks_records_nothing_either(self):
        _sent, rec = self.click("decline", assigned=None, round_open=False)
        self.assertEqual(rec["status"], "pending")

    def test_an_open_round_still_falls_back_to_the_emailed_slot(self):
        # The ?s= fallback is what covers a player the schedule no longer
        # name-matches, and removing it would silently break a real confirm.
        # It is untouched: only "no board at all" refuses.
        _sent, rec = self.click("confirm", assigned=None, round_open=True)
        self.assertEqual(rec["status"], "confirmed")
        self.assertEqual(rec["slot"], 47)

    def test_a_player_who_holds_a_slot_confirms_it_as_always(self):
        _sent, rec = self.click("confirm", assigned=12, round_open=True)
        self.assertEqual(rec["status"], "confirmed")
        self.assertEqual(rec["slot"], 12)


if __name__ == "__main__":
    unittest.main()
