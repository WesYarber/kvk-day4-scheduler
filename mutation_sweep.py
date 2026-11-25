"""Delete each decision the popup flow added, and check a test notices.

A green suite proves the code passes its tests. It does not prove the tests would
fail if the code were wrong - and a guard nobody tests is a guard that quietly stops
guarding. So: apply one sabotage at a time, run the suite, and require it to go RED.
A survivor is a decision with no test behind it.

    python3 mutation_sweep.py

The originals are held in memory and restored in a `finally`, and the script verifies
byte-for-byte at the end that every file is back as it was. It never touches git, so
uncommitted work is safe.
"""

import os
import shutil
import subprocess
import sys

AUTH = "yarber_auth.py"
SERVER = "server.py"
LANDING = "landing.js"
SCHEDULING = "scheduling.js"
SEED = "seed_devdata.py"
I18N = "i18n.js"
I18N_DOM = "i18n-dom.js"
INDEX = "index.html"
SUBMIT = "submit.html"
PINS = "dockerfile_pins.py"
DOCKERFILE = "Dockerfile"

# (name, file, find, replace) - `find` must appear exactly once.
MUTATIONS = [
    ("the via= allowlist: forward any hint the URL asks for",
     AUTH,
     '        if idp_hint in KNOWN_IDP_HINTS:\n            params["idp_hint"] = idp_hint',
     '        if idp_hint:\n            params["idp_hint"] = idp_hint'),

    ("remembering this was a popup: never record it",
     AUTH,
     '        if popup:\n            payload["popup"] = True',
     '        if False:\n            payload["popup"] = True'),

    ("reading the popup flag back: always say no",
     AUTH,
     '        popup = bool(pending and pending.get("popup"))',
     '        popup = False'),

    ("the popup branch on success: redirect instead of reporting back",
     AUTH,
     '        if popup:\n            # `next_path` goes onto',
     '        if False:\n            # `next_path` goes onto'),

    ("the popup page is not told where they were",
     AUTH,
     'self.popup_page("signed-in", next_path=next_path)',
     'self.popup_page("signed-in")'),

    ("the signed-out page forgets where this app sends people",
     AUTH,
     'self.popup_page("signed-out", next_path=self.signed_out_redirect)',
     'self.popup_page("signed-out")'),

    ("any next at all is good enough to send a signed-in person to",
     AUTH,
     '        back = safe_next(next_path)',
     '        back = next_path'),

    ("the popup branch on failure: render the full-page error in the window",
     AUTH,
     '            if e.popup:\n                return self._html(self.popup_page("error", str(e)), 400, e.set_cookies)',
     '            if False:\n                return self._html(self.popup_page("error", str(e)), 400, e.set_cookies)'),

    ("where the popup lands after signing out: send it to the site instead",
     AUTH,
     '        after = self.origin + (self.base + "/done" if popup else self.signed_out_redirect)',
     '        after = self.origin + self.signed_out_redirect'),

    ("the COOP header that keeps the popup page in its opener's context",
     AUTH,
     '                   ("Cross-Origin-Opener-Policy", "unsafe-none")]\n        headers += [("Set-Cookie", c) for c in set_cookies]\n        return AuthResponse(status, headers, body)',
     '                   ]\n        headers += [("Set-Cookie", c) for c in set_cookies]\n        return AuthResponse(status, headers, body)'),

    ("the asset allowlist: serve anything under /auth/ that looks like a file",
     AUTH,
     '        if method == "GET" and route[1:] in self.ASSETS:',
     '        if method == "GET" and "." in route[1:]:'),

    # --- canSignIn on /auth/me (2026-09-20) -------------------------------------------
    # Every one of these produces an /auth/me that answers 200 with a plausible JSON
    # body. The whole point of the field is that an HTTP-level check cannot tell a
    # working door from a shut one, so nothing but a test can tell these from the truth.

    ("canSignIn: say yes on every hostname, the guess the field exists to replace",
     AUTH,
     '        return here == there',
     '        return True'),

    ("canSignIn: compare the Host header raw, so a proxied port reads as another host",
     AUTH,
     '        here = self.hostname_of(host)',
     '        here = (host or "").strip().lower() or None'),

    ("canSignIn: send a null when we cannot answer, which a reader coerces to false",
     AUTH,
     '        return {} if available is None else {"canSignIn": available}',
     '        return {"canSignIn": available}'),

    ("canSignIn: an app with no IdP client at all still claims a working door",
     AUTH,
     '        if not self.client:\n            # Sign-in is not configured at all here',
     '        if False:\n            # Sign-in is not configured at all here'),

    ("canSignIn: ignore the app's own answer and guess from the hostname anyway",
     AUTH,
     '        if callable(self.can_sign_in):\n            return bool(self.can_sign_in(host))',
     '        if False:\n            return bool(self.can_sign_in(host))'),

    ("canSignIn: an app that hardcoded the answer has it overridden by the guess",
     AUTH,
     '        if isinstance(self.can_sign_in, bool):\n            return self.can_sign_in',
     '        if False:\n            return self.can_sign_in'),

    ("canSignIn: the field is about the visitor, so only signed-out people get it",
     AUTH,
     '        payload.update(self._availability(host))',
     '        payload.update({} if claims else self._availability(host))'),

    ("canSignIn: the server stops forwarding the Host header and the field vanishes",
     SERVER,
     "self.headers.get('Cookie', ''), body,\n                                 host=self.headers.get('Host', ''))",
     "self.headers.get('Cookie', ''), body)"),

    ("no-store on /auth/me: let the edge cache one person's name",
     AUTH,
     '        headers = [("Content-Type", "application/json; charset=utf-8"),\n                   ("Cache-Control", "no-store")]',
     '        headers = [("Content-Type", "application/json; charset=utf-8")]'),

    ("the app's own session resolver: only ever read this client's cookie",
     AUTH,
     '        claims = (self.resolve_user or self.client.session_from)(cookie_header)',
     '        claims = self.client.session_from(cookie_header)'),

    ("escaping the failure message before it reaches the popup page",
     AUTH,
     '            said = "Sign-in failed: " + escape_html(message)',
     '            said = "Sign-in failed: " + str(message)'),

    ("no-store on the widget files, behind a cache we cannot purge",
     AUTH,
     '            ("Cache-Control", "no-store"),\n        ], self._assets[name])',
     '        ], self._assets[name])'),

    # --- Player ID verification (server.py) ---------------------------------
    # Every one of these, if it survived, would let the planner tell a real
    # player their ID is invalid while upstream is simply down.

    ("an unrecognized errorKey: round it down to 'the player is fake'",
     SERVER,
     '    return PLAYER_VERDICT_BY_ERROR_KEY.get(error_key, "unknown")',
     '    return PLAYER_VERDICT_BY_ERROR_KEY.get(error_key, "missing")'),

    ("errorKey case folding: compare it raw",
     SERVER,
     '    error_key = str((payload.get("meta") or {}).get("errorKey") or "").upper()\n'
     '    return PLAYER_VERDICT_BY_ERROR_KEY.get(error_key, "unknown")',
     '    error_key = str((payload.get("meta") or {}).get("errorKey") or "")\n'
     '    return PLAYER_VERDICT_BY_ERROR_KEY.get(error_key, "unknown")'),

    ("a successful redemption proves the player is real: stop counting it",
     SERVER,
     '    if str(payload.get("status") or "").lower() == "success":\n'
     '        # A code that cannot exist should never redeem, but if upstream says it\n'
     '        # did, the player is certainly real.\n'
     '        return "exists"',
     '    if False:\n'
     '        return "exists"'),

    ("the blacklist gate: let anything that is not a success write to it",
     SERVER,
     '    return PLAYER_VERDICT_BY_ERROR_KEY.get(error_key) == "missing"',
     '    return PLAYER_VERDICT_BY_ERROR_KEY.get(error_key) != "exists"'),

    ("retrying an inconclusive probe: give up after one attempt",
     SERVER,
     '        verdict = probe_player_once(player_id, kingdom)\n'
     '        if verdict != "unknown":\n            break',
     '        verdict = probe_player_once(player_id, kingdom)\n'
     '        break'),

    ("caching only a definite answer: cache the outage too",
     SERVER,
     '    if verdict != "unknown":\n'
     '        with _verify_lock:\n'
     '            _verify_cache[key] = (verdict, now + VERIFY_CACHE_TTL)',
     '    if True:\n'
     '        with _verify_lock:\n'
     '            _verify_cache[key] = (verdict, now + VERIFY_CACHE_TTL)'),

    ("the cache expiry check: never expire an entry",
     SERVER,
     '        if cached and cached[1] > now:',
     '        if cached:'),

    ("the cache key: forget which kingdom the answer was about",
     SERVER,
     '    key = (player_id, int(kingdom))',
     '    key = (player_id,)'),

    ("normalizing the player ID: trust whatever was typed",
     SERVER,
     '    player_id = str(player_id).strip()\n    kingdom = KINGDOM_ID if kingdom is None else kingdom',
     '    kingdom = KINGDOM_ID if kingdom is None else kingdom'),

    ("always making at least one attempt",
     SERVER,
     '    for attempt in range(max(1, attempts)):',
     '    for attempt in range(attempts):'),

    ("the caller's kingdom: ignore it and always use the default",
     SERVER,
     '    kingdom = KINGDOM_ID if kingdom is None else kingdom',
     '    kingdom = KINGDOM_ID'),

    ("verifying an unknown player at all: just report them missing",
     SERVER,
     '    verdict = verify(player_id)\n    details["lookupStatus"] = verdict',
     '    verdict = "missing"\n    details["lookupStatus"] = verdict'),

    ("letting a verified player through: keep found False",
     SERVER,
     '    if verdict == "exists":\n'
     '        # Real, but player-info gave us no name or town center level, so the\n'
     '        # form\'s defaults stand and the player fills them in themselves.\n'
     '        details["found"] = True',
     '    if False:\n        details["found"] = True'),

    ("skipping the probe for a player we already know",
     SERVER,
     '    if details.get("found"):\n'
     '        details["lookupStatus"] = "exists"\n'
     '        return details',
     '    if False:\n'
     '        details["lookupStatus"] = "exists"\n'
     '        return details'),

    ("reporting the kingdom the answer is about",
     SERVER,
     '    details["kingdomId"] = KINGDOM_ID',
     '    details.pop("kingdomId", None)'),

    # --- the confirm-your-time landing (server side) ---

    ("the stale-confirmation guard: trust a confirmation made for any slot",
     SERVER,
     "    status = rec.get('status') if (slot is not None and rec.get('slot') == slot) else None",
     "    status = rec.get('status')"),

    ("the has-a-slot check before adding times: use truthiness",
     SERVER,
     '    if slot is not None:\n        su, eu = slot_to_utc_str(int(slot))',
     '    if slot:\n        su, eu = slot_to_utc_str(int(slot))'),

    ("reporting notified as a real boolean: pass the raw value through",
     SERVER,
     '        "notified": bool(notified),',
     '        "notified": notified,'),

    ("reporting submitted as a real boolean: pass the raw value through",
     SERVER,
     '        "submitted": bool(submitted),',
     '        "submitted": submitted,'),

    ("the submissions lookup: assume everyone asking has submitted",
     SERVER,
     "                return str(pid) in json.load(f)",
     "                return True"),

    ("string-keying the submissions lookup: compare the raw id",
     SERVER,
     "                return str(pid) in json.load(f)",
     "                return pid in json.load(f)"),

    ("the empty-id guard on the submissions lookup",
     SERVER,
     "    if not pid:\n        return False\n    try:\n        if os.path.exists('submissions.json'):",
     "    if False:\n        return False\n    try:\n        if os.path.exists('submissions.json'):"),

    # --- is the confirm round open? (the flag that turned itself off) ---

    ("merging into the schedule on save: rebuild it and lose notifiedAt",
     SERVER,
     "    doc = dict(existing or {})\n    doc[\"assignments\"] = assignments",
     "    doc = {}\n    doc[\"assignments\"] = assignments"),

    ("treating an absent board as an empty one instead of raising",
     SERVER,
     "    assignments = assignments or {}\n    found = False",
     "    found = False"),

    ("requiring the emailed slot to be the slot they hold NOW",
     SERVER,
     "            if int(current) != int(emailed_slot):\n                continue",
     "            if False:\n                continue"),

    ("slot 0 counting as evidence: drop it with a truthiness check",
     SERVER,
     "        if current is None:\n            continue",
     "        if not current:\n            continue"),

    ("evidence with no timestamp still opening the round",
     SERVER,
     "    return earliest or fallback or \"1970-01-01T00:00:00Z\"",
     "    return earliest"),

    ("writing a repaired notifiedAt back to disk",
     SERVER,
     "        if derived:\n            sched['notifiedAt'] = derived",
     "        if False:\n            sched['notifiedAt'] = derived"),

    ("this cycle's submitted name winning over the stale roster one",
     SERVER,
     "        for source in (subs, roster, confs):",
     "        for source in (roster, subs, confs):"),

    # --- the confirm-your-time landing (browser side) ---

    ("declining counts as answering: drop it from the answered list",
     LANDING,
     "  var ANSWERED = ['confirmed', 'unavailable'];",
     "  var ANSWERED = ['confirmed'];"),

    ("the localStorage placeholder guard: accept the text 'null' as an ID",
     LANDING,
     "    if (!id || id === 'null' || id === 'undefined') return '';",
     "    if (!id) return '';"),

    ("normalizing the remembered ID before deciding: use it raw",
     LANDING,
     "    return rememberedPlayerId(state.rememberedId) ? 'slot' : 'ask-id';",
     "    return state.rememberedId ? 'slot' : 'ask-id';"),

    ("confirm mode as the gate: put every portal visit into the confirm flow",
     LANDING,
     "    if (!state.confirmParam) return 'form';",
     "    if (false) return 'form';"),

    ("leaving organizers alone with the FORM: nudge them to submit too",
     LANDING,
     "      if (state.isEditor) return 'none';",
     "      if (false) return 'none';"),

    ("the editor rule staying inside the pre-notified branch: silence them always",
     LANDING,
     "    if (!state.notified) {\n      if (state.isEditor) return 'none';",
     "    if (state.isEditor) return 'none';\n    if (!state.notified) {"),

    ("not re-prompting someone who already submitted, pre-schedule",
     LANDING,
     "      return state.hasSubmitted ? 'none' : 'form';",
     "      return 'form';"),

    ("the signed-in account outranking what the browser remembers",
     LANDING,
     "    return rememberedPlayerId(state.linkedPlayerId) ||\n           rememberedPlayerId(state.storedPlayerId);",
     "    return rememberedPlayerId(state.storedPlayerId) ||\n           rememberedPlayerId(state.linkedPlayerId);"),

    ("normalizing the linked account's ID: /api/me returns it as a number",
     LANDING,
     "    return rememberedPlayerId(state.linkedPlayerId) ||",
     "    return (state.linkedPlayerId || '') ||"),

    ("'no slot' vs 'never looked': collapse them with truthiness",
     LANDING,
     "    if (state.slot === null) return 'none';",
     "    if (!state.slot) return 'none';"),

    ("not nagging a player who already answered",
     LANDING,
     "    if (hasAnswered(state.slotStatus)) return 'none';",
     "    if (false) return 'none';"),

    # --- the dev seeder's guard over real player data ---

    ("refusing to seed the live deployment directory",
     SEED,
     "    if os.path.realpath(os.getcwd()) == os.path.realpath(LIVE_PATH):",
     "    if False:"),

    ("spotting real submissions: treat every id as seed data",
     SEED,
     "    real = [pid for pid in existing if not str(pid).startswith(DEV_ID_PREFIX)]",
     "    real = []"),

    ("an unreadable submissions.json: assume it was ours",
     SEED,
     '        return "submissions.json is here and could not be read"',
     "        return None"),

    # --- the rules of the board: parsers, points, slots, auto-schedule ---

    ("splitting a range that crosses midnight: keep it as one backwards interval",
     SCHEDULING,
     "            if (start > end) {",
     "            if (false) {"),

    ("a range ending at 00:00: leave it as a zero-length window",
     SCHEDULING,
     "            if (end === 0 && start > 0) end = 24;",
     "            if (false) end = 24;"),

    ("whole-word 'or': let it eat the one inside 'before' again",
     SCHEDULING,
     "      .replace(/\\bor\\b/gi, ',')",
     "      .replace(/or/gi, ',')"),

    ("a bare 'anytime': strip it as noise and schedule the player nowhere",
     SCHEDULING,
     "        if (saidAnytime) intervals.push({ start: 0, end: 24, raw: parts[i].trim() });",
     "        if (false) intervals.push({ start: 0, end: 24, raw: parts[i].trim() });"),

    ("military time: read a 3-digit answer as an hour number",
     SCHEDULING,
     "    if (s.length === 3 || s.length === 4) {",
     "    if (s.length === 4) {"),

    ("12am: leave it as hour 12, in the middle of the afternoon",
     SCHEDULING,
     "      if (!isPm && hrs === 12) hrs = 0;",
     "      if (false) hrs = 0;"),

    ("a speedup range like '5-7 days': take the first number instead of the middle",
     SCHEDULING,
     "      return ((parseFloat(p1) + parseFloat(p2)) / 2).toString();",
     "      return p1;"),

    ("a bare speedup number: read it as hours rather than days",
     SCHEDULING,
     "      if (!unit) {\n        totalDays += num;",
     "      if (!unit) {\n        totalDays += num / 24;"),

    ("the town center cascade: test the low tiers before the high ones",
     SCHEDULING,
     "    if (has(str, ['T10', '30'])) return fallback;",
     "    if (has(str, ['T10'])) return fallback;"),

    ("the negative-speedups guard in the points formula",
     SCHEDULING,
     "    if (!speedupDays || speedupDays <= 0) return 0;",
     "    if (speedupDays === 0) return 0;"),

    ("general speedups: count them whether the organizer asked or not",
     SCHEDULING,
     "    return includeGeneral ? training + general : training;",
     "    return training + general;"),

    ("the exclusive end of an availability window",
     SCHEDULING,
     "      if (intervals[i].start < slotEnd && intervals[i].end > slotStart) return true;",
     "      if (intervals[i].start <= slotEnd && intervals[i].end >= slotStart) return true;"),

    ("an unscheduled player: run the conflict check on their missing slot",
     SCHEDULING,
     "    if (slotIndex === null || slotIndex === undefined) return false;",
     "    if (!slotIndex) return !slotIndex && false;"),

    ("most-constrained-first: schedule the most flexible players first instead",
     SCHEDULING,
     "      if (countA !== countB) return countA - countB;",
     "      if (countA !== countB) return countB - countA;"),

    ("the sentinel that sorts a player with no availability last",
     SCHEDULING,
     "      var countA = counts[a.name] === 0 ? 999 : counts[a.name];",
     "      var countA = counts[a.name];"),

    ("displacement only downward: let an equal-scoring player evict an occupant",
     SCHEDULING,
     "        if (uPoints > occupantPoints && occupantPoints < lowestPoints) {",
     "        if (uPoints >= occupantPoints && occupantPoints < lowestPoints) {"),

    ("preferring an empty slot to displacing someone",
     SCHEDULING,
     "          bestSlot = slot;\n          lowestPoints = -1;\n          occupantToDisplace = null;\n          break;",
     "          continue;"),

    ("prototype-free bookkeeping: a player named 'constructor' reads as already given up",
     SCHEDULING,
     "    var failedToDisplace = Object.create(null);",
     "    var failedToDisplace = {};"),

    ("the K/M formatting boundaries",
     SCHEDULING,
     "    if (val >= 1000) return (val / 1000).toFixed(1) + 'K';",
     "    if (val > 1000) return (val / 1000).toFixed(1) + 'K';"),

    ("Combat Day is Thursday: shift it a day",
     SCHEDULING,
     "  var COMBAT_DAY_UTC = 4; // Date#getUTCDay(): Sunday is 0, so Thursday is 4.",
     "  var COMBAT_DAY_UTC = 3; // Date#getUTCDay(): Sunday is 0, so Thursday is 4."),

    ("Combat Day in UTC: read the viewer's local day instead",
     SCHEDULING,
     "    return now.getUTCDay() === COMBAT_DAY_UTC;",
     "    return now.getDay() === COMBAT_DAY_UTC;"),

    ("the countdown's zero on Thursday itself: let it run backwards to this morning",
     SCHEDULING,
     "    if (isCombatDay(now)) return 0;\n    var daysAhead",
     "    var daysAhead"),

    ("the countdown's wrap to the NEXT Thursday",
     SCHEDULING,
     "    var daysAhead = (COMBAT_DAY_UTC - now.getUTCDay() + 7) % 7;",
     "    var daysAhead = COMBAT_DAY_UTC - now.getUTCDay();"),

    ("a countdown of NaN or a past date rendering as a live clock",
     SCHEDULING,
     "    if (!(ms > 0)) return '00:00:00';",
     "    if (ms === 0) return '00:00:00';"),

    ("dropping the '0d ' from a countdown under a day",
     SCHEDULING,
     "    return days > 0 ? days + 'd ' + clock : clock;",
     "    return days >= 0 ? days + 'd ' + clock : clock;"),

    # ---------------------------------------------------------------- language
    # Every one of these produces a page that renders perfectly and is simply in
    # the wrong language, or says the wrong thing in the right one. There is no
    # exception to catch anywhere in this group, which is the whole reason it is
    # here.

    ("a regional tag is not reduced, so pt-BR falls through to English",
     I18N,
     "    var base = t.split('-')[0];",
     "    var base = t;"),

    ("the country outranks the device the reader actually set",
     I18N,
     """    var fromBrowser = matchBrowserLanguages(state.browserLanguages);
    if (fromBrowser) return { lang: fromBrowser, source: 'browser' };

    var fromCountry = languageForCountry(state.country);
    if (fromCountry) return { lang: fromCountry, source: 'country' };""",
     """    var fromCountry = languageForCountry(state.country);
    if (fromCountry) return { lang: fromCountry, source: 'country' };

    var fromBrowser = matchBrowserLanguages(state.browserLanguages);
    if (fromBrowser) return { lang: fromBrowser, source: 'browser' };"""),

    ("a stored choice no longer outranks the guesses",
     I18N,
     "    var saved = normalizeTag(state.saved);\n    if (saved) return { lang: saved, source: 'saved' };",
     "    var saved = '';\n    if (saved) return { lang: saved, source: 'saved' };"),

    ("the browser list stops at the first tag instead of the first known one",
     I18N,
     "      var hit = normalizeTag(list[i]);\n      if (hit) return hit;",
     "      return normalizeTag(list[i]);"),

    ("an unknown browser language answers English, robbing the country of its turn",
     I18N,
     "  function matchBrowserLanguages(tags) {\n    if (!tags) return '';",
     "  function matchBrowserLanguages(tags) {\n    if (!tags) return 'en';"),

    ("a country guess with no catalog behind it is used anyway",
     I18N,
     "    return code && isSupported(code) ? code : '';",
     "    return code || '';"),

    ("the late country answer overrides a language the device named",
     I18N,
     "    if (!current || current.source !== 'default') return '';",
     "    if (!current) return '';"),

    ("the offer is made to someone who already chose their language",
     I18N,
     "    if (current.source !== 'browser') return '';",
     "    if (current.source === 'never') return '';"),

    ("a missing string falls back to nothing instead of to English",
     I18N,
     """      var english = catalogs.en;
      if (english && Object.prototype.hasOwnProperty.call(english, key)) text = english[key];""",
     "      text = null;"),

    ("an inherited Object property is served as a translation",
     I18N,
     "    if (chosen && Object.prototype.hasOwnProperty.call(chosen, key)) text = chosen[key];",
     "    if (chosen && chosen[key] !== undefined) text = chosen[key];"),

    ("an unsupplied parameter is printed as undefined into the sentence",
     I18N,
     "      return (value === undefined || value === null) ? whole : String(value);",
     "      return String(value);"),

    # The bug a screenshot found: in Arabic the confirm screen rendered
    # "UTC 15:30 - 15:00", telling the player their slot ran backwards.
    ("clock times are no longer isolated from right-to-left reordering",
     I18N,
     "    return '\\u2066' + String(value) + '\\u2069';",
     "    return String(value);"),

    ("Arabic mirrors any page, including the dashboard's Gantt clock",
     I18N_DOM,
     "      if (html.hasAttribute('data-i18n-dir')) html.setAttribute('dir', info.dir);",
     "      html.setAttribute('dir', info.dir);"),

    # applyDocument's two title guards are deliberately NOT swept, and both were
    # long-standing survivors here before anyone worked out why. They are
    # equivalent mutants, not untested decisions. Widening `title[data-i18n]` to
    # plain `title` changes nothing: getAttribute returns null on an unkeyed
    # title, translate() hands the null straight back, and the falsy check keeps
    # the tab as the page wrote it. Dropping that falsy check changes nothing
    # either: translate() returns the key itself as its last resort, which is
    # truthy, and the catalog suite forbids an empty string. Both are worth
    # keeping in the source as belt and braces; neither can be sabotaged.

    ("a language with no catalog is accepted and blanks the page",
     I18N_DOM,
     "    if (!normalized) return false;",
     "    if (!normalized) normalized = code;"),

    ("one throwing listener stops the rest of the page redrawing",
     I18N_DOM,
     "      try { fn(normalized); } catch (e) { /* one bad listener must not stop the redraw */ }",
     "      fn(normalized);"),

    ("?lang= is matched loosely, so ?language=de is read as a choice",
     I18N_DOM,
     "    var m = /[?&]lang=([^&]+)/.exec(q);",
     "    var m = /lang=([^&]+)/.exec(q);"),

    ("a failed country lookup takes the page down with it",
     I18N_DOM,
     "      .catch(function () { return ''; });",
     "      .catch(function (e) { throw e; });"),

    # Every clock time on these pages is Latin. A points total in Arabic-Indic
    # digits beside them reads as a different kind of number, not the same one
    # written politely.
    ("Arabic numbers switch to Arabic-Indic digits the clock times do not use",
     I18N,
     "    var tag = (lang === 'ar') ? 'ar-u-nu-latn' : (lang || 'en');",
     "    var tag = (lang || 'en');"),

    ("a language tag Intl rejects throws out of a points figure",
     I18N,
     "    try {\n      return n.toLocaleString(tag);\n    } catch (e) {\n      return String(n);\n    }",
     "    return n.toLocaleString(tag);"),

    # The dashboard's Gantt grid is a clock: time runs left to right whatever
    # script surrounds it. Mirroring it does not look broken - it looks like a
    # schedule, and it is the wrong one.
    ("the dashboard opts in to Arabic mirroring like the portal does",
     INDEX,
     '<html lang="en">',
     '<html lang="en" data-i18n-dir>'),

    # translate() returns the key itself when nothing carries it, so a typo
    # renders "dash.upNxt" in all fourteen languages rather than going blank.
    ("a data-i18n key nothing carries, which renders as the key",
     INDEX,
     'data-i18n="dash.upNext"',
     'data-i18n="dash.upNxt"'),

    ("the submission portal stops loading the catalogs",
     SUBMIT,
     '  <script src="translations.js?v=2"></script>\n',
     ''),

    # Closing a KvK. confirmations.json is the one data file the reset used to
    # leave alone, because it carries each player's confirm token - and it
    # carried last round's ANSWER with it, which then matched the next board on
    # nothing but a slot number.
    ("the archive stops retiring last round's answers",
     SERVER,
     "    save_confirmations(retire_round_answers(confirmations))",
     "    save_confirmations(confirmations)"),

    ("an emailed slot is not treated as round-specific",
     SERVER,
     'ROUND_ANSWER_FIELDS = ("status", "slot", "updatedAt", "emailedAt", "emailedSlot",\n                       "manualBy")',
     'ROUND_ANSWER_FIELDS = ("status", "slot", "updatedAt", "emailedAt",\n                       "manualBy")'),

    ("the retired record keeps whatever status it had",
     SERVER,
     '        kept["status"] = "pending"',
     '        kept["status"] = rec.get("status", "pending")'),

    ("retirement keeps the answers and drops the identity",
     SERVER,
     "        kept = {k: v for k, v in rec.items() if k not in ROUND_ANSWER_FIELDS}",
     "        kept = {k: v for k, v in rec.items() if k in ROUND_ANSWER_FIELDS}"),

    ("retirement edits the caller's records instead of copying them",
     SERVER,
     "        kept = {k: v for k, v in rec.items() if k not in ROUND_ANSWER_FIELDS}\n",
     "        kept = rec\n        for _k in ROUND_ANSWER_FIELDS:\n            kept.pop(_k, None)\n"),

    ("a record that is not a dict takes the reset down",
     SERVER,
     "        if not isinstance(rec, dict):",
     "        if False:"),

    # The snapshot is the only copy of who agreed to the archived board, now
    # that the live file is cleared.
    ("the past KvK is archived without its answers",
     SERVER,
     '        "csv": csv_text,\n        "confirmations": confirmations,',
     '        "csv": csv_text,'),

    # The snapshot is written before a single live file is touched, so a crash
    # anywhere below leaves the archive on disk and the live data intact.
    # An old email link, clicked after the archive, is how the stale answers
    # come back one player at a time.
    ("a confirm click between KvKs is recorded anyway",
     SERVER,
     "        if current_slot is None and not self._schedule_notified():",
     "        if False:"),

    ("the between-KvKs refusal swallows an OPEN round's fallback too",
     SERVER,
     "        if current_slot is None and not self._schedule_notified():",
     "        if current_slot is None:"),

    ("the snapshot is never written to disk",
     SERVER,
     "    with open(os.path.join(ARCHIVE_DIR, fname), 'w', encoding='utf-8') as f:\n        json.dump(snapshot, f, indent=2)",
     "    def _write_snapshot():\n        with open(os.path.join(ARCHIVE_DIR, fname), 'w', encoding='utf-8') as f:\n            json.dump(snapshot, f, indent=2)"),

    # The image's pip layer never re-executes on an ordinary rebuild, so a
    # package named with no version is frozen for good. These are the decisions
    # that make that visible instead of silent.
    ("the Dockerfile stops naming versions at all",
     DOCKERFILE,
     "RUN pip install --no-cache-dir --upgrade pip==26.2.1 tzdata==2026.4",
     "RUN pip install --no-cache-dir --upgrade pip tzdata"),

    ("the Dockerfile stops upgrading pip off the base image",
     DOCKERFILE,
     "--upgrade pip==26.2.1 tzdata==2026.4",
     "tzdata==2026.4"),

    ("a flag is read as a package to install",
     PINS,
     "            if arg.startswith(_FLAGISH):\n                continue",
     "            if False:\n                continue"),

    ("a bare package name reads as pinned",
     PINS,
     "    return arg.strip(), None",
     '    return arg.strip(), ""'),

    ("a continued install line is read as separate lines",
     PINS,
     r'    joined = dockerfile_text.replace("\\\n", " ")',
     "    joined = dockerfile_text"),

    ("every RUN is treated as an install line",
     PINS,
     '        if "pip install" not in command:\n            continue',
     "        if False:\n            continue"),

    ("an unpinned package verifies clean against the image",
     PINS,
     '        if spec is None:\n            problems.append("%s names no version in the Dockerfile" % name)',
     '        if False:\n            problems.append("%s names no version in the Dockerfile" % name)'),

    ("a spec the reader cannot parse verifies clean",
     PINS,
     '        if spec == "?":',
     "        if False:"),

    ("a package missing from the image is not noticed",
     PINS,
     "        if not have:",
     "        if False:"),

    ("an == pin is treated as a floor, so a cache hit passes",
     PINS,
     "            if have != wanted:",
     "            if _compare(have, wanted) == 1:"),

    ("versions are compared as text, so 2026.10 is older than 2026.4",
     PINS,
     "        a = tuple(int(part) for part in left.split(\".\"))\n        b = tuple(int(part) for part in right.split(\".\"))",
     "        a, b = left, right"),

    ("a version that cannot be compared is called satisfied",
     PINS,
     "            if order is None:",
     "            if False:"),

    ("a version below the floor is accepted",
     PINS,
     "            elif order < 0:",
     "            elif False:"),
    # The free appointment window (2026-10-07): Auto Schedule leaves it empty.
    ("free window: count a blocked slot toward how constrained a player is",
     SCHEDULING,
     "        if (canTake(player, s)) count++;",
     "        if (isPlayerAvailableForSlot(player, s)) count++;"),
    ("free window: greedy fill ignores it",
     SCHEDULING,
     "        if (canTake(player, s) && !slotOccupied[s]) {",
     "        if (isPlayerAvailableForSlot(player, s) && !slotOccupied[s]) {"),
    ("free window: displacement ignores it",
     SCHEDULING,
     "        if (!canTake(u, slot)) continue;",
     "        if (!isPlayerAvailableForSlot(u, slot)) continue;"),
    ("free window: blocked slots are bookable after all",
     SCHEDULING,
     "      return !blocked[slot] && isPlayerAvailableForSlot(player, slot);",
     "      return isPlayerAvailableForSlot(player, slot);"),
    ("free window: 00:00-24:00 reserves nothing",
     SCHEDULING,
     "    if (length === 0 && start !== end) length = SLOTS_PER_DAY;\n",
     ""),
    ("free window: an out-of-range setting is trusted",
     SCHEDULING,
     "    if (!isBoundary(start) || !isBoundary(end)) return [];\n",
     ""),
    ("free window: no upper bound on a boundary",
     SCHEDULING,
     "n >= 0 && n <= SLOTS_PER_DAY;",
     "n >= 0;"),
]

# A suite that has not finished in this long is not going to. Sabotage can turn
# working code into a program that never returns - the auto-scheduler's
# displacement loop only terminates because a player must STRICTLY outscore the
# occupant they evict, so relaxing that to >= lets two equal players evict each
# other forever. Without this ceiling the sweep hangs there with a mutation still
# applied to the working tree, which is the one state this script must never be
# left in. A hang is a failure, so it counts as killed.
SUITE_TIMEOUT_SECONDS = 120


# CPython decides a __pycache__ entry is current by comparing the SOURCE's
# mtime-in-whole-seconds and its byte SIZE against the two numbers stored in the
# .pyc header. This sweep writes a file, runs a suite and restores it several
# times a second, so a mutation that changes no bytes in LENGTH -- "unknown" ->
# "missing", >= for >, a swapped pair of names -- lands in the same mtime second
# at the same size as the write before it, and the interpreter runs the CACHED
# bytecode of the unmutated file. The suite passes, and the sweep reports a
# SURVIVOR that is not one.
#
# Found on 2026-09-20: the errorKey default mutation was reported as surviving,
# and the same edit applied by hand failed NINE tests. Only false survivors are
# possible this way, never a false kill -- but a false survivor sends the next
# run hunting a hole that does not exist, and that is the one thing this script
# is for. So no child writes bytecode and the cache is cleared before each run.
CHILD_ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")


def _drop_bytecode_cache():
    shutil.rmtree("__pycache__", ignore_errors=True)


def _suite_passes(cmd):
    _drop_bytecode_cache()
    try:
        return subprocess.run(cmd, capture_output=True, text=True, env=CHILD_ENV,
                              timeout=SUITE_TIMEOUT_SECONDS).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def run_tests():
    """Green means BOTH suites pass - the landing rules live in JS, the payload
    they read lives in Python, and a mutation in either has to go red."""
    if not _suite_passes([sys.executable, "-m", "unittest",
                          "test_yarber_auth", "test_auth_routes", "test_player_lookup",
                          "test_my_slot", "test_devdata_guard", "test_confirm_round",
                          "test_dockerfile_pins"]):
        return False
    return _suite_passes(["bun", "test", "landing.test.js", "scheduling.test.js",
                          "i18n.test.js", "i18n-dom.test.js"])


def main():
    originals = {}
    for _name, path, _find, _repl in MUTATIONS:
        if path not in originals:
            with open(path, encoding="utf-8") as f:
                originals[path] = f.read()

    survivors = []
    try:
        if not run_tests():
            print("BASELINE IS RED - fix the suite before sweeping")
            return 1
        print("baseline green\n")

        for name, path, find, repl in MUTATIONS:
            source = originals[path]
            count = source.count(find)
            if count != 1:
                print("SKIPPED (%d matches, need exactly 1): %s" % (count, name))
                survivors.append(name + "  [not applied]")
                continue
            with open(path, "w", encoding="utf-8") as f:
                f.write(source.replace(find, repl))
            killed = not run_tests()
            with open(path, "w", encoding="utf-8") as f:
                f.write(source)
            print("%s  %s" % ("killed " if killed else "SURVIVED", name))
            if not killed:
                survivors.append(name)
    finally:
        for path, source in originals.items():
            with open(path, "w", encoding="utf-8") as f:
                f.write(source)

    for path, source in originals.items():
        with open(path, encoding="utf-8") as f:
            assert f.read() == source, "%s was not restored" % path
    print("\nall files restored byte for byte")

    if survivors:
        print("\n%d SURVIVOR(S) - a decision with no test behind it:" % len(survivors))
        for s in survivors:
            print("  - " + s)
        return 1
    print("no survivors: every added decision has a test that fails without it")
    return 0


if __name__ == "__main__":
    sys.exit(main())
