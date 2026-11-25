import { describe, it, expect } from 'bun:test';

const I18n = require('./i18n.js');
const catalogs = require('./translations.js');

describe('normalizeTag', () => {
  it('accepts a plain supported code', () => {
    expect(I18n.normalizeTag('fr')).toBe('fr');
  });

  it('is case-insensitive, because browsers are not consistent about casing', () => {
    expect(I18n.normalizeTag('FR')).toBe('fr');
    expect(I18n.normalizeTag('PT-br')).toBe('pt');
    expect(I18n.normalizeTag('Es-MX')).toBe('es');
  });

  // The single most common real tag for each of these languages carries a
  // region. A whole-tag comparison would drop every one of them to English.
  it('reduces a regional tag to the language we have a catalog for', () => {
    expect(I18n.normalizeTag('pt-BR')).toBe('pt');
    expect(I18n.normalizeTag('es-419')).toBe('es');
    expect(I18n.normalizeTag('de-AT')).toBe('de');
    expect(I18n.normalizeTag('fr-CA')).toBe('fr');
    expect(I18n.normalizeTag('ar-SA')).toBe('ar');
    expect(I18n.normalizeTag('en-GB')).toBe('en');
  });

  it('handles the POSIX underscore form some devices send', () => {
    expect(I18n.normalizeTag('pt_BR')).toBe('pt');
  });

  it('maps every Chinese script tag onto the Chinese catalog', () => {
    ['zh', 'zh-CN', 'zh-Hans', 'zh-Hans-CN', 'zh-TW', 'zh-Hant', 'zh-HK', 'zh-SG']
      .forEach(tag => expect(I18n.normalizeTag(tag)).toBe('zh'));
  });

  it("knows Android's legacy code for Indonesian", () => {
    expect(I18n.normalizeTag('in')).toBe('id');
    expect(I18n.normalizeTag('in-ID')).toBe('id');
    expect(I18n.normalizeTag('id-ID')).toBe('id');
  });

  it('returns empty for a language we do not speak, rather than guessing', () => {
    expect(I18n.normalizeTag('sw')).toBe('');
    expect(I18n.normalizeTag('hu-HU')).toBe('');
  });

  // An alias may point at a language whose catalog was never written. It must
  // fall through to '' rather than naming a catalog that does not exist —
  // translate() would then silently serve English for every single line.
  it('does not honor an alias whose target has no catalog', () => {
    expect(I18n.normalizeTag('iw')).toBe('');
    expect(I18n.normalizeTag('fil')).toBe('');
  });

  it('is empty for junk, null and undefined', () => {
    expect(I18n.normalizeTag('')).toBe('');
    expect(I18n.normalizeTag(null)).toBe('');
    expect(I18n.normalizeTag(undefined)).toBe('');
    expect(I18n.normalizeTag('   ')).toBe('');
    expect(I18n.normalizeTag('not-a-language')).toBe('');
  });
});

describe('matchBrowserLanguages', () => {
  it('takes the first tag it can speak, in the order the reader ranked them', () => {
    expect(I18n.matchBrowserLanguages(['pt-BR', 'en-US'])).toBe('pt');
    expect(I18n.matchBrowserLanguages(['en-US', 'pt-BR'])).toBe('en');
  });

  it('skips past languages it does not have, instead of stopping at the first', () => {
    expect(I18n.matchBrowserLanguages(['sw', 'hu', 'tr'])).toBe('tr');
  });

  it('accepts a bare string, which is what navigator.language gives', () => {
    expect(I18n.matchBrowserLanguages('ko-KR')).toBe('ko');
  });

  // Returning 'en' here would look identical in the UI but would rob the
  // country guess of its turn — which is the whole point of having one.
  it('returns empty when it speaks none of them, not English', () => {
    expect(I18n.matchBrowserLanguages(['sw', 'hu'])).toBe('');
    expect(I18n.matchBrowserLanguages([])).toBe('');
    expect(I18n.matchBrowserLanguages(null)).toBe('');
  });
});

describe('languageForCountry', () => {
  it('maps a country to its overwhelmingly dominant language', () => {
    expect(I18n.languageForCountry('BR')).toBe('pt');
    expect(I18n.languageForCountry('MX')).toBe('es');
    expect(I18n.languageForCountry('TR')).toBe('tr');
    expect(I18n.languageForCountry('SA')).toBe('ar');
    expect(I18n.languageForCountry('VN')).toBe('vi');
  });

  it('is case-insensitive and tolerates surrounding space', () => {
    expect(I18n.languageForCountry('br')).toBe('pt');
    expect(I18n.languageForCountry(' JP ')).toBe('ja');
  });

  // The country table is 60-odd hand-typed pairs and it is the ONE input here
  // nobody checks by reading the page: a slip like PL: 'pl' names a language
  // with no catalog, and the switcher would then be pointed at a language that
  // does not exist, blanking every string on the page. The guard is what turns
  // that typo into "stay in English", so the test has to plant one.
  it('ignores a table entry naming a language there is no catalog for', () => {
    I18n.COUNTRY_LANGUAGE.ZZ = 'xx';
    try {
      expect(I18n.languageForCountry('ZZ')).toBe('');
    } finally {
      delete I18n.COUNTRY_LANGUAGE.ZZ;
    }
  });

  it('leaves the real table with a catalog behind every entry', () => {
    const orphans = Object.keys(I18n.COUNTRY_LANGUAGE)
      .filter(c => !I18n.isSupported(I18n.COUNTRY_LANGUAGE[c]));
    expect(orphans).toEqual([]);
  });

  // A country whose players are as likely to read English as anything else is
  // deliberately absent: a wrong guess replaces a page they could half-read
  // with one they cannot.
  it('has no guess for a country without one dominant language', () => {
    expect(I18n.languageForCountry('US')).toBe('');
    expect(I18n.languageForCountry('IN')).toBe('');
    expect(I18n.languageForCountry('CA')).toBe('');
    expect(I18n.languageForCountry('ZA')).toBe('');
  });

  it('is empty for nothing at all', () => {
    expect(I18n.languageForCountry('')).toBe('');
    expect(I18n.languageForCountry(null)).toBe('');
    expect(I18n.languageForCountry(undefined)).toBe('');
  });

  it('never names a language it has no catalog for', () => {
    Object.keys(I18n.COUNTRY_LANGUAGE).forEach(country => {
      expect(I18n.CODES).toContain(I18n.COUNTRY_LANGUAGE[country]);
    });
  });
});

describe('pickLanguage', () => {
  it('falls all the way through to English when nothing knows anything', () => {
    expect(I18n.pickLanguage({})).toEqual({ lang: 'en', source: 'default' });
    expect(I18n.pickLanguage()).toEqual({ lang: 'en', source: 'default' });
  });

  it('uses the browser when there is no saved choice and no ?lang=', () => {
    expect(I18n.pickLanguage({ browserLanguages: ['de-DE', 'en'] }))
      .toEqual({ lang: 'de', source: 'browser' });
  });

  // The reason location is the fallback and not the first signal: the device
  // is the better evidence of what someone reads.
  it('prefers the device over the country it is sitting in', () => {
    expect(I18n.pickLanguage({ browserLanguages: ['ru-RU'], country: 'BR' }))
      .toEqual({ lang: 'ru', source: 'browser' });
  });

  it('uses the country when the device names nothing we speak', () => {
    expect(I18n.pickLanguage({ browserLanguages: ['sw'], country: 'BR' }))
      .toEqual({ lang: 'pt', source: 'country' });
  });

  it('still trusts an English-set phone in Brazil, and offers rather than overrides', () => {
    // navigator says en-US; the request came from São Paulo. Either reading is
    // defensible, so the page does not choose — see countryOffer below.
    expect(I18n.pickLanguage({ browserLanguages: ['en-US'], country: 'BR' }))
      .toEqual({ lang: 'en', source: 'browser' });
  });

  it('lets a stored choice beat every guess', () => {
    expect(I18n.pickLanguage({ saved: 'en', browserLanguages: ['pt-BR'], country: 'BR' }))
      .toEqual({ lang: 'en', source: 'saved' });
    expect(I18n.pickLanguage({ saved: 'ja', browserLanguages: ['pt-BR'] }))
      .toEqual({ lang: 'ja', source: 'saved' });
  });

  it('lets ?lang= beat a stored choice, since it is this visit being explicit', () => {
    expect(I18n.pickLanguage({ urlLang: 'tr', saved: 'en', browserLanguages: ['de'] }))
      .toEqual({ lang: 'tr', source: 'url' });
  });

  // A shared phone, a bad link, a hand-edited URL: junk in any of the three
  // must not strand the reader on a blank page or a code with no catalog.
  it('ignores an unusable saved value or ?lang= and moves on', () => {
    expect(I18n.pickLanguage({ saved: 'null', browserLanguages: ['fr'] }))
      .toEqual({ lang: 'fr', source: 'browser' });
    expect(I18n.pickLanguage({ urlLang: 'klingon', browserLanguages: ['fr'] }))
      .toEqual({ lang: 'fr', source: 'browser' });
    expect(I18n.pickLanguage({ urlLang: 'sw', saved: 'it' }))
      .toEqual({ lang: 'it', source: 'saved' });
  });

  it('normalizes whatever it picks, so the result is always a real catalog', () => {
    expect(I18n.pickLanguage({ saved: 'pt-BR' }).lang).toBe('pt');
    expect(I18n.pickLanguage({ urlLang: 'ZH-hant' }).lang).toBe('zh');
    Object.keys(I18n.COUNTRY_LANGUAGE).forEach(country => {
      expect(catalogs).toHaveProperty(I18n.pickLanguage({ country }).lang);
    });
  });
});

describe('shouldUpgradeToCountry', () => {
  // The page draws instantly from the browser; /api/locale answers later. The
  // late answer may only rescue the reader nothing else could identify.
  it('upgrades the visitor who fell through to the English default', () => {
    const current = { lang: 'en', source: 'default' };
    expect(I18n.shouldUpgradeToCountry(current, 'BR')).toBe('pt');
    expect(I18n.shouldUpgradeToCountry(current, 'TR')).toBe('tr');
  });

  it('never overrides a deliberate choice, however wrong the IP thinks it is', () => {
    expect(I18n.shouldUpgradeToCountry({ lang: 'en', source: 'saved' }, 'BR')).toBe('');
    expect(I18n.shouldUpgradeToCountry({ lang: 'en', source: 'url' }, 'BR')).toBe('');
  });

  it('never overrides what the device itself said', () => {
    expect(I18n.shouldUpgradeToCountry({ lang: 'en', source: 'browser' }, 'BR')).toBe('');
    expect(I18n.shouldUpgradeToCountry({ lang: 'de', source: 'browser' }, 'BR')).toBe('');
  });

  it('stays quiet when the country adds nothing', () => {
    const current = { lang: 'en', source: 'default' };
    expect(I18n.shouldUpgradeToCountry(current, 'US')).toBe('');
    expect(I18n.shouldUpgradeToCountry(current, '')).toBe('');
    expect(I18n.shouldUpgradeToCountry(current, null)).toBe('');
    expect(I18n.shouldUpgradeToCountry(null, 'BR')).toBe('');
  });

  // Redrawing the page to the language it already shows is a visible flicker
  // for no gain.
  it('does not re-render when the guess matches what is already up', () => {
    expect(I18n.shouldUpgradeToCountry({ lang: 'pt', source: 'default' }, 'BR')).toBe('');
  });
});

describe('countryOffer', () => {
  // The English-set phone in Brazil. We do not override the device, but we do
  // put one line on screen, in Portuguese, that the reader can act on.
  it('offers the country language to a device-chosen language that differs', () => {
    expect(I18n.countryOffer({ lang: 'en', source: 'browser' }, 'BR')).toBe('pt');
    expect(I18n.countryOffer({ lang: 'en', source: 'browser' }, 'TR')).toBe('tr');
  });

  it('offers nothing once the reader has answered the question themselves', () => {
    expect(I18n.countryOffer({ lang: 'en', source: 'saved' }, 'BR')).toBe('');
    expect(I18n.countryOffer({ lang: 'en', source: 'url' }, 'BR')).toBe('');
  });

  // 'default' is handled by shouldUpgradeToCountry, which switches outright.
  // Offering as well would put a redundant line under a page already in the
  // offered language.
  it('offers nothing when the language was defaulted, since that switches outright', () => {
    expect(I18n.countryOffer({ lang: 'en', source: 'default' }, 'BR')).toBe('');
  });

  it('offers nothing when the device already agrees with the country', () => {
    expect(I18n.countryOffer({ lang: 'pt', source: 'browser' }, 'BR')).toBe('');
  });

  it('offers nothing when the country has no dominant language', () => {
    expect(I18n.countryOffer({ lang: 'en', source: 'browser' }, 'US')).toBe('');
    expect(I18n.countryOffer({ lang: 'en', source: 'browser' }, '')).toBe('');
    expect(I18n.countryOffer(null, 'BR')).toBe('');
  });

  it('only ever names a language that has a catalog to offer', () => {
    Object.keys(I18n.COUNTRY_LANGUAGE).forEach(country => {
      const offer = I18n.countryOffer({ lang: 'en', source: 'browser' }, country);
      if (offer) expect(catalogs).toHaveProperty(offer);
    });
  });
});

describe('translate', () => {
  it('returns the string in the chosen language', () => {
    expect(I18n.translate(catalogs, 'fr', 'confirmView.back')).toBe('Retour');
    expect(I18n.translate(catalogs, 'ja', 'common.close')).toBe('閉じる');
  });

  it('substitutes named parameters', () => {
    expect(I18n.translate(catalogs, 'en', 'confirmView.localTime', { time: '14:30' }))
      .toBe('14:30 your local time');
  });

  // Falling back one key at a time, not one catalog at a time: a language
  // missing a single line still shows every other line translated.
  it('falls back to English for a key this language is missing', () => {
    const partial = { en: catalogs.en, xx: { 'confirmView.back': 'Zurückk' } };
    expect(I18n.translate(partial, 'xx', 'confirmView.back')).toBe('Zurückk');
    expect(I18n.translate(partial, 'xx', 'common.close')).toBe('Close');
  });

  it('falls back to English for a language with no catalog at all', () => {
    expect(I18n.translate(catalogs, 'sw', 'common.close')).toBe('Close');
  });

  // A blank button is a dead end nobody can report; a visible key is a bug
  // report that writes itself.
  it('returns the key itself when nothing has the string', () => {
    expect(I18n.translate(catalogs, 'fr', 'no.such.key')).toBe('no.such.key');
  });

  it('does not mistake an inherited Object property for a translation', () => {
    // 'constructor' and 'toString' are on every plain object's prototype. A
    // bare `catalog[key]` would return a function here and print it into the
    // page.
    expect(I18n.translate(catalogs, 'fr', 'constructor')).toBe('constructor');
    expect(I18n.translate(catalogs, 'fr', 'toString')).toBe('toString');
  });

  it('keeps an empty string as an empty string rather than falling back', () => {
    const partial = { en: { greeting: 'Hello' }, xx: { greeting: '' } };
    expect(I18n.translate(partial, 'xx', 'greeting')).toBe('');
  });
});

describe('interpolate', () => {
  it('replaces every occurrence of a placeholder', () => {
    expect(I18n.interpolate('{a} and {a} and {b}', { a: '1', b: '2' })).toBe('1 and 1 and 2');
  });

  it('leaves a placeholder alone when no value was supplied', () => {
    // "Player ID undefined" reads as a real value the reader should recognize;
    // "{id}" reads as a bug, which is what it is.
    expect(I18n.interpolate('Player ID {id}', {})).toBe('Player ID {id}');
    expect(I18n.interpolate('Player ID {id}', { id: undefined })).toBe('Player ID {id}');
    expect(I18n.interpolate('Player ID {id}', { id: null })).toBe('Player ID {id}');
  });

  it('substitutes a zero, which is a real value and not a missing one', () => {
    expect(I18n.interpolate('{count} / 24', { count: 0 })).toBe('0 / 24');
  });

  it('passes the text through untouched when there are no params', () => {
    expect(I18n.interpolate('plain', null)).toBe('plain');
  });
});

describe('isolate', () => {
  // The bug this was written for, found by looking at the Arabic page: the
  // confirm screen rendered "UTC 15:30 - 15:00". The source string said
  // 15:00 - 15:30; the bidi algorithm reordered the neutral run in an RTL
  // paragraph and showed the player their slot backwards, with no error.
  it('wraps a value in directional isolates', () => {
    expect(I18n.isolate('15:00 - 15:30')).toBe('\u2066' + '15:00 - 15:30' + '\u2069');
  });

  it('leaves the visible characters exactly as they were', () => {
    const wrapped = I18n.isolate('225961597');
    expect(wrapped.replace(/[\u2066\u2069]/g, '')).toBe('225961597');
  });

  it('isolates a number as readily as a string', () => {
    expect(I18n.isolate(0)).toBe('\u2066' + '0' + '\u2069');
    expect(I18n.isolate(12)).toBe('\u2066' + '12' + '\u2069');
  });

  it('passes null and undefined straight through for interpolate to catch', () => {
    // interpolate leaves an unsupplied placeholder visible on purpose; wrapping
    // the absence in isolates would turn it into a value that looks supplied.
    expect(I18n.isolate(null)).toBe(null);
    expect(I18n.isolate(undefined)).toBe(undefined);
  });

  it('survives a round trip through interpolate', () => {
    const out = I18n.translate(catalogs, 'ar', 'confirmView.localTime',
      { time: I18n.isolate('01:00 - 01:30') });
    expect(out).toContain('\u2066' + '01:00 - 01:30' + '\u2069');
  });

  // Fourteen languages, one code path: the isolate characters are invisible and
  // inert in a left-to-right sentence, so nothing branches on the language.
  it('is invisible in a left-to-right language', () => {
    const out = I18n.translate(catalogs, 'en', 'confirmView.localTime',
      { time: I18n.isolate('01:00 - 01:30') });
    expect(out.replace(/[\u2066\u2069]/g, '')).toBe('01:00 - 01:30 your local time');
  });
});

describe('formatNumber', () => {
  it("uses the reader's own thousands separator", () => {
    expect(I18n.formatNumber(1234567, 'en')).toBe('1,234,567');
    expect(I18n.formatNumber(1234567, 'de')).toBe('1.234.567');
  });

  it('rounds, because a points estimate is not a decimal', () => {
    expect(I18n.formatNumber(1234.6, 'en')).toBe('1,235');
  });

  // Every clock time on these pages is Latin — a slot is 15:00, not ١٥:٠٠ —
  // so a points figure in Arabic-Indic digits beside them reads as a different
  // kind of number rather than as the same one written politely.
  it('keeps Latin digits in Arabic', () => {
    const out = I18n.formatNumber(1234567, 'ar');
    expect(out).toMatch(/^[\d.,\u202f\u00a0\u066c]+$/);
    expect(out.replace(/\D/g, '')).toBe('1234567');
    expect(out).not.toMatch(/[\u0660-\u0669]/);
  });

  // Intl throws RangeError on a malformed tag rather than falling back, and
  // "pt_BR" with an underscore is a shape browsers really do emit. A points
  // figure is not worth taking a page down for.
  it('survives a language tag Intl rejects', () => {
    expect(I18n.formatNumber(1200, 'xx_YY')).toBe('1200');
    expect(I18n.formatNumber(1200, '')).toBe('1,200');
  });

  it('does not turn a missing value into NaN in a sentence', () => {
    expect(I18n.formatNumber(undefined, 'en')).toBe('0');
    expect(I18n.formatNumber(null, 'en')).toBe('0');
  });
});

describe('the catalogs', () => {
  const enKeys = I18n.keysOf(catalogs);
  const others = Object.keys(catalogs).filter(c => c !== 'en');

  it('covers every language the switcher offers, and nothing it does not', () => {
    expect(Object.keys(catalogs).sort()).toEqual(I18n.CODES.slice().sort());
  });

  it('has an endonym and a direction for every language', () => {
    I18n.LANGUAGES.forEach(l => {
      expect(l.endonym.length).toBeGreaterThan(0);
      expect(['ltr', 'rtl']).toContain(l.dir);
    });
  });

  it('lists English first, so the fallback is also the first thing offered', () => {
    expect(I18n.LANGUAGES[0].code).toBe('en');
  });

  it('has no duplicate language codes', () => {
    expect(new Set(I18n.CODES).size).toBe(I18n.CODES.length);
  });

  it('has a decent number of strings, so a truncated catalog is noticed', () => {
    expect(enKeys.length).toBeGreaterThan(90);
  });

  others.forEach(code => {
    describe(code, () => {
      it('carries every key English carries', () => {
        const missing = enKeys.filter(k => !(k in catalogs[code]));
        expect(missing).toEqual([]);
      });

      it('carries no key English does not', () => {
        const extra = Object.keys(catalogs[code]).filter(k => !(k in catalogs.en));
        expect(extra).toEqual([]);
      });

      // The failure this exists for: a sentence translated fluently but with
      // the {id} dropped, so the page renders perfectly and no longer tells
      // the reader WHICH player ID was not found.
      it('keeps every placeholder the English string uses', () => {
        const wrong = [];
        enKeys.forEach(key => {
          const want = I18n.placeholdersIn(catalogs.en[key]);
          const got = I18n.placeholdersIn(catalogs[code][key]);
          if (want.join(',') !== got.join(',')) {
            wrong.push(key + ': expected {' + want.join('} {') + '}, got {' + got.join('} {') + '}');
          }
        });
        expect(wrong).toEqual([]);
      });

      it('has no empty or whitespace-only string', () => {
        const blank = enKeys.filter(k => !String(catalogs[code][k]).trim());
        expect(blank).toEqual([]);
      });

      // Copy-paste from the English catalog while translating leaves whole
      // lines in English. A handful legitimately match (UTC:, e.g. numbers),
      // so this is a ceiling rather than a ban.
      it('is actually translated, not a copy of English', () => {
        const identical = enKeys.filter(k => catalogs[code][k] === catalogs.en[k]);
        expect(identical.length).toBeLessThan(enKeys.length * 0.2);
      });
    });
  });
});
