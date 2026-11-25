"""The country signal behind the language guess.

The portal picks a language from the browser first and only falls back to
location, so this header is the last resort for one specific player: the one
whose phone shipped in English and was never changed, sitting in a country
where nobody around them reads it.

Getting this wrong is quiet in both directions. A country invented from a
header we do not understand redraws the page in a language the reader cannot
read; a country dropped when it was really there leaves them on English. So
every branch here is pinned.
"""

import unittest

import server


class HeaderBag(dict):
    """Header lookups on http.server are case-insensitive; a plain dict is not.

    Testing against a plain dict would let a `headers.get('cf-ipcountry')` pass
    here and fail against Cloudflare, which sends `CF-IPCountry`.
    """

    def get(self, name, default=None):
        for key, value in self.items():
            if key.lower() == str(name).lower():
                return value
        return default


class CountryFromHeadersTests(unittest.TestCase):

    def test_reads_the_cloudflare_country_header(self):
        self.assertEqual(
            server.country_from_headers(HeaderBag({'CF-IPCountry': 'BR'})), 'BR')

    def test_is_case_insensitive_about_the_header_name(self):
        # nginx normalizes header names on the way through, and Cloudflare's own
        # casing has changed before now.
        self.assertEqual(
            server.country_from_headers(HeaderBag({'cf-ipcountry': 'br'})), 'BR')

    def test_uppercases_the_value_so_the_client_map_matches(self):
        # The front end's country table is keyed 'BR', not 'br'. A lowercase
        # answer would look perfectly valid and match nothing.
        self.assertEqual(
            server.country_from_headers(HeaderBag({'CF-IPCountry': 'tr'})), 'TR')

    def test_trims_surrounding_whitespace(self):
        self.assertEqual(
            server.country_from_headers(HeaderBag({'CF-IPCountry': ' DE '})), 'DE')

    def test_falls_back_to_a_generic_country_header(self):
        self.assertEqual(
            server.country_from_headers(HeaderBag({'X-Country-Code': 'JP'})), 'JP')

    def test_prefers_cloudflare_when_both_are_present(self):
        self.assertEqual(
            server.country_from_headers(
                HeaderBag({'CF-IPCountry': 'FR', 'X-Country-Code': 'JP'})), 'FR')

    def test_no_header_at_all_is_empty_not_a_guess(self):
        # This is the dev harness, a LAN visit, and any request that did not come
        # through Cloudflare. '' is a supported answer, not a failure.
        self.assertEqual(server.country_from_headers(HeaderBag({})), '')
        self.assertEqual(server.country_from_headers(None), '')

    def test_cloudflares_unknown_marker_is_not_a_country(self):
        # 'XX' is what Cloudflare sends when it cannot place the address. It is
        # two letters, so a naive length check would sail straight past it.
        self.assertEqual(
            server.country_from_headers(HeaderBag({'CF-IPCountry': 'XX'})), '')

    def test_tor_traffic_is_not_a_country(self):
        # 'T1' means the request came over Tor. Also two characters, and it says
        # nothing whatsoever about what the reader speaks.
        self.assertEqual(
            server.country_from_headers(HeaderBag({'CF-IPCountry': 'T1'})), '')

    def test_rejects_anything_that_is_not_two_letters(self):
        for value in ('', '   ', 'BRA', 'B', '12', 'B1', 'US,GB', 'unknown'):
            with self.subTest(value=value):
                self.assertEqual(
                    server.country_from_headers(HeaderBag({'CF-IPCountry': value})), '',
                    f'{value!r} should not be read as a country')

    def test_an_empty_header_falls_through_to_the_next_one(self):
        # Cloudflare present but empty, with a real value behind it: the empty
        # one must not shadow the usable one.
        self.assertEqual(
            server.country_from_headers(
                HeaderBag({'CF-IPCountry': '', 'X-Country-Code': 'IT'})), 'IT')

    def test_every_country_it_can_return_is_a_plausible_iso_code(self):
        for code in ('BR', 'MX', 'TR', 'SA', 'VN', 'ID', 'CN', 'JP', 'KR', 'RU'):
            with self.subTest(code=code):
                got = server.country_from_headers(HeaderBag({'CF-IPCountry': code}))
                self.assertEqual(got, code)
                self.assertTrue(got.isalpha() and got.isupper() and len(got) == 2)


if __name__ == '__main__':
    unittest.main()
