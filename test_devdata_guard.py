"""The guard that stops the dev seeder from eating real player data.

Run with:  python3 -m unittest test_devdata_guard

seed_devdata.py writes submissions.json and data/ — the exact filenames the live
deployment keeps real submissions in. The first version of the guard checked for
a .git directory, which protects nothing: the live deployment path
is itself a git repo, so the check would have passed there and overwritten every
real submission. What actually distinguishes the two is the data, so that is what
is asserted here.
"""

import json
import os
import shutil
import tempfile
import unittest

import seed_devdata


class RefuseReasonTest(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old_cwd = os.getcwd()
        os.chdir(self.tmp)
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.addCleanup(os.chdir, self.old_cwd)

    def write_submissions(self, data):
        with open("submissions.json", "w", encoding="utf-8") as f:
            json.dump(data, f)

    def test_an_empty_directory_is_safe_to_seed(self):
        self.assertIsNone(seed_devdata.refuse_reason())

    def test_a_directory_holding_only_seeded_players_can_be_reseeded(self):
        self.write_submissions({"900000001": {"name": "NightOwl"}})
        self.assertIsNone(seed_devdata.refuse_reason())

    def test_one_real_submission_is_enough_to_refuse(self):
        # The live file had 12 real submissions in it on 2026-08-11.
        self.write_submissions({"900000001": {"name": "NightOwl"},
                                "224454209": {"name": "a real player"}})
        reason = seed_devdata.refuse_reason()
        self.assertIsNotNone(reason)
        self.assertIn("224454209", reason)

    def test_an_unreadable_submissions_file_is_treated_as_real_data(self):
        # Not provably seed data means not safe to destroy.
        with open("submissions.json", "w", encoding="utf-8") as f:
            f.write("{ truncated mid-write")
        self.assertIsNotNone(seed_devdata.refuse_reason())

    def test_the_live_path_itself_is_refused_whatever_is_in_it(self):
        # A belt-and-braces check that does not depend on reading any file: if
        # the seeder is somehow run from the deployment directory, stop there.
        os.chdir(self.old_cwd)
        real_live = seed_devdata.LIVE_PATH
        try:
            seed_devdata.LIVE_PATH = self.tmp
            os.chdir(self.tmp)
            reason = seed_devdata.refuse_reason()
            self.assertIsNotNone(reason)
            self.assertIn("live deployment", reason)
        finally:
            seed_devdata.LIVE_PATH = real_live

    def test_a_git_directory_alone_never_makes_seeding_safe(self):
        # This is the check that used to be the whole guard. The live path is a
        # git repo, so on its own it says nothing at all.
        os.mkdir(".git")
        self.write_submissions({"224454209": {"name": "a real player"}})
        self.assertIsNotNone(seed_devdata.refuse_reason())


if __name__ == "__main__":
    unittest.main()
