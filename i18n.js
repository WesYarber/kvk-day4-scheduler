/**
 * Showing the portal in the player's own language.
 *
 * The alliance is not all English-speaking, and the one page that MUST be
 * understood is the one that asks a player when they are free and later tells
 * them what time they were given. Getting that wrong does not produce an error
 * — it produces a player who guesses, or who never answers.
 *
 * Browser translation is not an option here: kvk.wesyarber.net enforces a
 * `script-src 'self'` Content-Security-Policy, so Google Translate's injected
 * script is blocked outright on this host (its ~24,000 CSP reports are exactly
 * that, and the policy was made strict deliberately rather than widened to let
 * it through). Translating the page is therefore the app's own job.
 *
 * The rules live here, apart from the DOM, because they are the part that fails
 * silently: picking the wrong language shows a fluent, confident page that the
 * reader cannot read, and there is no exception to catch. `i18n.test.js` pins
 * them, including the whole catalog set.
 *
 * The catalogs themselves are in translations.js, loaded as a plain script
 * before this one. They are INLINE rather than fetched per language on purpose:
 * a fetch would leave a flash of English on every non-English visit, and a
 * missing file would 404 into a page nobody can read. Together they gzip to
 * roughly the size of one screenshot.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KvkI18n = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var STORAGE_KEY = 'kvk_lang';

  /**
   * The languages this portal speaks, in the order the switcher lists them.
   *
   * `endonym` is the language's name IN that language, never the English name:
   * a player who cannot read English cannot find "German" in a list, but
   * "Deutsch" is the one word on the page they are certain to recognize. That
   * is also why the switcher never translates these.
   */
  var LANGUAGES = [
    { code: 'en', endonym: 'English',    dir: 'ltr' },
    { code: 'es', endonym: 'Español',   dir: 'ltr' },
    { code: 'pt', endonym: 'Português',  dir: 'ltr' },
    { code: 'fr', endonym: 'Français',  dir: 'ltr' },
    { code: 'de', endonym: 'Deutsch',    dir: 'ltr' },
    { code: 'it', endonym: 'Italiano',   dir: 'ltr' },
    { code: 'ru', endonym: 'Русский',    dir: 'ltr' },
    { code: 'tr', endonym: 'Türkçe',    dir: 'ltr' },
    { code: 'ar', endonym: 'العربية',   dir: 'rtl' },
    { code: 'vi', endonym: 'Tiếng Việt', dir: 'ltr' },
    { code: 'id', endonym: 'Bahasa Indonesia', dir: 'ltr' },
    { code: 'zh', endonym: '中文',      dir: 'ltr' },
    { code: 'ja', endonym: '日本語',    dir: 'ltr' },
    { code: 'ko', endonym: '한국어',     dir: 'ltr' }
  ];

  var CODES = LANGUAGES.map(function (l) { return l.code; });

  /**
   * Regional and script tags that mean one of our catalogs.
   *
   * A browser almost never says plain "pt" — it says "pt-BR", and a phone set
   * to Brazilian Portuguese that fell through to English because we only
   * compared whole tags is the exact failure this map exists to prevent.
   * Chinese is the one that cannot be answered by chopping at the hyphen:
   * zh-TW and zh-HK are a different script, so they are listed rather than
   * silently collapsed onto Simplified.
   */
  var TAG_ALIASES = {
    'zh-cn': 'zh', 'zh-hans': 'zh', 'zh-sg': 'zh',
    'zh-tw': 'zh', 'zh-hk': 'zh', 'zh-hant': 'zh',
    'pt-br': 'pt', 'pt-pt': 'pt',
    'in': 'id',   // the legacy ISO code for Indonesian, still emitted by some Androids
    'iw': 'he', 'nb': 'no', 'fil': 'tl'
  };

  /**
   * Where a visitor is, as a guess at what they read.
   *
   * This is the weakest of the three signals and is used last, but it is the
   * only one that helps the player whose phone is in English because the phone
   * arrived that way. Only countries with a single overwhelming majority
   * language are listed — a wrong guess here is worse than no guess, because
   * it replaces a page the visitor could half-read with one they cannot.
   */
  var COUNTRY_LANGUAGE = {
    ES: 'es', MX: 'es', AR: 'es', CO: 'es', CL: 'es', PE: 'es', VE: 'es',
    EC: 'es', GT: 'es', CU: 'es', BO: 'es', DO: 'es', HN: 'es', PY: 'es',
    SV: 'es', NI: 'es', CR: 'es', PA: 'es', UY: 'es',
    BR: 'pt', PT: 'pt', AO: 'pt', MZ: 'pt',
    FR: 'fr', BE: 'fr', SN: 'fr', CI: 'fr', CM: 'fr', ML: 'fr', BF: 'fr',
    DE: 'de', AT: 'de',
    IT: 'it',
    RU: 'ru', BY: 'ru', KZ: 'ru', KG: 'ru',
    TR: 'tr',
    SA: 'ar', AE: 'ar', EG: 'ar', DZ: 'ar', MA: 'ar', IQ: 'ar', SD: 'ar',
    SY: 'ar', YE: 'ar', TN: 'ar', JO: 'ar', LY: 'ar', LB: 'ar', KW: 'ar',
    OM: 'ar', QA: 'ar', BH: 'ar', PS: 'ar',
    VN: 'vi',
    ID: 'id',
    CN: 'zh', TW: 'zh', HK: 'zh', MO: 'zh',
    JP: 'ja',
    KR: 'ko'
  };

  function isSupported(code) {
    return CODES.indexOf(code) !== -1;
  }

  function languageInfo(code) {
    for (var i = 0; i < LANGUAGES.length; i++) {
      if (LANGUAGES[i].code === code) return LANGUAGES[i];
    }
    return LANGUAGES[0];
  }

  /**
   * A browser/URL language tag reduced to one of our catalogs, or ''.
   *
   * Tags are case-insensitive per BCP 47 and arrive in every casing there is
   * ('PT-br' from one Android keyboard), so everything is lowercased before it
   * is compared. Underscores show up in tags that came from a POSIX locale
   * ('pt_BR'), which is not BCP 47 but does reach us.
   */
  function normalizeTag(tag) {
    if (!tag) return '';
    var t = String(tag).trim().toLowerCase().replace(/_/g, '-');
    if (!t) return '';
    if (TAG_ALIASES[t] && isSupported(TAG_ALIASES[t])) return TAG_ALIASES[t];
    if (isSupported(t)) return t;
    var base = t.split('-')[0];
    if (TAG_ALIASES[base] && isSupported(TAG_ALIASES[base])) return TAG_ALIASES[base];
    if (isSupported(base)) return base;
    return '';
  }

  /**
   * The first of the browser's preferred languages we can actually speak.
   *
   * navigator.languages is ordered by the reader's own preference, so the first
   * hit wins and the rest are not considered. A list whose only entries are
   * unsupported returns '' rather than English, so the country guess still gets
   * its turn.
   */
  function matchBrowserLanguages(tags) {
    if (!tags) return '';
    var list = typeof tags === 'string' ? [tags] : tags;
    for (var i = 0; i < list.length; i++) {
      var hit = normalizeTag(list[i]);
      if (hit) return hit;
    }
    return '';
  }

  function languageForCountry(country) {
    if (!country) return '';
    var code = COUNTRY_LANGUAGE[String(country).trim().toUpperCase()];
    return code && isSupported(code) ? code : '';
  }

  /**
   * Which language this visit is in, and why.
   *
   * Order is deliberate and each step earns its place:
   *
   *   url     - an explicit ?lang=. An organizer sharing a link in a language
   *             chat means it, and it outranks a stale stored choice made on a
   *             shared phone.
   *   saved   - what this reader last chose from the switcher. It outranks
   *             every guess: a bilingual player who switched to English did so
   *             because our Portuguese was not what they wanted.
   *   browser - what their device is set to. The strongest guess by far, and
   *             the reason location is not consulted first.
   *   country - where the request came from. Only reached when the device says
   *             nothing we speak, which is the player whose phone shipped in
   *             English.
   *   default - English.
   *
   * `source` is returned because the caller shows a one-line "we guessed" note
   * for a guess and stays silent for a choice. Telling a reader their own
   * deliberate choice was a guess is noise; not telling them we guessed leaves
   * them hunting for why the page is in the wrong language.
   */
  function pickLanguage(state) {
    state = state || {};
    var fromUrl = normalizeTag(state.urlLang);
    if (fromUrl) return { lang: fromUrl, source: 'url' };

    var saved = normalizeTag(state.saved);
    if (saved) return { lang: saved, source: 'saved' };

    var fromBrowser = matchBrowserLanguages(state.browserLanguages);
    if (fromBrowser) return { lang: fromBrowser, source: 'browser' };

    var fromCountry = languageForCountry(state.country);
    if (fromCountry) return { lang: fromCountry, source: 'country' };

    return { lang: 'en', source: 'default' };
  }

  /**
   * Whether a late-arriving country guess should override what is on screen.
   *
   * The page renders immediately from the browser's own languages, because
   * waiting on the network to find out what language to draw in would cost
   * every visitor a blank page. The country only arrives afterwards, from
   * /api/locale, so it can only ever be an upgrade — and it is allowed to
   * upgrade exactly one situation: nothing knew anything and we defaulted to
   * English. A reader who chose a language, or whose device named one, has
   * already been answered by a better signal than their IP address.
   */
  function shouldUpgradeToCountry(current, country) {
    if (!current || current.source !== 'default') return '';
    var guess = languageForCountry(country);
    if (!guess || guess === current.lang) return '';
    return guess;
  }

  /**
   * A language to OFFER, in a line the reader can act on, without switching.
   *
   * The hard case is a player in Brazil whose phone says en-US. Both readings
   * are defensible — plenty of people set their phone to English on purpose,
   * and plenty of cheap handsets simply shipped that way and were never
   * changed — and picking either one silently is wrong for the other half.
   *
   * So we do not pick. The page stays in the language the device asked for,
   * and a single line appears offering the other one, written IN that other
   * language ("Ver esta página em Português"), which is the only way to reach
   * a reader who cannot read the page it is sitting on. One tap takes it, and
   * taking it is a deliberate choice like any other, so it is remembered.
   *
   * Nothing is offered to someone who already chose — from the switcher or a
   * ?lang= — because they have answered this question.
   */
  function countryOffer(current, country) {
    if (!current) return '';
    if (current.source !== 'browser') return '';
    var guess = languageForCountry(country);
    if (!guess || guess === current.lang) return '';
    return guess;
  }

  /**
   * One string, in the chosen language.
   *
   * Falls back key-by-key rather than catalog-by-catalog: a language whose
   * catalog is missing one line still shows every other line translated, and
   * the gap comes out in English instead of blank. Returning the key itself as
   * the last resort makes a typo'd key visible in the UI rather than silently
   * emptying a button.
   *
   * `params` are substituted as {name}. A parameter that was not supplied is
   * left as its own placeholder — visible, and traceable to the caller — since
   * writing "undefined" into a sentence a player is meant to act on is worse.
   */
  function translate(catalogs, lang, key, params) {
    catalogs = catalogs || {};
    var text = null;
    var chosen = catalogs[lang];
    if (chosen && Object.prototype.hasOwnProperty.call(chosen, key)) text = chosen[key];
    if (text === null || text === undefined) {
      var english = catalogs.en;
      if (english && Object.prototype.hasOwnProperty.call(english, key)) text = english[key];
    }
    if (text === null || text === undefined) return key;
    return interpolate(text, params);
  }

  /**
   * Wrap a value so a right-to-left sentence cannot reorder it.
   *
   * This is not cosmetic. Arabic sets dir="rtl" on the document, and the bidi
   * algorithm then reorders any run of neutral characters between two
   * left-to-right runs — which is exactly what a time RANGE is. "15:00 - 15:30"
   * dropped into an Arabic sentence renders as "15:30 - 15:00": a perfectly
   * typeset line telling the player their slot runs backwards, with no error
   * anywhere. The same applies to "Player ID: 225961597 | Alliance: GBM".
   *
   * U+2066 LEFT-TO-RIGHT ISOLATE ... U+2069 POP DIRECTIONAL ISOLATE is the
   * character-level fix for it: invisible, safe in textContent as well as
   * innerHTML, and a no-op in every left-to-right language, so one code path
   * serves all fourteen.
   */
  function isolate(value) {
    if (value === null || value === undefined) return value;
    return '\u2066' + String(value) + '\u2069';
  }

  /**
   * A number written the way the reader writes numbers: 1,234 / 1.234 / 1 234.
   *
   * Arabic is the exception and is pinned to Latin digits. Every clock time on
   * these pages is Latin — a slot is 15:00, not ١٥:٠٠ — and one figure beside
   * them in Arabic-Indic digits reads as a different KIND of number rather than
   * as the same number written politely. `ar-u-nu-latn` keeps the Arabic
   * grouping and separators while leaving the digits where the rest of the page
   * left them.
   *
   * An Intl that does not know the tag throws RangeError rather than falling
   * back, and a points figure is not worth taking a page down for.
   */
  function formatNumber(value, lang) {
    var n = Math.round(Number(value) || 0);
    var tag = (lang === 'ar') ? 'ar-u-nu-latn' : (lang || 'en');
    try {
      return n.toLocaleString(tag);
    } catch (e) {
      return String(n);
    }
  }

  function interpolate(text, params) {
    if (!params) return text;
    return String(text).replace(/\{(\w+)\}/g, function (whole, name) {
      var value = params[name];
      return (value === undefined || value === null) ? whole : String(value);
    });
  }

  /**
   * Every key that any page asks for, so the tests can require every catalog to
   * answer all of them. A missing key does not throw — it quietly falls back to
   * English — which is exactly why it needs a test rather than a runtime check.
   */
  function keysOf(catalogs) {
    var out = [];
    var en = (catalogs && catalogs.en) || {};
    for (var k in en) {
      if (Object.prototype.hasOwnProperty.call(en, k)) out.push(k);
    }
    return out.sort();
  }

  /**
   * The placeholders a string uses, so a translation cannot quietly drop one.
   *
   * A translator (including me) writing "Player ID not found" without the {id}
   * loses the one piece of information the sentence existed to carry, and the
   * page still renders perfectly.
   */
  function placeholdersIn(text) {
    var found = [];
    String(text).replace(/\{(\w+)\}/g, function (whole, name) {
      if (found.indexOf(name) === -1) found.push(name);
      return whole;
    });
    return found.sort();
  }

  return {
    STORAGE_KEY: STORAGE_KEY,
    LANGUAGES: LANGUAGES,
    CODES: CODES,
    COUNTRY_LANGUAGE: COUNTRY_LANGUAGE,
    isSupported: isSupported,
    languageInfo: languageInfo,
    normalizeTag: normalizeTag,
    matchBrowserLanguages: matchBrowserLanguages,
    languageForCountry: languageForCountry,
    pickLanguage: pickLanguage,
    shouldUpgradeToCountry: shouldUpgradeToCountry,
    countryOffer: countryOffer,
    translate: translate,
    interpolate: interpolate,
    isolate: isolate,
    formatNumber: formatNumber,
    keysOf: keysOf,
    placeholdersIn: placeholdersIn
  };
});
