/**
 * The avatar fallback.
 *
 * Run with:  bun test avatars.test.js
 *
 * These exist because the thing they replace passed every check by looking
 * right: an inline `onerror=` attribute in an innerHTML template, carrying a
 * mangled SVG that renders nothing. Nobody notices a silhouette that is missing
 * — the card still lays out, the name is still there — so the only way this
 * stays fixed is a test that asserts the src actually becomes the placeholder.
 *
 * The other half is the CSP claim: no code path here may produce an inline
 * event-handler attribute, because kvk.wesyarber.net enforces a policy with no
 * `script-src-attr 'unsafe-inline'` in it. The last block asserts that over the
 * shipped source files rather than trusting this one.
 */

const { test, expect, describe, beforeEach } = require('bun:test');
const A = require('./avatars.js');

// A minimal stand-in for the bits of an <img> and a container the module uses.
// happy-dom is not loaded here on purpose: the point is to control `complete`
// and `naturalWidth`, which a real DOM decides for itself.
function fakeImg(attrs) {
  return Object.assign(
    {
      src: '',
      onerror: null,
      complete: false,
      naturalWidth: 0,
      _attrs: { 'data-avatar-fallback': '' },
      removeAttribute(name) {
        delete this._attrs[name];
      },
      hasAttribute(name) {
        return name in this._attrs;
      },
    },
    attrs || {},
  );
}

function fakeRoot(imgs) {
  return {
    querySelectorAll(selector) {
      expect(selector).toBe('img[data-avatar-fallback]');
      return imgs.filter((img) => img.hasAttribute('data-avatar-fallback'));
    },
  };
}

describe('the placeholder itself', () => {
  test('is a data: URI, so it cannot 404 the way the avatars it replaces do', () => {
    expect(A.AVATAR_PLACEHOLDER.startsWith('data:image/svg+xml')).toBe(true);
  });

  // The bug being fixed: the third copy of this string read
  // `<svg xmlns='100'></svg>` and drew nothing at all.
  test('is a real SVG with the silhouette in it, not the mangled copy', () => {
    expect(A.AVATAR_PLACEHOLDER).toContain("xmlns='http://www.w3.org/2000/svg'");
    expect(A.AVATAR_PLACEHOLDER).toContain('<circle');
    expect(A.AVATAR_PLACEHOLDER).toContain('<path');
  });
});

describe('avatarSrcFor', () => {
  test('asks for the player file when there is a player ID', () => {
    expect(A.avatarSrcFor('12345', '')).toBe('/avatars/12345.png');
  });

  test('respects the /kvk_planner prefix the page may be served under', () => {
    expect(A.avatarSrcFor('12345', '/kvk_planner')).toBe('/kvk_planner/avatars/12345.png');
  });

  // The sheet writes 'N/A' for a player whose ID was never looked up, and
  // /avatars/N/A.png is not just a 404 - the extra slash is a different route.
  test("treats 'N/A' as no ID at all", () => {
    expect(A.avatarSrcFor('N/A', '')).toBe(A.AVATAR_PLACEHOLDER);
    expect(A.avatarSrcFor('', '')).toBe(A.AVATAR_PLACEHOLDER);
    expect(A.avatarSrcFor(null, '')).toBe(A.AVATAR_PLACEHOLDER);
  });
});

describe('applyAvatarFallback', () => {
  let img;
  beforeEach(() => {
    img = fakeImg({ src: '/avatars/999.png' });
  });

  test('wires a handler that swaps in the placeholder when the avatar 404s', () => {
    expect(A.applyAvatarFallback(fakeRoot([img]))).toBe(1);
    expect(typeof img.onerror).toBe('function');
    img.onerror.call(img);
    expect(img.src).toBe(A.AVATAR_PLACEHOLDER);
  });

  test('is idempotent - a second pass over the same subtree wires nothing', () => {
    expect(A.applyAvatarFallback(fakeRoot([img]))).toBe(1);
    expect(A.applyAvatarFallback(fakeRoot([img]))).toBe(0);
  });

  // innerHTML starts the fetch while the parser runs, so an image can already
  // have failed by the time the next statement wires the handler. Without the
  // catch-up check the card keeps the broken-image icon for good.
  test('rescues an image that already failed before the handler existed', () => {
    const failed = fakeImg({ src: '/avatars/999.png', complete: true, naturalWidth: 0 });
    A.applyAvatarFallback(fakeRoot([failed]));
    expect(failed.src).toBe(A.AVATAR_PLACEHOLDER);
  });

  test('leaves an image that loaded fine alone', () => {
    const loaded = fakeImg({ src: '/avatars/123.png', complete: true, naturalWidth: 64 });
    A.applyAvatarFallback(fakeRoot([loaded]));
    expect(loaded.src).toBe('/avatars/123.png');
  });

  // A player with no ID starts ON the placeholder. If that fails too, the
  // handler must not write the same src back - assigning src is what starts
  // another load, and another load is what makes it a loop. Counting the
  // assignments is the only way to see the difference: the VALUE ends up the
  // same whether the guard is there or not, which is exactly how this went
  // untested the first time.
  test('never writes back a src that is already the placeholder', () => {
    let writes = 0;
    const placeheld = fakeImg({});
    let current = A.AVATAR_PLACEHOLDER;
    Object.defineProperty(placeheld, 'src', {
      get: () => current,
      set: (v) => {
        writes++;
        current = v;
      },
    });
    A.applyAvatarFallback(fakeRoot([placeheld]));
    placeheld.onerror.call(placeheld);
    expect(writes).toBe(0);
    expect(placeheld.src).toBe(A.AVATAR_PLACEHOLDER);
  });

  // The second, independent stop: once the fallback has been applied the
  // handler detaches, so even a placeholder that fails cannot re-enter.
  test('detaches itself after swapping, so it cannot fire twice', () => {
    A.applyAvatarFallback(fakeRoot([img]));
    img.onerror.call(img);
    expect(img.onerror).toBeNull();
  });

  test('survives being handed nothing', () => {
    expect(A.applyAvatarFallback(null)).toBe(0);
    expect(A.applyAvatarFallback({})).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The CSP claim, asserted over the shipped files rather than over this module.
//
// kvk.wesyarber.net enforces a policy with no `script-src-attr 'unsafe-inline'`
// and no `script-src 'unsafe-inline'`. That is only safe for as long as no page
// carries an inline handler attribute or an inline <script>, and a single
// `onclick="..."` added to a template string is enough to silently break a
// button for every visitor. The policy string lives in another repo; this is
// the guard on the side that would break.
// ---------------------------------------------------------------------------
describe('nothing the browser is served asks for inline script', () => {
  const fs = require('fs');
  const BROWSER_FILES = [
    'index.html',
    'submit.html',
    'app.js',
    'submit.js',
    'landing.js',
    'scheduling.js',
    'avatars.js',
  ];

  // Only an attribute in markup counts. `img.onerror = fn` assigns a function
  // object and is not inline script, so the pattern has to require the quote
  // that starts a handler STRING.
  const INLINE_HANDLER_ATTR =
    /\bon(?:click|change|input|submit|load|error|keyup|keydown|focus|blur|mouseover|mouseout|mouseenter|mouseleave|touchstart|touchend)\s*=\s*["']/i;

  // A whole-line comment cannot be served to a browser as anything, and the
  // prose above this very block would otherwise trip the guard. Only lines that
  // START as a comment are skipped, so `el.innerHTML = '<b onclick=...>' // hm`
  // is still caught.
  const isWholeLineComment = (line) => /^\s*(\/\/|\/\*|\*|<!--|#)/.test(line);

  for (const name of BROWSER_FILES) {
    test(`${name} has no inline event-handler attribute`, () => {
      const source = fs.readFileSync(new URL(name, import.meta.url), 'utf8');
      const offenders = source
        .split('\n')
        .map((line, i) => [i + 1, line])
        .filter(([, line]) => !isWholeLineComment(line) && INLINE_HANDLER_ATTR.test(line));
      expect(offenders.map(([n, line]) => `${name}:${n}: ${line.trim().slice(0, 80)}`)).toEqual([]);
    });
  }

  for (const name of ['index.html', 'submit.html']) {
    test(`${name} loads every script from a file, never inline`, () => {
      const source = fs.readFileSync(new URL(name, import.meta.url), 'utf8');
      const tags = source.match(/<script\b[^>]*>/gi) || [];
      expect(tags.length).toBeGreaterThan(0);
      for (const tag of tags) expect(tag).toMatch(/\ssrc=/i);
    });

    // Same argument one directive over: an inline <style> element needs
    // `style-src-elem 'unsafe-inline'`, and submit.html carried a 500-line one
    // until it was lifted into submit.css.
    test(`${name} carries no inline <style> element`, () => {
      const source = fs.readFileSync(new URL(name, import.meta.url), 'utf8');
      expect(source).not.toMatch(/<style\b/i);
    });
  }
});
