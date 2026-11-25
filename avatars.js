/**
 * Player avatars, and the fallback for the ones that are missing.
 *
 * Every player row, follower card and submission page shows a Kingshot avatar
 * fetched from /avatars/<playerId>.png. Plenty of those files do not exist —
 * a player who has never been looked up, an ID typed wrong — so each <img>
 * needs a fallback silhouette when the fetch 404s.
 *
 * This lives in its own file for a reason worth writing down. The fallback used
 * to be spelled three different ways in app.js, and the third one was an inline
 * `onerror="..."` attribute inside an innerHTML template. That mattered twice
 * over:
 *
 *  1. Content-Security-Policy. An inline event-handler attribute needs
 *     `script-src-attr 'unsafe-inline'`, and it was the ONLY thing on
 *     kvk.wesyarber.net still asking for it — one attribute standing between
 *     this host and an enforcing CSP.
 *  2. It was broken anyway. The handler read
 *     `this.src='data:image/svg+xml;utf8,<svg xmlns=\'100\'></svg>'` — a
 *     mangled copy of the silhouette that renders nothing at all, so a follower
 *     card for a player with no avatar file showed a broken-image icon.
 *
 * The DOM-property form (`img.onerror = fn`) is not inline script as far as CSP
 * is concerned — it is a function object, not a string the browser has to
 * compile — so wiring the handler after insertion costs nothing and asks for
 * nothing.
 *
 * Pinned by avatars.test.js (bun test avatars.test.js).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KvkAvatars = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The grey silhouette shown when a player has no avatar file. A data: URI
  // rather than a file so it cannot itself 404, and so it costs no request on
  // a board showing sixty players.
  var AVATAR_PLACEHOLDER =
    "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'>" +
    "<rect width='100%' height='100%' fill='%231e293b'/>" +
    "<circle cx='50' cy='35' r='20' fill='%2364748b'/>" +
    "<path d='M20 85c0-10 10-15 30-15s30 5 30 15' fill='%2364748b'/></svg>";

  // The src an avatar should start at: the player's own file if they have an ID
  // we can ask for, and the silhouette if they do not.
  function avatarSrcFor(playerId, apiBase) {
    if (!playerId || playerId === 'N/A') return AVATAR_PLACEHOLDER;
    return (apiBase || '') + '/avatars/' + playerId + '.png';
  }

  function onAvatarError() {
    // Guard against a placeholder that somehow fails too: swapping src inside
    // an error handler to the same value that just failed is an infinite loop.
    if (this.src === AVATAR_PLACEHOLDER) return;
    this.onerror = null;
    this.src = AVATAR_PLACEHOLDER;
  }

  /**
   * Wire the fallback onto one <img>. Use this for an image built with
   * document.createElement, where there is no subtree to search yet.
   */
  function wireAvatar(img) {
    if (!img) return false;
    if (typeof img.removeAttribute === 'function') img.removeAttribute('data-avatar-fallback');
    img.onerror = onAvatarError;
    // An <img> written by innerHTML starts loading while the parser is still
    // running, so a src that fails instantly — an empty string, a cached error
    // — can have fired its error event BEFORE this handler existed. A finished
    // image with no intrinsic width is how you detect that after the fact;
    // without this the card keeps the broken-image icon forever.
    if (img.complete && !img.naturalWidth) onAvatarError.call(img);
    return true;
  }

  /**
   * Wire the fallback onto every `img[data-avatar-fallback]` under `root`.
   *
   * Call it immediately after any innerHTML assignment that can contain an
   * avatar. It removes the marker attribute as it goes, so calling it twice
   * over the same subtree wires nothing twice.
   *
   * Returns how many images it wired, which is what the tests assert on.
   */
  function applyAvatarFallback(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    var imgs = root.querySelectorAll('img[data-avatar-fallback]');
    var wired = 0;
    for (var i = 0; i < imgs.length; i++) if (wireAvatar(imgs[i])) wired++;
    return wired;
  }

  return {
    AVATAR_PLACEHOLDER: AVATAR_PLACEHOLDER,
    avatarSrcFor: avatarSrcFor,
    wireAvatar: wireAvatar,
    applyAvatarFallback: applyAvatarFallback,
  };
});
