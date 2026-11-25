/**
 * The landing rules — what a visitor sees when they open the site.
 *
 * Run with:  bun test landing.test.js
 *
 * Wes's ask (2026-08-11): once the schedule is set and the emails have gone out,
 * anyone arriving at the site should be asked for their Player ID — or, if the
 * browser already remembers it, shown their time slot straight away — and
 * prompted to confirm or decline it. These are the branches that implement that,
 * and the ones that decide when NOT to: an organizer working the board, a player
 * who has already answered, a player with no slot to answer about.
 */

const { test, expect, describe } = require('bun:test');
const {
  hasAnswered,
  rememberedPlayerId,
  resolveIdentity,
  decideSubmitLanding,
  decideAutoPrompt,
} = require('./landing.js');

describe('rememberedPlayerId', () => {
  test('a stored ID comes back trimmed', () => {
    expect(rememberedPlayerId(' 225961597 ')).toBe('225961597');
  });

  test('nothing stored is not an ID', () => {
    expect(rememberedPlayerId(null)).toBe('');
    expect(rememberedPlayerId(undefined)).toBe('');
    expect(rememberedPlayerId('')).toBe('');
    expect(rememberedPlayerId('   ')).toBe('');
  });

  test('localStorage stringifies, so the TEXT "null" is not an ID either', () => {
    // localStorage.setItem('k', null) stores the five characters n-u-l-l, and
    // sending those to /api/my-slot asks the server about a player named null.
    expect(rememberedPlayerId('null')).toBe('');
    expect(rememberedPlayerId('undefined')).toBe('');
  });
});

describe('hasAnswered', () => {
  test('confirming or declining is an answer', () => {
    expect(hasAnswered('confirmed')).toBe(true);
    expect(hasAnswered('unavailable')).toBe(true);
  });

  test('pending, absent or unknown is not an answer', () => {
    expect(hasAnswered('pending')).toBe(false);
    expect(hasAnswered(null)).toBe(false);
    expect(hasAnswered(undefined)).toBe(false);
    expect(hasAnswered('')).toBe(false);
    expect(hasAnswered('something-else')).toBe(false);
  });
});

describe('decideSubmitLanding', () => {
  test('without confirm mode the portal is still the submission form', () => {
    expect(decideSubmitLanding({ confirmParam: false, rememberedId: '225961597' })).toBe('form');
  });

  test('a remembered ID goes straight to the slot — no button to find', () => {
    expect(decideSubmitLanding({ confirmParam: true, rememberedId: '225961597' })).toBe('slot');
  });

  test('an unknown browser is asked for the ID, not shown the form', () => {
    expect(decideSubmitLanding({ confirmParam: true, rememberedId: '' })).toBe('ask-id');
    expect(decideSubmitLanding({ confirmParam: true, rememberedId: null })).toBe('ask-id');
  });

  test('a junk remembered value is treated as no ID at all', () => {
    // Otherwise the player lands on a slot screen reporting that "null" has no
    // time slot, with no way back to typing their real one.
    expect(decideSubmitLanding({ confirmParam: true, rememberedId: 'null' })).toBe('ask-id');
  });

  test('called with nothing it does not throw', () => {
    expect(decideSubmitLanding()).toBe('form');
  });
});

describe('resolveIdentity', () => {
  test('a linked Google account names the player', () => {
    expect(resolveIdentity({ linkedPlayerId: '225961597', storedPlayerId: '' })).toBe('225961597');
  });

  test('the browser names them when nobody is signed in', () => {
    expect(resolveIdentity({ linkedPlayerId: null, storedPlayerId: '224454209' })).toBe('224454209');
  });

  test('the signed-in account wins over what the browser remembers', () => {
    // A shared phone, or a player who typed a friend's ID to look it up. The
    // account is the server's own record of who this is; localStorage is not.
    expect(resolveIdentity({ linkedPlayerId: '225961597', storedPlayerId: '224454209' }))
      .toBe('225961597');
  });

  test('a numeric linked ID is usable, not dropped for not being a string', () => {
    // /api/me returns whatever is in account_links.json, and those are ints.
    expect(resolveIdentity({ linkedPlayerId: 225961597, storedPlayerId: '' })).toBe('225961597');
  });

  test('junk in either source is not an identity', () => {
    expect(resolveIdentity({ linkedPlayerId: 'null', storedPlayerId: 'undefined' })).toBe('');
    expect(resolveIdentity({})).toBe('');
    expect(resolveIdentity()).toBe('');
  });

  test('junk from the account falls through to the browser', () => {
    expect(resolveIdentity({ linkedPlayerId: '', storedPlayerId: '224454209' })).toBe('224454209');
  });
});

describe('decideAutoPrompt before times are emailed', () => {
  const base = { notified: false, isEditor: false };

  test('a first-time visitor gets the submission form', () => {
    expect(decideAutoPrompt({ ...base, hasSubmitted: false })).toBe('form');
  });

  test('someone who already submitted is left alone', () => {
    expect(decideAutoPrompt({ ...base, hasSubmitted: true })).toBe('none');
  });

  test('an organizer is not nudged to go fill in the submission form', () => {
    // Being an editor silences THIS prompt and only this one: someone who
    // opened the board to work on it has not "forgotten to sign up". Once the
    // times are out they are prompted to confirm like everyone else — see the
    // organizer case in the next block.
    expect(decideAutoPrompt({ ...base, isEditor: true, hasSubmitted: false })).toBe('none');
  });

  test('a slot from an earlier round cannot start a confirm prompt early', () => {
    // notified is the gate: until organizers send the emails, an assignment on
    // the board is a draft they are still moving around.
    expect(decideAutoPrompt({ ...base, hasSubmitted: true, slot: 20, slotStatus: null })).toBe('none');
  });
});

describe('decideAutoPrompt once times are emailed', () => {
  const base = { notified: true, isEditor: false, hasSubmitted: true };

  test('an unanswered slot prompts', () => {
    expect(decideAutoPrompt({ ...base, slot: 20, slotStatus: null })).toBe('confirm');
  });

  test('a pending status is not an answer, so it still prompts', () => {
    expect(decideAutoPrompt({ ...base, slot: 20, slotStatus: 'pending' })).toBe('confirm');
  });

  test('it prompts on EVERY visit while unanswered, not once per round', () => {
    // Wes: "any time people go to the website". The decision is a pure function
    // of the current state — there is no seen-it-already flag to consult, which
    // is what used to make the old prompt fire once and never again.
    const state = { ...base, slot: 20, slotStatus: null };
    expect(decideAutoPrompt(state)).toBe('confirm');
    expect(decideAutoPrompt(state)).toBe('confirm');
    expect(decideAutoPrompt(state)).toBe('confirm');
  });

  test('a browser that has never submitted is still asked for an ID', () => {
    // The point of the ID prompt is precisely the player whose phone does not
    // remember them; sending them to a blank submission form loses them.
    expect(decideAutoPrompt({ ...base, hasSubmitted: false })).toBe('confirm');
  });

  test('a player who confirmed is not nagged again', () => {
    expect(decideAutoPrompt({ ...base, slot: 20, slotStatus: 'confirmed' })).toBe('none');
  });

  test('a player who declined is not nagged again', () => {
    expect(decideAutoPrompt({ ...base, slot: 20, slotStatus: 'unavailable' })).toBe('none');
  });

  test('an organizer with an unanswered slot IS prompted', () => {
    // Wes (2026-08-12): "any account that opens this page until I archive it".
    // The organizers are players too, and he is signed in as an admin every
    // time he opens the board — excluding editors meant the one person asking
    // whether the prompt worked was the one person who could never see it.
    expect(decideAutoPrompt({ ...base, isEditor: true, slot: 20, slotStatus: null })).toBe('confirm');
  });

  test('an organizer who has already confirmed is left alone like anyone else', () => {
    expect(decideAutoPrompt({ ...base, isEditor: true, slot: 20, slotStatus: 'confirmed' })).toBe('none');
  });

  test('an organizer with no slot of their own is not nagged', () => {
    // The common case for a non-playing organizer: nothing to confirm, so the
    // board stays out of their way without needing an editor carve-out.
    expect(decideAutoPrompt({ ...base, isEditor: true, slot: null, slotStatus: null })).toBe('none');
  });

  test('the midnight-UTC player (slot 0) is prompted like everyone else', () => {
    // Slot 0 is falsy. A truthiness test here instead of an explicit null check
    // silently excuses the one player scheduled at the top of the day.
    expect(decideAutoPrompt({ ...base, slot: 0, slotStatus: null })).toBe('confirm');
  });

  test('a player with no assigned slot has nothing to confirm', () => {
    // slot === null is the server saying it looked and found none. Prompting
    // here would reopen "you were not scheduled" on every single visit.
    expect(decideAutoPrompt({ ...base, slot: null, slotStatus: null })).toBe('none');
  });

  test('"we never looked" is NOT "there is no slot"', () => {
    // undefined means no remembered ID, or the lookup failed. Folding it into
    // the null case would silence the ID prompt for exactly the visitors it
    // exists for.
    expect(decideAutoPrompt({ ...base, slot: undefined, slotStatus: undefined })).toBe('confirm');
  });

  test('a stale confirmation the server voided re-prompts the player', () => {
    // /api/my-slot nulls out a status recorded against a slot the player no
    // longer holds, so a reshuffle after the emails went out asks them again.
    expect(decideAutoPrompt({ ...base, slot: 34, slotStatus: null })).toBe('confirm');
  });
});
