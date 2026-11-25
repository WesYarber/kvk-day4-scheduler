/**
 * Where a visitor lands.
 *
 * Once organizers finalize the schedule and email the assigned times, the site's
 * job changes: it stops being a submission form and becomes "here is your slot,
 * confirm or decline it". A player should never have to hunt for a button to do
 * that — if the browser remembers who they are, their slot is on screen when the
 * page opens; if it doesn't, the first thing they see is a box asking for their
 * Player ID.
 *
 * The decisions live here, apart from the DOM, because they are the part that can
 * be wrong in ways nobody notices: nagging a player who already answered, or
 * silently showing a submission form to someone whose only remaining task is to
 * confirm. Both callers (submit.js on the portal page, app.js on the dashboard)
 * use these; landing.test.js pins them.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KvkLanding = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // A player has "answered" only with one of these. 'pending' is not an answer,
  // and neither is a status the server already voided because it was recorded
  // against a slot the player is no longer assigned to (/api/my-slot nulls those
  // out), which is what re-prompts a player after organizers move them.
  var ANSWERED = ['confirmed', 'unavailable'];

  function hasAnswered(status) {
    return ANSWERED.indexOf(status) !== -1;
  }

  /**
   * The remembered Player ID, or '' if this browser has nothing usable.
   *
   * localStorage hands back strings and only strings, so a value that was never
   * really set arrives as the text 'null' or 'undefined' rather than as null.
   * Treating one of those as an ID would send it to the server and show the
   * player someone else's error message, so they are rejected here.
   */
  function rememberedPlayerId(raw) {
    if (raw === null || raw === undefined) return '';
    var id = String(raw).trim();
    if (!id || id === 'null' || id === 'undefined') return '';
    return id;
  }

  /**
   * Which Player ID this visit is about, from everything that could know.
   *
   * Two sources can name the visitor and they are not equally trustworthy: a
   * Google account linked to a submission is the server's own record of who
   * this is, while localStorage is whatever the last person to use this browser
   * typed. Prefer the account.
   *
   * Deciding it here also removes an ordering trap. The dashboard used to rely
   * on the auth fetch having already copied the linked ID into localStorage, so
   * a signed-in player whose auth call landed a moment late was asked to type
   * an ID the site already knew.
   */
  function resolveIdentity(state) {
    state = state || {};
    return rememberedPlayerId(state.linkedPlayerId) ||
           rememberedPlayerId(state.storedPlayerId);
  }

  /**
   * What the submission portal shows when it opens.
   *
   *   'form'    - the normal 4-step availability submission
   *   'slot'    - go straight to this player's assigned time, already loaded
   *   'ask-id'  - ask for a Player ID first, then show their time
   *
   * `confirmParam` is the ?confirm=1 on the URL: the dashboard sets it when it
   * decides this visit is about confirming, and it is also what keeps a player
   * who deliberately opened the form to update their availability out of the
   * confirm flow.
   */
  function decideSubmitLanding(state) {
    state = state || {};
    if (!state.confirmParam) return 'form';
    return rememberedPlayerId(state.rememberedId) ? 'slot' : 'ask-id';
  }

  /**
   * What the dashboard pops up on arrival, if anything.
   *
   *   'none'    - leave the visitor alone
   *   'form'    - the submission portal (a first-time visitor, schedule not out)
   *   'confirm' - the confirm flow, which resolves to 'slot' or 'ask-id' above
   *
   * `slot` is tri-state on purpose: undefined means "we have no remembered ID so
   * we never looked", null means "we looked and this player has no assigned
   * time". Only the second one is a reason to stay quiet — there is nothing to
   * confirm — and folding them together would silence the ID prompt for exactly
   * the visitors it exists for.
   *
   * Being an organizer only silences the *form* nudge. It used to silence the
   * confirm prompt too, which was wrong twice over: the organizers are players
   * with slots of their own, and Wes — who is signed in as an admin every time
   * he opens the board — could never see the prompt he was asking about. An
   * organizer with no slot still falls out on the `slot === null` line, so
   * nobody is nagged about a time they do not have.
   */
  function decideAutoPrompt(state) {
    state = state || {};
    if (!state.notified) {
      if (state.isEditor) return 'none';
      return state.hasSubmitted ? 'none' : 'form';
    }
    if (state.slot === null) return 'none';
    if (hasAnswered(state.slotStatus)) return 'none';
    return 'confirm';
  }

  return {
    ANSWERED: ANSWERED,
    hasAnswered: hasAnswered,
    rememberedPlayerId: rememberedPlayerId,
    resolveIdentity: resolveIdentity,
    decideSubmitLanding: decideSubmitLanding,
    decideAutoPrompt: decideAutoPrompt,
  };
});
