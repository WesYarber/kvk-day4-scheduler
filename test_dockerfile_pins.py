"""The install line names versions, and the image has to prove it obeyed them."""

import pathlib
import unittest

from dockerfile_pins import pip_pins, verify_installed

DOCKERFILE = (pathlib.Path(__file__).resolve().parent / "Dockerfile").read_text()


class TestTheRealDockerfile(unittest.TestCase):
    def test_every_installed_package_names_a_version(self):
        pins = pip_pins(DOCKERFILE)
        self.assertTrue(pins, "no pip install line found in the Dockerfile at all")
        unpinned = [name for name, spec in pins.items() if spec is None]
        self.assertEqual([], unpinned,
                         "a bare package name can never re-install: this layer is a "
                         "permanent cache hit under WORKDIR")

    def test_pip_itself_is_upgraded_off_the_base_image(self):
        # The base image's own pip is what dependency-watch grades, and it is
        # 25.0.1 with 12 advisories against it.
        self.assertIn("pip", pip_pins(DOCKERFILE))

    def test_tzdata_is_installed_because_zoneinfo_needs_it(self):
        self.assertIn("tzdata", pip_pins(DOCKERFILE))


class TestReadingAnInstallLine(unittest.TestCase):
    def test_flags_are_not_packages(self):
        self.assertEqual({"tzdata": "==1.0"},
                         pip_pins("RUN pip install --no-cache-dir -U tzdata==1.0\n"))

    def test_a_bare_name_reads_as_unpinned_rather_than_missing(self):
        self.assertEqual({"tzdata": None}, pip_pins("RUN pip install tzdata\n"))

    def test_a_floor_is_kept_as_a_floor(self):
        self.assertEqual({"tzdata": ">=2026.1"}, pip_pins("RUN pip install tzdata>=2026.1\n"))

    def test_a_continued_line_is_one_command(self):
        text = "RUN pip install --no-cache-dir \\\n      pip==26.2.1 \\\n      tzdata==2026.4\n"
        self.assertEqual({"pip": "==26.2.1", "tzdata": "==2026.4"}, pip_pins(text))

    def test_a_run_that_is_not_an_install_is_ignored(self):
        self.assertEqual({}, pip_pins("RUN apt-get update\nCOPY server.py .\n"))

    def test_a_spec_this_reader_cannot_parse_is_not_called_pinned(self):
        self.assertEqual({"tzdata": "?"}, pip_pins("RUN pip install tzdata~=2026.1\n"))


class TestVerifyingTheImage(unittest.TestCase):
    def test_matching_versions_are_no_problem(self):
        self.assertEqual([], verify_installed({"pip": "==26.2.1"}, {"pip": "26.2.1"}))

    def test_an_old_version_in_the_image_is_reported_as_a_cache_hit(self):
        problems = verify_installed({"pip": "==26.2.1"}, {"pip": "25.0.1"})
        self.assertEqual(1, len(problems))
        self.assertIn("cache hit", problems[0])
        self.assertIn("25.0.1", problems[0])

    def test_a_newer_version_than_the_pin_is_also_a_problem(self):
        # An == pin is a statement about what is running, not a floor.
        self.assertEqual(1, len(verify_installed({"pip": "==26.2.1"}, {"pip": "26.3.0"})))

    def test_a_package_missing_from_the_image_is_reported(self):
        problems = verify_installed({"tzdata": "==2026.4"}, {})
        self.assertIn("not installed", problems[0])

    def test_a_floor_accepts_newer_and_refuses_older(self):
        self.assertEqual([], verify_installed({"tzdata": ">=2026.1"}, {"tzdata": "2026.4"}))
        self.assertEqual([], verify_installed({"tzdata": ">=2026.1"}, {"tzdata": "2026.1"}))
        self.assertEqual(1, len(verify_installed({"tzdata": ">=2026.4"}, {"tzdata": "2026.1"})))

    def test_a_floor_compares_numerically_not_as_text(self):
        # "2026.10" sorts before "2026.4" as a string.
        self.assertEqual([], verify_installed({"tzdata": ">=2026.4"}, {"tzdata": "2026.10"}))

    def test_a_version_that_cannot_be_compared_is_reported_not_passed(self):
        problems = verify_installed({"tzdata": ">=2026.4"}, {"tzdata": "2026.4b1"})
        self.assertEqual(1, len(problems))
        self.assertIn("cannot be compared", problems[0])

    def test_an_unpinned_package_is_a_problem_at_verify_time_too(self):
        problems = verify_installed({"tzdata": None}, {"tzdata": "2026.4"})
        self.assertIn("names no version", problems[0])

    def test_an_unreadable_spec_never_reports_clean(self):
        problems = verify_installed({"tzdata": "?"}, {"tzdata": "2026.4"})
        self.assertEqual(1, len(problems))
        self.assertIn("nothing checked", problems[0])


if __name__ == "__main__":
    unittest.main()
