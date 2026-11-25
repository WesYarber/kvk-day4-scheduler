/**
 * Putting the chosen language onto the page.
 *
 * i18n.js decides WHICH language and holds the strings; this file is the half
 * that touches the DOM. The split is the same one landing.js and scheduling.js
 * already follow here, and for the same reason: the decisions are worth testing
 * and the element-walking is not.
 *
 * Markup opts in with attributes rather than by being listed here, so adding a
 * translated line to submit.html is a one-attribute change and nothing in JS
 * has to learn about it:
 *
 *   data-i18n="key"              replaces the element's text
 *   data-i18n-html="key"         replaces its innerHTML (for the few strings
 *                                with a <strong> in them). Catalogs are ours,
 *                                not user input, so this is not an injection
 *                                surface — but do not point it at anything a
 *                                player can type.
 *   data-i18n-placeholder="key"  sets the placeholder on an input
 *   data-i18n-title="key"        sets the title/tooltip
 *   data-i18n-aria-label="key"   sets aria-label
 *
 * Everything is re-applied from the source markup on every language change, so
 * switching languages twice cannot leave half the page in the first one.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KvkI18nDom = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var I18n = (typeof require === 'function' && typeof module === 'object')
    ? require('./i18n.js')
    : (typeof self !== 'undefined' ? self.KvkI18n : null);
  var CATALOGS = (typeof require === 'function' && typeof module === 'object')
    ? require('./translations.js')
    : (typeof self !== 'undefined' ? self.KvkTranslations : null);

  var current = { lang: 'en', source: 'default' };
  var listeners = [];

  function catalogs() { return CATALOGS || {}; }

  /** The current language's string for `key`. This is what pages call as `t`. */
  function t(key, params) {
    return I18n.translate(catalogs(), current.lang, key, params);
  }

  /** The current language code, for code that needs to branch on it. */
  function lang() { return current.lang; }

  /**
   * A string in a NAMED language rather than the current one.
   *
   * Exactly one thing needs this: the offer line. Offering Portuguese to a
   * reader looking at an English page has to be written in Portuguese, or the
   * only person it exists for cannot read it.
   */
  function tIn(code, key, params) {
    return I18n.translate(catalogs(), I18n.normalizeTag(code) || 'en', key, params);
  }

  /**
   * Translate every opted-in element under `rootEl`.
   *
   * Attribute-driven and idempotent: it reads only the key attributes, never
   * the text already on screen, so running it again in a different language
   * translates from the catalog rather than from the previous translation.
   */
  function applyTo(rootEl, doc) {
    doc = doc || (rootEl && rootEl.ownerDocument) || (typeof document !== 'undefined' ? document : null);
    if (!rootEl || !doc) return 0;
    var applied = 0;

    var pairs = [
      ['data-i18n', function (el, text) { el.textContent = text; }],
      ['data-i18n-html', function (el, text) { el.innerHTML = text; }],
      ['data-i18n-placeholder', function (el, text) { el.setAttribute('placeholder', text); }],
      ['data-i18n-title', function (el, text) { el.setAttribute('title', text); }],
      ['data-i18n-aria-label', function (el, text) { el.setAttribute('aria-label', text); }]
    ];

    pairs.forEach(function (pair) {
      var attr = pair[0], set = pair[1];
      var nodes = rootEl.querySelectorAll('[' + attr + ']');
      for (var i = 0; i < nodes.length; i++) {
        set(nodes[i], t(nodes[i].getAttribute(attr)));
        applied++;
      }
    });

    return applied;
  }

  /**
   * Point the whole document at a language: <html lang>, direction, title, text.
   *
   * Both the direction and the title are OPT-IN per page, because this app has
   * two documents and only one of them is translated end to end:
   *
   *   <html data-i18n-dir>   mirrors the layout for Arabic. The dashboard must
   *                          not carry this — its content is English and its
   *                          Gantt grid is a clock, so mirroring it would put
   *                          midnight on the right and 23:00 on the left.
   *   <title data-i18n="…">  names the key for the document title. Without it
   *                          the title is left alone, so the dashboard does not
   *                          end up titled "Submit Availability".
   *
   * `dir` goes on the document element rather than a wrapper because that is
   * what makes the browser lay out every descendant right to left, including
   * text a script writes later.
   */
  function applyDocument(doc) {
    doc = doc || (typeof document !== 'undefined' ? document : null);
    if (!doc) return 0;
    var info = I18n.languageInfo(current.lang);
    var html = doc.documentElement;
    if (html) {
      html.setAttribute('lang', current.lang);
      if (html.hasAttribute('data-i18n-dir')) html.setAttribute('dir', info.dir);
    }
    var titleEl = doc.querySelector ? doc.querySelector('title[data-i18n]') : null;
    if (titleEl) {
      var title = t(titleEl.getAttribute('data-i18n'));
      if (title) doc.title = title;
    }
    return applyTo(doc.body || html, doc);
  }

  /**
   * Switch language and redraw.
   *
   * `remember` is false for the automatic country upgrade, which is a guess and
   * must not masquerade as the reader's own choice — otherwise one visit from
   * an airport lounge would pin the portal to that country's language forever.
   */
  function setLanguage(code, opts) {
    opts = opts || {};
    var normalized = I18n.normalizeTag(code);
    if (!normalized) return false;
    current = { lang: normalized, source: opts.source || 'saved' };
    if (opts.remember !== false) storeLanguage(normalized);
    if (opts.apply !== false) applyDocument(opts.document);
    listeners.forEach(function (fn) {
      try { fn(normalized); } catch (e) { /* one bad listener must not stop the redraw */ }
    });
    return true;
  }

  /** Run `fn` after every language change, so JS-rendered views can redraw. */
  function onChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  // localStorage throws outright in Safari private browsing and in a
  // cross-origin iframe with cookies blocked — and the dashboard opens this
  // portal in an iframe. A thrown storage error must not take the page down.
  function storedLanguage() {
    try {
      return (typeof localStorage !== 'undefined') ? localStorage.getItem(I18n.STORAGE_KEY) : '';
    } catch (e) { return ''; }
  }

  function storeLanguage(code) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(I18n.STORAGE_KEY, code);
    } catch (e) { /* nothing to do — the choice just will not survive the visit */ }
  }

  function urlLanguage(search) {
    var q = search;
    if (q === undefined || q === null) {
      q = (typeof location !== 'undefined' && location.search) ? location.search : '';
    }
    var m = /[?&]lang=([^&]+)/.exec(q);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function browserLanguages(nav) {
    nav = nav || (typeof navigator !== 'undefined' ? navigator : null);
    if (!nav) return [];
    if (nav.languages && nav.languages.length) return nav.languages;
    return nav.language ? [nav.language] : [];
  }

  /**
   * Decide the language and draw the page in it, synchronously.
   *
   * Synchronous is the requirement: everything consulted here is already in the
   * browser, so a non-English reader never sees a frame of English. The country
   * — the one signal that needs the network — is asked for afterwards by
   * refineFromServer, and may only ever improve on this.
   */
  function init(opts) {
    opts = opts || {};
    var urlLang = urlLanguage(opts.search);
    current = I18n.pickLanguage({
      urlLang: urlLang,
      saved: storedLanguage(),
      browserLanguages: browserLanguages(opts.navigator)
    });
    // A ?lang= link is the reader arriving with an explicit request; keeping it
    // means the next page of the flow does not drop back to their old language.
    if (current.source === 'url') storeLanguage(current.lang);
    applyDocument(opts.document);
    return current;
  }

  /** What init decided, and why — the caller shows the offer line off `source`. */
  function currentChoice() {
    return { lang: current.lang, source: current.source };
  }

  /**
   * Ask the server where this request came from, and act on the answer.
   *
   * Two outcomes, and they are deliberately different: a reader whose device
   * named no language we speak is switched outright (English was a pure
   * fallback, so there is nothing to overrule), while a reader whose device DID
   * name one is only offered the alternative. See countryOffer in i18n.js.
   *
   * Any failure here is silent on purpose — the page is already drawn and
   * readable, and this is the enhancement, not the feature.
   */
  function refineFromServer(fetchLocale, onOffer) {
    return Promise.resolve()
      .then(function () { return fetchLocale(); })
      .then(function (data) {
        var country = (data && data.country) || '';
        if (!country) return '';
        var upgrade = I18n.shouldUpgradeToCountry(current, country);
        if (upgrade) {
          setLanguage(upgrade, { remember: false, source: 'country' });
          return upgrade;
        }
        var offer = I18n.countryOffer(current, country);
        if (offer && typeof onOffer === 'function') onOffer(offer);
        return '';
      })
      .catch(function () { return ''; });
  }

  /**
   * Fill a <select> with the languages, in their own names.
   *
   * The options are never translated: "Deutsch" is findable by a German reader
   * on a page they cannot otherwise read, and "German" is not.
   */
  function buildSwitcher(selectEl, onPick) {
    if (!selectEl) return;
    var doc = selectEl.ownerDocument;
    selectEl.innerHTML = '';
    I18n.LANGUAGES.forEach(function (l) {
      var opt = doc.createElement('option');
      opt.value = l.code;
      opt.textContent = l.endonym;
      if (l.code === current.lang) opt.selected = true;
      selectEl.appendChild(opt);
    });
    selectEl.value = current.lang;
    selectEl.addEventListener('change', function () {
      setLanguage(selectEl.value, { source: 'saved' });
      if (typeof onPick === 'function') onPick(selectEl.value);
    });
  }

  return {
    t: t,
    tIn: tIn,
    lang: lang,
    applyTo: applyTo,
    applyDocument: applyDocument,
    setLanguage: setLanguage,
    onChange: onChange,
    init: init,
    currentChoice: currentChoice,
    refineFromServer: refineFromServer,
    buildSwitcher: buildSwitcher,
    urlLanguage: urlLanguage,
    browserLanguages: browserLanguages
  };
});
