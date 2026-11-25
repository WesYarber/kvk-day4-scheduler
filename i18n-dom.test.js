import { describe, it, expect, beforeEach } from 'bun:test';

const I18nDom = require('./i18n-dom.js');
const catalogs = require('./translations.js');
const { Doc, el } = require('./domstub.js');

/**
 * The half of i18n that touches the DOM.
 *
 * These run against a real document rather than asserting on source text,
 * because the failures worth catching here are all "the page still renders, in
 * the wrong language": an element re-translated from what was already on screen
 * instead of from the catalog, a placeholder left in English, the timeline grid
 * mirrored by Arabic so a player paints an evening and submits a morning.
 */
function makeDoc(nodes) {
  const doc = new Doc();
  (Array.isArray(nodes) ? nodes : [nodes]).forEach(spec => {
    doc.body.appendChild(el(doc, spec[0], spec[1], spec[2]));
  });
  return doc;
}

beforeEach(() => {
  // setLanguage is module state; every test starts from a known language.
  I18nDom.setLanguage('en', { remember: false, apply: false });
});

describe('applyTo', () => {
  it('replaces text on data-i18n elements', () => {
    const doc = makeDoc([['button', { 'data-i18n': 'confirmView.back' }, 'Back']]);
    I18nDom.setLanguage('fr', { remember: false, apply: false });
    I18nDom.applyTo(doc.body, doc);
    expect(doc.querySelector('button').textContent).toBe('Retour');
  });

  it('sets placeholders, titles and aria-labels from their own attributes', () => {
    const doc = makeDoc([
      ['input', { 'data-i18n-placeholder': 'ph.email' }],
      ['a', { 'data-i18n-title': 'common.close' }],
      ['select', { 'data-i18n-aria-label': 'lang.label' }],
    ]);
    I18nDom.setLanguage('de', { remember: false, apply: false });
    I18nDom.applyTo(doc.body, doc);
    expect(doc.querySelector('input').getAttribute('placeholder')).toBe('du@beispiel.com (optional)');
    expect(doc.querySelector('a').getAttribute('title')).toBe('Schließen');
    expect(doc.querySelector('select').getAttribute('aria-label')).toBe('Sprache');
  });

  // The trap this exists for: translating from the text on screen rather than
  // from the key. That works once and then compounds — English to French to
  // "French translated as if it were English" — and only shows up when a reader
  // switches twice.
  it('translates from the catalog every time, not from what is on screen', () => {
    const doc = makeDoc([['p', { 'data-i18n': 'common.close' }, 'Close']]);
    const p = doc.querySelector('p');

    I18nDom.setLanguage('ja', { remember: false, apply: false });
    I18nDom.applyTo(doc.body, doc);
    expect(p.textContent).toBe('閉じる');

    I18nDom.setLanguage('it', { remember: false, apply: false });
    I18nDom.applyTo(doc.body, doc);
    expect(p.textContent).toBe('Chiudi');

    I18nDom.setLanguage('en', { remember: false, apply: false });
    I18nDom.applyTo(doc.body, doc);
    expect(p.textContent).toBe('Close');
  });

  it('leaves elements with no key alone', () => {
    const doc = makeDoc([['p', {}, 'untouched'], ['p', { 'data-i18n': 'common.close' }, 'x']]);
    I18nDom.setLanguage('fr', { remember: false, apply: false });
    I18nDom.applyTo(doc.body, doc);
    expect(doc.querySelectorAll('p')[0].textContent).toBe('untouched');
  });

  it('shows the key rather than emptying the element when a key is wrong', () => {
    const doc = makeDoc([['button', { 'data-i18n': 'typo.no.such.key' }, 'Submit']]);
    I18nDom.applyTo(doc.body, doc);
    expect(doc.querySelector('button').textContent).toBe('typo.no.such.key');
  });

  it('does not throw on a missing root', () => {
    expect(I18nDom.applyTo(null, null)).toBe(0);
  });
});

describe('applyDocument', () => {
  function pageDoc(optInToDir) {
    const doc = new Doc();
    if (optInToDir) doc.documentElement.setAttribute('data-i18n-dir', '');
    doc.head.appendChild(el(doc, 'title', { 'data-i18n': 'page.title' },
      'KvK Day 4 Scheduler — Submit Availability'));
    doc.body.appendChild(el(doc, 'h1', { 'data-i18n': 'portal.title' },
      'Combat Day Availability Portal'));
    return doc;
  }

  it('sets the lang attribute so the browser knows what it is rendering', () => {
    const doc = pageDoc(true);
    I18nDom.setLanguage('ko', { remember: false, apply: false });
    I18nDom.applyDocument(doc);
    expect(doc.documentElement.getAttribute('lang')).toBe('ko');
  });

  it('mirrors the layout for Arabic on a page that opted in', () => {
    const doc = pageDoc(true);
    I18nDom.setLanguage('ar', { remember: false, apply: false });
    I18nDom.applyDocument(doc);
    expect(doc.documentElement.getAttribute('dir')).toBe('rtl');
  });

  it('puts direction back to ltr when leaving Arabic', () => {
    const doc = pageDoc(true);
    I18nDom.setLanguage('ar', { remember: false, apply: false });
    I18nDom.applyDocument(doc);
    I18nDom.setLanguage('es', { remember: false, apply: false });
    I18nDom.applyDocument(doc);
    expect(doc.documentElement.getAttribute('dir')).toBe('ltr');
  });

  // The dashboard. Mirroring it would put midnight on the right of a grid whose
  // whole meaning is that time runs left to right.
  it('never touches direction on a page that did not opt in', () => {
    const doc = pageDoc(false);
    I18nDom.setLanguage('ar', { remember: false, apply: false });
    I18nDom.applyDocument(doc);
    expect(doc.documentElement.hasAttribute('dir')).toBe(false);
  });

  it('translates the document title when the title names a key', () => {
    const doc = pageDoc(false);
    I18nDom.setLanguage('es', { remember: false, apply: false });
    I18nDom.applyDocument(doc);
    expect(doc.title).toBe(catalogs.es['page.title']);
  });

  // The dashboard's <title> carries no key, and it is not "Submit Availability".
  it('leaves a title with no key exactly as the page wrote it', () => {
    const doc = new Doc();
    doc.title = 'KvK Day 4 Scheduler';
    doc.head.appendChild(el(doc, 'title', {}, 'KvK Day 4 Scheduler'));
    I18nDom.setLanguage('ru', { remember: false, apply: false });
    I18nDom.applyDocument(doc);
    expect(doc.title).toBe('KvK Day 4 Scheduler');
  });
});

describe('setLanguage', () => {
  it('refuses a language it has no catalog for and keeps the current one', () => {
    I18nDom.setLanguage('pt', { remember: false, apply: false });
    expect(I18nDom.setLanguage('sw', { remember: false, apply: false })).toBe(false);
    expect(I18nDom.lang()).toBe('pt');
  });

  it('normalizes a regional tag to the catalog it has', () => {
    I18nDom.setLanguage('pt-BR', { remember: false, apply: false });
    expect(I18nDom.lang()).toBe('pt');
  });

  it('notifies listeners so JS-rendered screens can redraw', () => {
    const seen = [];
    I18nDom.onChange(code => seen.push(code));
    I18nDom.setLanguage('vi', { remember: false, apply: false });
    expect(seen).toContain('vi');
  });

  // The confirm screen is drawn by JS. If one listener throws, the others still
  // have to run or half the page stays in the old language.
  it('keeps notifying after a listener throws', () => {
    const seen = [];
    I18nDom.onChange(() => { throw new Error('boom'); });
    I18nDom.onChange(code => seen.push(code));
    expect(() => I18nDom.setLanguage('tr', { remember: false, apply: false })).not.toThrow();
    expect(seen).toContain('tr');
  });
});

describe('tIn', () => {
  it('translates in a named language rather than the current one', () => {
    I18nDom.setLanguage('en', { remember: false, apply: false });
    expect(I18nDom.tIn('pt', 'lang.offer', { language: 'Português' }))
      .toBe('Ver esta página em Português');
    expect(I18nDom.lang()).toBe('en');
  });

  it('falls back to English rather than returning nothing for a junk code', () => {
    expect(I18nDom.tIn('sw', 'common.close')).toBe('Close');
  });
});

describe('urlLanguage', () => {
  it('reads ?lang=', () => {
    expect(I18nDom.urlLanguage('?lang=de')).toBe('de');
    expect(I18nDom.urlLanguage('?confirm=1&lang=ja')).toBe('ja');
  });

  it('is empty when there is no lang parameter', () => {
    expect(I18nDom.urlLanguage('')).toBe('');
    expect(I18nDom.urlLanguage('?confirm=1')).toBe('');
  });

  // 'language=' contains 'lang=' as a substring; a looser match would read the
  // wrong parameter.
  it('does not match a different parameter that merely contains lang', () => {
    expect(I18nDom.urlLanguage('?language=de')).toBe('');
    expect(I18nDom.urlLanguage('?slang=de')).toBe('');
  });
});

describe('browserLanguages', () => {
  it('prefers the ordered list over the single language', () => {
    expect(I18nDom.browserLanguages({ languages: ['pt-BR', 'en'], language: 'en' }))
      .toEqual(['pt-BR', 'en']);
  });

  it('falls back to navigator.language when the list is empty', () => {
    expect(I18nDom.browserLanguages({ languages: [], language: 'tr-TR' })).toEqual(['tr-TR']);
  });

  it('is an empty list when the browser says nothing at all', () => {
    expect(I18nDom.browserLanguages({})).toEqual([]);
  });
});

describe('refineFromServer', () => {
  it('switches outright for a reader nothing else could identify', async () => {
    // navigator named no language we speak, so the page is on the English
    // default and there is nothing to overrule.
    I18nDom.setLanguage('en', { remember: false, apply: false, source: 'default' });
    await I18nDom.refineFromServer(() => Promise.resolve({ country: 'BR' }), () => {});
    expect(I18nDom.lang()).toBe('pt');
  });

  it('offers instead of switching when the device named a language', async () => {
    I18nDom.setLanguage('en', { remember: false, apply: false, source: 'browser' });
    const offered = [];
    await I18nDom.refineFromServer(() => Promise.resolve({ country: 'TR' }), c => offered.push(c));
    expect(I18nDom.lang()).toBe('en');
    expect(offered).toEqual(['tr']);
  });

  it('does nothing at all when the server reports no country', async () => {
    // The dev harness, a LAN visit, anything not behind Cloudflare.
    I18nDom.setLanguage('en', { remember: false, apply: false, source: 'default' });
    const offered = [];
    await I18nDom.refineFromServer(() => Promise.resolve({ country: '' }), c => offered.push(c));
    expect(I18nDom.lang()).toBe('en');
    expect(offered).toEqual([]);
  });

  // The page is already drawn and readable. This is the enhancement, not the
  // feature, so a failure here must be invisible rather than fatal.
  it('swallows a failed lookup and leaves the page as it was', async () => {
    I18nDom.setLanguage('fr', { remember: false, apply: false, source: 'browser' });
    await expect(
      I18nDom.refineFromServer(() => Promise.reject(new Error('offline')), () => {})
    ).resolves.toBe('');
    expect(I18nDom.lang()).toBe('fr');
  });

  it('survives a server that answers with nonsense', async () => {
    I18nDom.setLanguage('fr', { remember: false, apply: false, source: 'browser' });
    await I18nDom.refineFromServer(() => Promise.resolve(null), () => {});
    expect(I18nDom.lang()).toBe('fr');
  });
});

describe('buildSwitcher', () => {
  it('lists every language in its own name, never in English', () => {
    const doc = makeDoc([['select', { id: 's' }]]);
    const select = doc.querySelector('#s');
    I18nDom.setLanguage('en', { remember: false, apply: false });
    I18nDom.buildSwitcher(select);

    const labels = Array.from(select.querySelectorAll('option')).map(o => o.textContent);
    expect(labels).toContain('Deutsch');
    expect(labels).toContain('Português');
    expect(labels).toContain('日本語');
    expect(labels).not.toContain('German');
    expect(labels).not.toContain('Portuguese');
  });

  it('offers exactly the languages there are catalogs for', () => {
    const doc = makeDoc([['select', { id: 's' }]]);
    const select = doc.querySelector('#s');
    I18nDom.buildSwitcher(select);
    const values = Array.from(select.querySelectorAll('option')).map(o => o.value);
    expect(values.sort()).toEqual(Object.keys(catalogs).sort());
  });

  it('opens showing the language the page is actually in', () => {
    const doc = makeDoc([['select', { id: 's' }]]);
    const select = doc.querySelector('#s');
    I18nDom.setLanguage('vi', { remember: false, apply: false });
    I18nDom.buildSwitcher(select);
    expect(select.value).toBe('vi');
  });

  it('does not throw when the page has no switcher', () => {
    expect(() => I18nDom.buildSwitcher(null)).not.toThrow();
  });
});

/**
 * The markup contract.
 *
 * A data-i18n attribute naming a key no catalog carries does not throw and does
 * not go blank — translate() returns the key itself, so the button reads
 * "dash.upNxt" in every language including English. There are now well over a
 * hundred of these attributes across two pages, all of them typed by hand, so
 * the only thing that can catch a typo is reading the pages and checking.
 */
describe('the pages', () => {
  const fs = require('fs');
  const path = require('path');
  const read = (name) => fs.readFileSync(path.join(import.meta.dir, name), 'utf8');
  const pages = { 'index.html': read('index.html'), 'submit.html': read('submit.html') };
  const ATTR = /data-i18n(?:-html|-placeholder|-title|-aria-label)?="([^"]+)"/g;

  function keysIn(html) {
    const out = [];
    let m;
    ATTR.lastIndex = 0;
    while ((m = ATTR.exec(html)) !== null) out.push(m[1]);
    return out;
  }

  Object.keys(pages).forEach(name => {
    describe(name, () => {
      it('names only keys the English catalog carries', () => {
        const unknown = keysIn(pages[name]).filter(k => !(k in catalogs.en));
        expect(unknown).toEqual([]);
      });

      it('has translated markup at all, so a stripped page is noticed', () => {
        expect(keysIn(pages[name]).length).toBeGreaterThan(20);
      });
    });
  });

  // The landmine this guards: the Gantt grid is a clock, and time reads left to
  // right whatever script surrounds it. Mirroring the dashboard for Arabic puts
  // midnight on the right and 23:00 on the left, which does not look broken —
  // it looks like a schedule, and it is the wrong one.
  it('mirrors the submission portal for Arabic and never the dashboard', () => {
    expect(/<html[^>]*\sdata-i18n-dir/.test(pages['submit.html'])).toBe(true);
    expect(/<html[^>]*\sdata-i18n-dir/.test(pages['index.html'])).toBe(false);
  });

  // Both pages read the same catalogs and the same rules. A page that loads one
  // and not the others dies on a missing global at its first translated string.
  ['translations.js', 'i18n.js', 'i18n-dom.js'].forEach(file => {
    it(`loads ${file} on both pages`, () => {
      Object.keys(pages).forEach(name => {
        expect(pages[name]).toContain(`src="${file}?v=`);
      });
    });
  });

  it('gives the dashboard a language switcher of its own', () => {
    expect(pages['index.html']).toContain('id="lang-select"');
    expect(pages['index.html']).toContain('id="lang-offer"');
  });
});
