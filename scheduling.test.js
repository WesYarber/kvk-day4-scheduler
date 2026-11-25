/**
 * The rules of the board.
 *
 * Run with:  bun test scheduling.test.js
 *
 * These pin scheduling.js — the availability parsers, the points formula, the
 * slot arithmetic and Auto-Schedule itself. None of it had a test before, and
 * all of it fails silently: a parser that reads a player's availability as
 * nothing does not throw, it just quietly leaves them off the schedule, and a
 * comparison flipped in the auto-scheduler still produces a full, plausible,
 * wrong board.
 *
 * The last block is an equivalence test against scheduling.legacy.js, the frozen
 * pre-refactor copy of the algorithm, over 200 generated rosters. That is what
 * makes "extracting this changed no behavior" something that was checked.
 */

const { test, expect, describe } = require('bun:test');
const S = require('./scheduling.js');
const L = require('./scheduling.legacy.js');

// A player is availability plus a speedup budget; nothing else affects the board.
function player(name, intervals, extra) {
  return Object.assign({ name, intervals, speedupDays: 1, generalSpeedupDays: 0, tcLevel: 'TC 30' }, extra || {});
}

// Hours -> the half-hour intervals the grid speaks in.
function hours(start, end) {
  return [{ start, end }];
}

const CONFIG = { baseSpeedupPct: 100, nobleAdvisor: false, kingSkill: false, baseTrainTimeSeconds: 152, pointsPerTroop: 60 };

describe('cleanAmPm', () => {
  test('12-hour times become 24-hour ones', () => {
    expect(S.cleanAmPm('8pm')).toBe('20:00');
    expect(S.cleanAmPm('8:30 PM')).toBe('20:30');
    expect(S.cleanAmPm('8am')).toBe('08:00');
  });

  test('noon and midnight are the two that catch people out', () => {
    // 12am is 00:00 and 12pm is 12:00 — adding 12 to both would put every
    // midnight player in the middle of the afternoon.
    expect(S.cleanAmPm('12am')).toBe('00:00');
    expect(S.cleanAmPm('12pm')).toBe('12:00');
    expect(S.cleanAmPm('12:30am')).toBe('00:30');
  });

  test('anything that is not am/pm is handed on untouched', () => {
    expect(S.cleanAmPm('20:00')).toBe('20:00');
    expect(S.cleanAmPm(' 2000 ')).toBe('2000');
  });
});

describe('parseTimeString', () => {
  test('reads clock times as fractional hours', () => {
    expect(S.parseTimeString('20:30')).toBe(20.5);
    expect(S.parseTimeString('20')).toBe(20);
    expect(S.parseTimeString('20.5')).toBeCloseTo(20 + 5 / 60, 10);
  });

  test('a four-digit number is military time, not an hour', () => {
    // "2030" is half eight in the evening. Read as a bare number it would be
    // hour 2030 of a 24-hour day, i.e. nowhere.
    expect(S.parseTimeString('2030')).toBe(20.5);
    expect(S.parseTimeString('830')).toBeCloseTo(8.5, 10);
  });

  test('no time in it is null, not zero', () => {
    // Zero would be midnight — a real, schedulable slot.
    expect(S.parseTimeString('')).toBe(null);
    expect(S.parseTimeString('whenever')).toBe(null);
  });
});

describe('parseTimePreferences', () => {
  test('a plain range', () => {
    expect(S.parseTimePreferences('20:00-23:00')).toEqual([{ start: 20, end: 23, raw: '20:00-23:00' }]);
  });

  test('a range that crosses midnight becomes two intervals', () => {
    // 22:00-02:00 is the most common night-shift answer on the form. The grid is
    // one UTC day, so it has to be split; folded into one interval it either
    // loses the hours after midnight or reads backwards as 02:00-22:00 and marks
    // the player available all day while they sleep.
    const intervals = S.parseTimePreferences('22:00-02:00');
    expect(intervals.map(i => [i.start, i.end])).toEqual([[22, 24], [0, 2]]);
  });

  test('a range ending at midnight runs to the end of the day', () => {
    // 20:00-00:00 as written is a backwards range of zero usable length.
    expect(S.parseTimePreferences('20:00-00:00').map(i => [i.start, i.end])).toEqual([[20, 24]]);
  });

  test('"after" and "before" are open-ended', () => {
    expect(S.parseTimePreferences('after 14:00').map(i => [i.start, i.end])).toEqual([[14, 24]]);
    expect(S.parseTimePreferences('before 09:00').map(i => [i.start, i.end])).toEqual([[0, 9]]);
  });

  test('a bare time is that hour', () => {
    expect(S.parseTimePreferences('2000').map(i => [i.start, i.end])).toEqual([[20, 21]]);
  });

  test('a bare 23:30 wraps past midnight rather than running off the end', () => {
    expect(S.parseTimePreferences('23:30').map(i => [i.start, i.end])).toEqual([[23.5, 24], [0, 0.5]]);
  });

  test('several windows in one answer', () => {
    const intervals = S.parseTimePreferences('08:00-10:00, 20:00-23:00');
    expect(intervals.map(i => [i.start, i.end])).toEqual([[8, 10], [20, 23]]);
  });

  test('"or" and "and" separate windows too', () => {
    expect(S.parseTimePreferences('08:00-10:00 or 20:00-23:00').map(i => [i.start, i.end]))
      .toEqual([[8, 10], [20, 23]]);
    expect(S.parseTimePreferences('08:00-10:00 and 20:00-23:00').map(i => [i.start, i.end]))
      .toEqual([[8, 10], [20, 23]]);
  });

  test('the "or" inside "before" is part of the word, not a separator', () => {
    // This was live: an unanchored /or/ turned "before 09:00" into "bef,e 09:00",
    // which no longer looks like a "before" at all, so the player asking to be
    // left alone until 9am was read as a bare 09:00 and scheduled for 09:00-10:00
    // — the one hour they had ruled out.
    expect(S.parseTimePreferences('before 09:00').map(i => [i.start, i.end])).toEqual([[0, 9]]);
    expect(S.parseTimePreferences('anytime before 09:00').map(i => [i.start, i.end])).toEqual([[0, 9]]);
  });

  test('"anytime" on its own is the whole day, not nothing', () => {
    // It is stripped as noise so that "anytime after 14:00" parses. On its own
    // that left the most flexible player on the roster with no availability at
    // all, and Auto-Schedule cannot place a player who is free for nothing.
    expect(S.parseTimePreferences('anytime').map(i => [i.start, i.end])).toEqual([[0, 24]]);
    expect(S.parseTimePreferences('Anytime UTC').map(i => [i.start, i.end])).toEqual([[0, 24]]);
    expect(S.parseTimePreferences('anytime after 14:00').map(i => [i.start, i.end])).toEqual([[14, 24]]);
  });

  test('am/pm ranges', () => {
    expect(S.parseTimePreferences('8pm - 11pm').map(i => [i.start, i.end])).toEqual([[20, 23]]);
  });

  test('the UTC label is noise, not a time', () => {
    expect(S.parseTimePreferences('20:00-23:00 UTC').map(i => [i.start, i.end])).toEqual([[20, 23]]);
  });

  test('the Chinese after/before markers players actually use', () => {
    expect(S.parseTimePreferences('14:00之後').map(i => [i.start, i.end])).toEqual([[14, 24]]);
    expect(S.parseTimePreferences('09:00之前').map(i => [i.start, i.end])).toEqual([[0, 9]]);
  });

  test('nothing at all is no intervals, and no crash', () => {
    expect(S.parseTimePreferences('')).toEqual([]);
    expect(S.parseTimePreferences(null)).toEqual([]);
    expect(S.parseTimePreferences('whenever works')).toEqual([]);
  });
});

describe('parseSpeedupDays', () => {
  test('a bare number is days, which is what the form asks for', () => {
    expect(S.parseSpeedupDays('3')).toBe(3);
  });

  test('units', () => {
    expect(S.parseSpeedupDays('3 days')).toBe(3);
    expect(S.parseSpeedupDays('72h')).toBe(3);
    expect(S.parseSpeedupDays('4320 mins')).toBe(3);
  });

  test('units add up across one answer', () => {
    expect(S.parseSpeedupDays('2d 12h')).toBe(2.5);
  });

  test('a range is averaged, because the player is guessing', () => {
    expect(S.parseSpeedupDays('5-7 days')).toBe(6);
  });

  test('thousands separators are not two numbers', () => {
    // "1,200 mins" read as 1 and 200 would be a very different budget.
    expect(S.parseSpeedupDays('1,200 mins')).toBeCloseTo(1200 / 1440, 10);
  });

  test('the Chinese units', () => {
    expect(S.parseSpeedupDays('3天')).toBe(3);
    expect(S.parseSpeedupDays('72小时')).toBe(3);
  });

  test('no number in it is zero, not NaN', () => {
    // NaN would poison every sort and every total on the dashboard.
    expect(S.parseSpeedupDays('lots')).toBe(0);
    expect(S.parseSpeedupDays('')).toBe(0);
    expect(S.parseSpeedupDays(null)).toBe(0);
  });
});

describe('pointsPerTroopForTc', () => {
  test('the tiers', () => {
    expect(S.pointsPerTroopForTc('TC 30', 60)).toBe(60);
    expect(S.pointsPerTroopForTc('TC 27', 60)).toBe(45);
    expect(S.pointsPerTroopForTc('TC 24', 60)).toBe(35);
    expect(S.pointsPerTroopForTc('TC 20', 60)).toBe(25);
    expect(S.pointsPerTroopForTc('TC 17', 60)).toBe(18);
    expect(S.pointsPerTroopForTc('TC 14', 60)).toBe(12);
    expect(S.pointsPerTroopForTc('TC 11', 60)).toBe(8);
    expect(S.pointsPerTroopForTc('TC 9', 60)).toBe(5);
    expect(S.pointsPerTroopForTc('TC 5', 60)).toBe(3);
  });

  test('True Gold is TC 30+ however it is written', () => {
    expect(S.pointsPerTroopForTc('TG-3', 60)).toBe(60);
    expect(S.pointsPerTroopForTc('true gold', 60)).toBe(60);
  });

  test('troop tier written directly instead of a TC level', () => {
    expect(S.pointsPerTroopForTc('T10', 60)).toBe(60);
    expect(S.pointsPerTroopForTc('T9', 60)).toBe(45);
  });

  test('the order of the substring tests is what keeps TC 30 out of tier 3', () => {
    // "TC 30" contains "3". Every lower tier has to be tested after the higher
    // ones or a maxed player is scored as a beginner.
    expect(S.pointsPerTroopForTc('TC 30', 60)).toBe(60);
    expect(S.pointsPerTroopForTc('30', 60)).toBe(60);
  });

  test('an unreadable level falls back to the configured default, never to zero', () => {
    // Zero points would sort a real player to the bottom of every priority list.
    expect(S.pointsPerTroopForTc('', 60)).toBe(60);
    expect(S.pointsPerTroopForTc(null, 60)).toBe(60);
    expect(S.pointsPerTroopForTc('unknown', 45)).toBe(45);
  });
});

describe('estimatePoints', () => {
  test('one day of speedups at 100% buff', () => {
    // 86400s of training at 152/2 = 76s per troop -> 1136.84 troops at 60pts.
    expect(S.estimatePoints(1, 'TC 30', CONFIG)).toBeCloseTo((86400 / 76) * 60, 6);
  });

  test('the buffs stack additively onto the base percentage', () => {
    const withBoth = S.estimatePoints(1, 'TC 30', Object.assign({}, CONFIG, { nobleAdvisor: true, kingSkill: true }));
    // 100 + 50 + 30 = 180% -> 152 / 2.8 seconds per troop.
    expect(withBoth).toBeCloseTo((86400 / (152 / 2.8)) * 60, 6);
  });

  test('more speedups is strictly more points', () => {
    expect(S.estimatePoints(2, 'TC 30', CONFIG)).toBeCloseTo(2 * S.estimatePoints(1, 'TC 30', CONFIG), 6);
  });

  test('no speedups is no points', () => {
    expect(S.estimatePoints(0, 'TC 30', CONFIG)).toBe(0);
    expect(S.estimatePoints(null, 'TC 30', CONFIG)).toBe(0);
    expect(S.estimatePoints(-3, 'TC 30', CONFIG)).toBe(0);
  });

  test('missing settings fall back to the dashboard defaults instead of dividing by zero', () => {
    expect(S.estimatePoints(1, 'TC 30', {})).toBeCloseTo((86400 / 152) * 60, 6);
    expect(S.estimatePoints(1, 'TC 30', undefined)).toBeCloseTo((86400 / 152) * 60, 6);
  });
});

describe('trainingDays and playerPoints', () => {
  const p = { name: 'A', speedupDays: 2, generalSpeedupDays: 5, tcLevel: 'TC 30', intervals: [] };

  test('general speedups only count when the organizer asked for them', () => {
    expect(S.trainingDays(p, false)).toBe(2);
    expect(S.trainingDays(p, true)).toBe(7);
  });

  test('a player who submitted no speedups is zero, not NaN', () => {
    expect(S.trainingDays({ name: 'B' }, true)).toBe(0);
    expect(S.playerPoints({ name: 'B' }, true, CONFIG)).toBe(0);
  });
});

describe('formatPoints', () => {
  test('scales to K and M', () => {
    expect(S.formatPoints(950)).toBe('950');
    expect(S.formatPoints(1500)).toBe('1.5K');
    expect(S.formatPoints(2500000)).toBe('2.50M');
  });

  test('the boundaries land on the bigger unit', () => {
    expect(S.formatPoints(1000)).toBe('1.0K');
    expect(S.formatPoints(1000000)).toBe('1.00M');
    expect(S.formatPoints(999)).toBe('999');
  });
});

describe('slotTimeRange', () => {
  test('slots are half hours from midnight UTC', () => {
    expect(S.slotTimeRange(0)).toBe('00:00 - 00:30 UTC');
    expect(S.slotTimeRange(1)).toBe('00:30 - 01:00 UTC');
    expect(S.slotTimeRange(41)).toBe('20:30 - 21:00 UTC');
  });

  test('the last slot of the day ends at 24:00, not at 00:00 of the same morning', () => {
    expect(S.slotTimeRange(47)).toBe('23:30 - 24:00 UTC');
  });
});

// The live clock is only honest on Combat Day itself. Every case here is a
// real UTC instant, because the bug this guards against is a local-time read:
// on a machine west of UTC, Wednesday evening local is already Thursday UTC.
describe('isCombatDay', () => {
  test('Thursday in UTC, all day, is the only day it is on', () => {
    expect(S.isCombatDay(new Date('2026-08-13T00:00:00Z'))).toBe(true);
    expect(S.isCombatDay(new Date('2026-08-13T12:34:56Z'))).toBe(true);
    expect(S.isCombatDay(new Date('2026-08-13T23:59:59Z'))).toBe(true);
  });

  test('every other day of the week is off', () => {
    ['2026-08-09', '2026-08-10', '2026-08-11', '2026-08-12', '2026-08-14', '2026-08-15']
      .forEach(day => {
        expect(S.isCombatDay(new Date(day + 'T12:00:00Z'))).toBe(false);
      });
  });

  test('it reads the UTC day, never the day where the viewer is sitting', () => {
    // A player in Los Angeles at 18:00 Wednesday local is at 01:00 Thursday
    // UTC, and Combat Day is on for them. Stubbed rather than expressed as a
    // timezone, because the host this was built on runs on UTC — with a real Date,
    // getDay() and getUTCDay() agree there and the test would pass either way.
    expect(S.isCombatDay({ getUTCDay: () => 4, getDay: () => 3 })).toBe(true);
    expect(S.isCombatDay({ getUTCDay: () => 3, getDay: () => 4 })).toBe(false);
  });

  test('the boundaries are UTC midnight, not the viewer local midnight', () => {
    // 23:59:59Z Wednesday is still Wednesday even for a player in Tokyo, for
    // whom it is already Thursday morning; one second later it is on.
    expect(S.isCombatDay(new Date('2026-08-12T23:59:59Z'))).toBe(false);
    expect(S.isCombatDay(new Date('2026-08-13T00:00:00Z'))).toBe(true);
    // And the day ends at 24:00Z, not when the US west coast goes to bed.
    expect(S.isCombatDay(new Date('2026-08-13T23:59:59Z'))).toBe(true);
    expect(S.isCombatDay(new Date('2026-08-14T00:00:00Z'))).toBe(false);
  });
});

describe('msUntilCombatDay', () => {
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;

  test('zero for the whole of Thursday', () => {
    expect(S.msUntilCombatDay(new Date('2026-08-13T00:00:00Z'))).toBe(0);
    expect(S.msUntilCombatDay(new Date('2026-08-13T21:00:00Z'))).toBe(0);
  });

  test('counts to the NEXT Thursday 00:00 UTC, never to one already gone', () => {
    // Friday 00:00 -> six days.
    expect(S.msUntilCombatDay(new Date('2026-08-14T00:00:00Z'))).toBe(6 * DAY);
    // Wednesday 18:00 -> six hours.
    expect(S.msUntilCombatDay(new Date('2026-08-12T18:00:00Z'))).toBe(6 * HOUR);
    // Sunday noon -> three and a half days.
    expect(S.msUntilCombatDay(new Date('2026-08-09T12:00:00Z'))).toBe(3 * DAY + 12 * HOUR);
  });

  test('it is never negative and never a full week away off Thursday', () => {
    for (let h = 0; h < 24 * 8; h++) {
      const now = new Date(Date.UTC(2026, 7, 9) + h * HOUR);
      const ms = S.msUntilCombatDay(now);
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(ms).toBeLessThan(7 * DAY);
      // Whatever it says, landing on it must actually be Thursday.
      expect(S.isCombatDay(new Date(now.getTime() + ms))).toBe(true);
    }
  });

  test('counting across the end of a month and a year', () => {
    // Monday 2026-08-31 -> Thursday 2026-09-03.
    expect(S.msUntilCombatDay(new Date('2026-08-31T00:00:00Z'))).toBe(3 * DAY);
    // Wednesday 2026-12-30 -> Thursday 2026-12-31 (and 2027-01-07 a week on).
    expect(S.msUntilCombatDay(new Date('2026-12-30T00:00:00Z'))).toBe(DAY);
    expect(S.msUntilCombatDay(new Date('2027-01-01T00:00:00Z'))).toBe(6 * DAY);
  });
});

describe('formatCountdown', () => {
  test('under a day is a bare clock', () => {
    expect(S.formatCountdown(6 * 3600 * 1000)).toBe('06:00:00');
    expect(S.formatCountdown(61 * 1000)).toBe('00:01:01');
  });

  test('a day or more carries the day count', () => {
    expect(S.formatCountdown(24 * 3600 * 1000)).toBe('1d 00:00:00');
    expect(S.formatCountdown(2 * 86400000 + 5 * 3600000 + 61000)).toBe('2d 05:01:01');
  });

  test('zero and nonsense read as a stopped clock, not as NaN on the page', () => {
    expect(S.formatCountdown(0)).toBe('00:00:00');
    expect(S.formatCountdown(-5000)).toBe('00:00:00');
    expect(S.formatCountdown(NaN)).toBe('00:00:00');
  });
});

describe('isPlayerAvailableForSlot', () => {
  const evening = player('Evening', hours(20, 23));

  test('slots inside the stated window', () => {
    expect(S.isPlayerAvailableForSlot(evening, 40)).toBe(true);  // 20:00
    expect(S.isPlayerAvailableForSlot(evening, 45)).toBe(true);  // 22:30
  });

  test('slots outside it', () => {
    expect(S.isPlayerAvailableForSlot(evening, 39)).toBe(false); // 19:30
    expect(S.isPlayerAvailableForSlot(evening, 0)).toBe(false);
  });

  test('the far endpoint is exclusive: "free until 23:00" does not include 23:00', () => {
    expect(S.isPlayerAvailableForSlot(evening, 46)).toBe(false); // 23:00-23:30
  });

  test('any overlap counts, so a fifteen-minute window still offers its slot', () => {
    expect(S.isPlayerAvailableForSlot(player('Brief', hours(20, 20.25)), 40)).toBe(true);
  });

  test('slot 0 is a real slot for the midnight player', () => {
    // Slot 0 is falsy, and this is the value most likely to be dropped by a
    // truthiness check somewhere downstream.
    expect(S.isPlayerAvailableForSlot(player('Midnight', hours(0, 2)), 0)).toBe(true);
  });

  test('a player who stated nothing is available for nothing', () => {
    expect(S.isPlayerAvailableForSlot(player('Silent', []), 20)).toBe(false);
    expect(S.availableSlotCount(player('Silent', []))).toBe(0);
  });

  test('availableSlotCount counts half hours', () => {
    expect(S.availableSlotCount(player('Evening', hours(20, 23)))).toBe(6);
    expect(S.availableSlotCount(player('AllDay', hours(0, 24)))).toBe(48);
  });
});

describe('isConflictingAssignment', () => {
  const evening = player('Evening', hours(20, 23));

  test('a slot outside the player availability is a conflict', () => {
    expect(S.isConflictingAssignment(evening, 10)).toBe(true);
    expect(S.isConflictingAssignment(evening, 41)).toBe(false);
  });

  test('an unscheduled player is not in conflict', () => {
    expect(S.isConflictingAssignment(evening, null)).toBe(false);
    expect(S.isConflictingAssignment(evening, undefined)).toBe(false);
  });

  test('slot 0 is checked, not skipped for being falsy', () => {
    expect(S.isConflictingAssignment(evening, 0)).toBe(true);
    expect(S.isConflictingAssignment(player('Midnight', hours(0, 2)), 0)).toBe(false);
  });
});

describe('autoAssign', () => {
  test('nobody shares a slot', () => {
    const roster = [
      player('A', hours(20, 21.5)),
      player('B', hours(20, 21.5)),
      player('C', hours(20, 21.5)),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    const slots = Object.values(assignments).filter(v => v !== null);
    expect(slots.length).toBe(3);
    expect(new Set(slots).size).toBe(3);
  });

  test('every assigned slot is one the player said they were free for', () => {
    const roster = [
      player('Night', hours(22, 24)),
      player('Morning', hours(6, 9)),
      player('AllDay', hours(0, 24)),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    roster.forEach(p => {
      expect(S.isPlayerAvailableForSlot(p, assignments[p.name])).toBe(true);
    });
  });

  test('the most constrained player is placed first, not the highest scoring one', () => {
    // Both want 20:00-20:30. Flexible could go anywhere in the day; Pinned has
    // exactly one slot in their life. Placing by points instead would hand the
    // slot to Flexible and leave Pinned off the schedule entirely.
    const roster = [
      player('Flexible', hours(0, 24), { speedupDays: 100 }),
      player('Pinned', hours(20, 20.5), { speedupDays: 1 }),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    expect(assignments.Pinned).toBe(40);
    expect(assignments.Flexible).not.toBe(40);
  });

  test('a player who is free for nothing gets no slot, and takes nobody else down', () => {
    const roster = [player('Silent', []), player('Evening', hours(20, 23))];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    expect(assignments.Silent).toBe(null);
    expect(assignments.Evening).toBe(40);
  });

  test('a bigger budget displaces a smaller one from a contested slot', () => {
    // Only one slot exists that either can take. The 40-day player should get
    // it; the 1-day player is the one who sits out.
    const roster = [
      player('Small', hours(20, 20.5), { speedupDays: 1 }),
      player('Large', hours(20, 20.5), { speedupDays: 40 }),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    expect(assignments.Large).toBe(40);
    expect(assignments.Small).toBe(null);
  });

  test('displacement cascades rather than dropping the displaced player', () => {
    // Small can also take 21:00, so displacing them from 20:00 should move them
    // there, not off the board.
    const roster = [
      player('Small', [{ start: 20, end: 20.5 }, { start: 21, end: 21.5 }], { speedupDays: 1 }),
      player('Large', hours(20, 20.5), { speedupDays: 40 }),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    expect(assignments.Large).toBe(40);
    expect(assignments.Small).toBe(42);
  });

  test('an empty slot is always preferred over displacing someone', () => {
    const roster = [
      player('Held', hours(20, 20.5), { speedupDays: 1 }),
      player('Late', [{ start: 20, end: 20.5 }, { start: 23, end: 23.5 }], { speedupDays: 40 }),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    expect(assignments.Held).toBe(40);
    expect(assignments.Late).toBe(46);
  });

  test('the same roster in a different order produces the same schedule', () => {
    const build = () => [
      player('Zoe', hours(20, 22), { speedupDays: 3 }),
      player('Adam', hours(20, 22), { speedupDays: 3 }),
      player('Mia', hours(19, 23), { speedupDays: 9 }),
    ];
    const forwards = S.autoAssign(build(), { config: CONFIG });
    const backwards = S.autoAssign(build().reverse(), { config: CONFIG });
    expect(backwards).toEqual(forwards);
  });

  test('general speedups change the priority order only when asked for', () => {
    // Trainer has more troop-training speedups; Generalist has more overall.
    // Only one slot is contested, so whoever is prioritized wins it.
    const build = () => [
      player('Trainer', hours(20, 20.5), { speedupDays: 10, generalSpeedupDays: 0 }),
      player('Generalist', hours(20, 20.5), { speedupDays: 5, generalSpeedupDays: 50 }),
    ];
    expect(S.autoAssign(build(), { config: CONFIG }).Trainer).toBe(40);
    expect(S.autoAssign(build(), { config: CONFIG, includeGeneral: true }).Generalist).toBe(40);
  });

  test('the roster it was handed comes back untouched', () => {
    const roster = [player('A', hours(20, 22))];
    const before = JSON.stringify(roster);
    S.autoAssign(roster, { config: CONFIG });
    expect(JSON.stringify(roster)).toBe(before);
  });

  test('a player named after an Object property is still schedulable', () => {
    const roster = [player('constructor', hours(20, 22)), player('toString', hours(20, 22))];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    expect(assignments['constructor']).toBe(40);
    expect(assignments['toString']).toBe(41);
  });

  test('a player named after an Object property can still displace someone', () => {
    // Kingshot names are whatever people typed, and the displacement pass keeps
    // a set of "who already failed to find a slot" — asked about a player named
    // constructor, a plain {} answers with Object's inherited constructor
    // function, which is truthy. That reads as "this player already gave up",
    // so the highest-scoring player on the board is skipped and left with no
    // slot at all. Only the displacement pass touches that map, which is why
    // the greedy test above cannot see it.
    const roster = [
      player('aaa', hours(20, 20.5), { speedupDays: 20 }),
      player('bbb', hours(21, 21.5), { speedupDays: 1 }),
      player('constructor', [{ start: 20, end: 20.5 }, { start: 21, end: 21.5 }], { speedupDays: 99 }),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG });
    expect(assignments['aaa']).toBe(40);
    expect(assignments['constructor']).toBe(42);
    expect(assignments['bbb']).toBe(null);
  });

  test('a full board schedules everyone it can and nobody twice', () => {
    const roster = [];
    for (let i = 0; i < 60; i++) {
      roster.push(player('P' + i, hours(0, 24), { speedupDays: i }));
    }
    const assignments = S.autoAssign(roster, { config: CONFIG });
    const taken = Object.values(assignments).filter(v => v !== null);
    expect(taken.length).toBe(48);              // every slot used
    expect(new Set(taken).size).toBe(48);       // and used once
    expect(Object.values(assignments).filter(v => v === null).length).toBe(12);
  });
});

// ---------------------------------------------------------------------
// Equivalence with the pre-refactor code
// ---------------------------------------------------------------------

// A fixed-seed generator, so a failure here is reproducible rather than a
// once-a-week mystery.
function lcg(seed) {
  let state = seed >>> 0;
  return function () {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function randomRoster(rand, size) {
  const TC = ['TC 30', 'TC 26', 'TC 24', 'TC 20', 'TC 17', 'TG-2', '', 'who knows'];
  const roster = [];
  for (let i = 0; i < size; i++) {
    const intervals = [];
    const windows = Math.floor(rand() * 3);
    for (let w = 0; w <= windows; w++) {
      const start = Math.floor(rand() * 48) / 2;
      const length = Math.floor(rand() * 8) / 2;
      if (length > 0) intervals.push({ start, end: Math.min(24, start + length) });
    }
    roster.push({
      name: 'P' + i,
      intervals,
      speedupDays: Math.floor(rand() * 40) / 2,
      generalSpeedupDays: Math.floor(rand() * 20) / 2,
      tcLevel: TC[Math.floor(rand() * TC.length)],
    });
  }
  return roster;
}

describe('freeWindowSlots', () => {
  test('18:00-24:00 is the last twelve slots of the day', () => {
    expect(S.freeWindowSlots(36, 48)).toEqual([36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47]);
  });

  test('a window that ends before it starts wraps through midnight', () => {
    expect(S.freeWindowSlots(44, 2)).toEqual([44, 45, 46, 47, 0, 1]);
  });

  test('a window ending at 24:00 is the same as one ending at 00:00', () => {
    expect(S.freeWindowSlots(46, 0)).toEqual(S.freeWindowSlots(46, 48));
  });

  test('a window that starts where it ends reserves nothing', () => {
    expect(S.freeWindowSlots(36, 36)).toEqual([]);
    expect(S.freeWindowSlots(0, 0)).toEqual([]);
  });

  test('00:00-24:00 reserves the whole day, not nothing', () => {
    expect(S.freeWindowSlots(0, 48).length).toBe(48);
  });

  test('a setting that is not a slot boundary reserves nothing rather than guessing', () => {
    expect(S.freeWindowSlots(-1, 48)).toEqual([]);
    expect(S.freeWindowSlots(36, 49)).toEqual([]);
    expect(S.freeWindowSlots(36.5, 48)).toEqual([]);
    expect(S.freeWindowSlots('36', 48)).toEqual([]);
    expect(S.freeWindowSlots(NaN, 48)).toEqual([]);
  });
});

describe('autoAssign with a free-appointment window', () => {
  const FREE = S.freeWindowSlots(36, 48);

  test('nobody is placed inside the window, even a player free all day', () => {
    const roster = [];
    for (let i = 0; i < 60; i++) roster.push(player('P' + i, hours(0, 24)));
    const assignments = S.autoAssign(roster, { config: CONFIG, blockedSlots: FREE });
    const used = Object.values(assignments).filter(v => v !== null);
    expect(used.length).toBe(36);
    expect(used.every(s => s < 36)).toBe(true);
  });

  test('a player free only inside the window is left for the free slots', () => {
    const roster = [player('Night', hours(20, 22)), player('Day', hours(10, 11))];
    const assignments = S.autoAssign(roster, { config: CONFIG, blockedSlots: FREE });
    expect(assignments.Night).toBe(null);
    expect(assignments.Day).toBe(20);
  });

  test('a player free across the boundary gets the part before it', () => {
    const assignments = S.autoAssign([player('Edge', hours(17, 20))], { config: CONFIG, blockedSlots: FREE });
    expect(assignments.Edge).toBe(34);
  });

  test('a high scorer cannot displace into the window either', () => {
    // Low holds the one bookable slot Big could take; Big is otherwise only
    // free inside the window, so Big displaces Low rather than taking 18:00.
    const roster = [
      player('Low', hours(17.5, 18), { speedupDays: 1 }),
      player('Big', hours(17.5, 20), { speedupDays: 40 }),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG, blockedSlots: FREE });
    expect(assignments.Big).toBe(35);
    expect(assignments.Low).toBe(null);
  });

  test('the window changes who is most constrained', () => {
    // Window 18:00-20:00. Wide said 17:30-20:00 (five slots) but only 17:30 is
    // bookable; Narrow said 17:30 or 20:00 (two slots), both bookable. Counted
    // before the window, Narrow goes first, takes 17:30 and strands Wide.
    const roster = [
      player('Narrow', [{ start: 17.5, end: 18 }, { start: 20, end: 20.5 }]),
      player('Wide', hours(17.5, 20)),
    ];
    const assignments = S.autoAssign(roster, { config: CONFIG, blockedSlots: S.freeWindowSlots(36, 40) });
    expect(assignments.Wide).toBe(35);
    expect(assignments.Narrow).toBe(40);
  });

  test('no window is the schedule it always was', () => {
    const roster = [player('A', hours(19, 21)), player('B', hours(0, 24)), player('C', hours(20, 20.5))];
    expect(S.autoAssign(roster, { config: CONFIG, blockedSlots: [] })).toEqual(S.autoAssign(roster, { config: CONFIG }));
  });
});

describe('equivalence with the pre-refactor scheduler', () => {
  test('200 generated rosters schedule identically', () => {
    const rand = lcg(20260811);
    for (let trial = 0; trial < 200; trial++) {
      const includeGeneral = trial % 2 === 0;
      const roster = randomRoster(rand, 1 + Math.floor(rand() * 60));

      const fresh = S.autoAssign(JSON.parse(JSON.stringify(roster)), { includeGeneral, config: CONFIG });
      const legacy = L.legacyAutoSchedule(JSON.parse(JSON.stringify(roster)), includeGeneral, CONFIG);

      expect(Object.assign({}, fresh)).toEqual(Object.assign({}, legacy));
    }
  });

  test('the points formula agrees on every tier', () => {
    const levels = ['TC 30', 'TC 29', 'TC 26', 'TC 25', 'TC 22', 'TC 21', 'TC 19', 'TC 18', 'TC 16',
      'TC 15', 'TC 13', 'TC 12', 'TC 11', 'TC 10', 'TC 7', 'TC 6', 'TC 4', 'TC 3', 'TC 1',
      'TG-1', 'T10', 'T9', 'T5', '', null, 'nonsense'];
    levels.forEach(level => {
      for (let days = 0; days <= 20; days += 2.5) {
        expect(S.estimatePoints(days, level, CONFIG))
          .toBe(L.legacyCalculatedPointsForPlayer(days, level, CONFIG));
      }
    });
  });
});
