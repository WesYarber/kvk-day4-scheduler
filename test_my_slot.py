"""/api/my-slot — the answer behind the confirm-your-time landing.

Run with:  python3 -m unittest test_my_slot

Once the schedule is emailed, this endpoint is what every arriving player sees,
so two things in it have to be right. First, a stored confirmation counts only
for the slot the player holds NOW: organizers reshuffle the board after the
emails go out, and a leftover 'confirmed' would tell a player they are done with
a time they have never been shown. Second, a player who never submitted has to be
distinguishable from one who submitted and was not scheduled — the landing asks
strangers for an ID, and telling a non-participant "the slots filled up with
players who had more speedups" sends them away instead of to the form.
"""

import json
import os
import shutil
import tempfile
import unittest

import server


class MySlotPayloadTest(unittest.TestCase):
    """build_my_slot_payload: slot, times and whether the player has answered."""

    def payload(self, slot=20, confirm_rec=None, notified=True, submitted=True,
                name="Warrior", email="w@example.com", tz="America/Chicago"):
        return server.build_my_slot_payload(
            "225961597", name, email, tz, slot, confirm_rec, notified, submitted)

    def test_a_scheduled_player_gets_their_utc_window(self):
        out = self.payload(slot=20)
        su, eu = server.slot_to_utc_str(20)
        self.assertEqual(out["utc"], f"{su} - {eu}")
        self.assertEqual(out["slot"], 20)

    def test_the_local_time_is_computed_from_the_players_own_zone(self):
        out = self.payload(slot=20, tz="America/Chicago")
        self.assertEqual(out["local"], server.slot_local_str(20, "America/Chicago"))

    def test_slot_zero_is_a_real_slot_and_gets_its_times(self):
        # Midnight UTC. A truthiness check here would drop the times for the one
        # player scheduled at the top of the day.
        out = self.payload(slot=0)
        self.assertEqual(out["slot"], 0)
        self.assertIn("utc", out)

    def test_an_unscheduled_player_carries_no_times_at_all(self):
        out = self.payload(slot=None)
        self.assertIsNone(out["slot"])
        self.assertNotIn("utc", out)
        self.assertNotIn("local", out)

    def test_a_confirmation_for_the_current_slot_counts(self):
        out = self.payload(slot=20, confirm_rec={"status": "confirmed", "slot": 20})
        self.assertEqual(out["status"], "confirmed")

    def test_a_decline_for_the_current_slot_counts(self):
        out = self.payload(slot=20, confirm_rec={"status": "unavailable", "slot": 20})
        self.assertEqual(out["status"], "unavailable")

    def test_a_confirmation_for_a_DIFFERENT_slot_is_voided(self):
        # The player confirmed 10:00; an organizer has since moved them to 17:00.
        # They must be asked again, so the front end has to see no answer here.
        out = self.payload(slot=34, confirm_rec={"status": "confirmed", "slot": 20})
        self.assertIsNone(out["status"])

    def test_a_confirmation_with_no_slot_recorded_is_voided(self):
        out = self.payload(slot=20, confirm_rec={"status": "confirmed"})
        self.assertIsNone(out["status"])

    def test_a_confirmation_survives_only_while_the_player_still_has_a_slot(self):
        out = self.payload(slot=None, confirm_rec={"status": "confirmed", "slot": 20})
        self.assertIsNone(out["status"])

    def test_no_confirmation_record_at_all_is_no_answer(self):
        self.assertIsNone(self.payload(confirm_rec=None)["status"])
        self.assertIsNone(self.payload(confirm_rec={})["status"])

    def test_slot_zero_confirmations_are_not_lost_to_a_falsy_comparison(self):
        out = self.payload(slot=0, confirm_rec={"status": "confirmed", "slot": 0})
        self.assertEqual(out["status"], "confirmed")

    def test_notified_is_reported_as_a_real_boolean(self):
        # The front end branches on it; a timestamp string leaking through would
        # still be truthy in JS but is not what the field promises.
        self.assertIs(self.payload(notified="2026-08-11T00:00:00Z")["notified"], True)
        self.assertIs(self.payload(notified=None)["notified"], False)

    def test_submitted_is_reported_as_a_real_boolean(self):
        # The front end checks `submitted === false` before telling anyone they
        # never signed up, so an absent-but-falsy value has to arrive as false
        # rather than as null/undefined, which that comparison would let through.
        self.assertIs(self.payload(submitted={"name": "Wes"})["submitted"], True)
        self.assertIs(self.payload(submitted=None)["submitted"], False)
        self.assertIs(self.payload(submitted=False)["submitted"], False)

    def test_having_an_email_is_reported_without_leaking_the_address(self):
        out = self.payload(email="w@example.com")
        self.assertIs(out["hasEmail"], True)
        self.assertNotIn("email", out)
        self.assertIs(self.payload(email="")["hasEmail"], False)

    def test_the_player_id_and_name_come_back_for_the_screen_to_show(self):
        out = self.payload(name="Wes")
        self.assertEqual(out["playerId"], "225961597")
        self.assertEqual(out["name"], "Wes")
        self.assertIs(out["found"], True)


class PlayerHasSubmittedTest(unittest.TestCase):
    """player_has_submitted: is this ID part of THIS KvK, or a stranger?"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old_cwd = os.getcwd()
        os.chdir(self.tmp)
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.addCleanup(os.chdir, self.old_cwd)

    def write_submissions(self, data):
        with open("submissions.json", "w", encoding="utf-8") as f:
            json.dump(data, f)

    def test_a_player_in_the_submissions_file_has_submitted(self):
        self.write_submissions({"225961597": {"name": "Wes"}})
        self.assertIs(server.player_has_submitted("225961597"), True)

    def test_an_id_nobody_submitted_has_not(self):
        self.write_submissions({"225961597": {"name": "Wes"}})
        self.assertIs(server.player_has_submitted("111111111"), False)

    def test_no_submissions_file_yet_means_nobody_has_submitted(self):
        self.assertIs(server.player_has_submitted("225961597"), False)

    def test_an_empty_id_is_never_a_submitter(self):
        self.write_submissions({"": {"name": "?"}})
        self.assertIs(server.player_has_submitted(""), False)
        self.assertIs(server.player_has_submitted(None), False)

    def test_an_unreadable_submissions_file_does_not_take_the_page_down(self):
        # Better to under-claim (they see the generic wording) than to 500 on a
        # player who is only trying to confirm a time.
        with open("submissions.json", "w", encoding="utf-8") as f:
            f.write("{ this is not json")
        self.assertIs(server.player_has_submitted("225961597"), False)

    def test_a_numeric_id_still_matches_its_string_key(self):
        # JSON object keys are always strings; the query string hands us one too,
        # but an internal caller may not.
        self.write_submissions({"225961597": {"name": "Wes"}})
        self.assertIs(server.player_has_submitted(225961597), True)


if __name__ == "__main__":
    unittest.main()
