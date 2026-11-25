/**
 * The rules of the board — the pure part of the scheduler.
 *
 * Everything here answers a question about the KvK Day-4 grid without touching
 * the DOM or the network: what did this player write in the availability box,
 * how many speedup days is "2d 6h", how many points is that worth at their town
 * center level, which 30-minute slots can they actually take, and who ends up
 * where when an organizer presses Auto-Schedule.
 *
 * It lives apart from app.js for two reasons:
 *
 *  1. It is the code that decides a real person's night. Auto-Schedule reorders
 *     an entire alliance in one click, and a parser that reads "22:00-02:00" as
 *     an empty availability quietly drops that player off the board rather than
 *     failing. Neither shows up as an error anywhere — only as a wrong schedule.
 *  2. app.js and submit.js each carried their OWN copy of the time parsers, so
 *     the dashboard and the submission form could disagree about what a player
 *     had said they were free. They now share this one.
 *
 * Pinned by scheduling.test.js (bun test scheduling.test.js), which includes an
 * equivalence test against a frozen copy of the original auto-scheduler.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KvkScheduling = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // A 24-hour day cut into 30-minute slots. Slot 0 is 00:00-00:30 UTC.
  var SLOTS_PER_DAY = 48;

  // Points-calculator defaults, matching the number inputs on the dashboard.
  var DEFAULT_POINTS_PER_TROOP = 60;   // T10 troop
  var DEFAULT_TRAIN_TIME = 152;        // seconds per troop, unbuffed
  var NOBLE_ADVISOR_PCT = 50;
  var KING_SKILL_PCT = 30;

  // -----------------------------------------------------------------
  // Time & speedup parsers
  //
  // These read what a player typed, which is whatever they felt like typing:
  // "8pm-11pm", "after 14:00", "2000-2300", "22:00 - 02:00 UTC", "1400之後".
  // -----------------------------------------------------------------

  // "8pm" / "8:30 pm" -> "20:00" / "20:30". Anything else is handed back
  // untouched for parseTimeString to deal with.
  function cleanAmPm(s) {
    s = s.toLowerCase().trim();
    var match = s.match(/^(\d{1,2})(:(\d{2}))?\s*(am|pm)$/);
    if (match) {
      var hrs = parseInt(match[1], 10);
      var mins = match[3] ? parseInt(match[3], 10) : 0;
      var isPm = match[4] === 'pm';

      if (isPm && hrs < 12) hrs += 12;
      if (!isPm && hrs === 12) hrs = 0;

      return pad2(hrs) + ':' + pad2(mins);
    }
    return s;
  }

  function pad2(n) {
    return n.toString().length >= 2 ? n.toString() : '0' + n.toString();
  }

  // A clock time as a fractional hour, or null if there is no time in it.
  function parseTimeString(s) {
    s = s.trim();
    if (!s) return null;

    if (s.indexOf(':') !== -1) {
      var cparts = s.split(':');
      var chrs = parseInt(cparts[0], 10) || 0;
      var cmins = cparts[1] ? parseInt(cparts[1], 10) || 0 : 0;
      var csecs = cparts[2] ? parseInt(cparts[2], 10) || 0 : 0;
      return chrs + cmins / 60 + csecs / 3600;
    }

    if (s.indexOf('.') !== -1) {
      var dparts = s.split('.');
      var dhrs = parseInt(dparts[0], 10) || 0;
      var dmins = dparts[1] ? parseInt(dparts[1], 10) || 0 : 0;
      return dhrs + dmins / 60;
    }

    var numVal = parseInt(s, 10);
    if (isNaN(numVal)) return null;

    // Military time: "2030" is 20:30, not hour 2030.
    if (s.length === 3 || s.length === 4) {
      return Math.floor(numVal / 100) + (numVal % 100) / 60;
    }

    return numVal;
  }

  /**
   * Everything a player said they were free for, as [start, end) hour intervals.
   *
   * A range that runs backwards ("22:00-02:00") is a night that crosses midnight
   * and becomes TWO intervals, because the grid is one UTC day: 22-24 and 0-2.
   * Folding it into a single interval instead would either lose the hours after
   * midnight or, read as 2->22, mark them available for the whole day they are
   * asleep.
   */
  function parseTimePreferences(timeStr) {
    if (!timeStr) return [];

    var normalized = timeStr
      .replace(/\[/g, '')
      .replace(/\]/g, '')
      .replace(/之後/g, ' after')
      .replace(/之前/g, ' before')
      // Whole words only. Unanchored, /or/ eats the "or" inside "before" and
      // turns "before 09:00" into "bef,e 09:00" — which is not a "before" any
      // more, so the player who asked for the morning off was read as a bare
      // 09:00 and scheduled for exactly the hour they said they could not make.
      // Same for /and/ in "standby".
      .replace(/\bor\b/gi, ',')
      .replace(/\band\b/gi, ',')
      .replace(/;/g, ',')
      .replace(/；/g, ',')
      .replace(/，/g, ',');

    var parts = normalized.split(',');
    var intervals = [];

    for (var i = 0; i < parts.length; i++) {
      var part = parts[i].trim();
      if (!part) continue;

      var saidAnytime = /anytime/i.test(part);
      part = part.replace(/utc/gi, '').replace(/anytime/gi, '').trim();
      if (!part) {
        // "anytime" on its own is a player saying yes to the whole day. Stripped
        // as noise and then dropped for being empty, it made the single most
        // flexible person on the roster unschedulable.
        if (saidAnytime) intervals.push({ start: 0, end: 24, raw: parts[i].trim() });
        continue;
      }

      // "after 14:00" / "> 14:00" — free from then until end of day.
      if (part.indexOf('after') !== -1 || part.indexOf('>') !== -1) {
        var afterMatch = part.match(/\d{1,2}([:.]\d{2})?(\d{2})?\s*(am|pm)?/i);
        if (afterMatch) {
          var afterStart = parseTimeString(cleanAmPm(afterMatch[0]));
          if (afterStart !== null) {
            intervals.push({ start: afterStart, end: 24, raw: part });
            continue;
          }
        }
      }

      // "before 09:00" / "< 09:00" — free from midnight until then.
      if (part.indexOf('before') !== -1 || part.indexOf('<') !== -1) {
        var beforeMatch = part.match(/\d{1,2}([:.]\d{2})?(\d{2})?\s*(am|pm)?/i);
        if (beforeMatch) {
          var beforeEnd = parseTimeString(cleanAmPm(beforeMatch[0]));
          if (beforeEnd !== null) {
            intervals.push({ start: 0, end: beforeEnd, raw: part });
            continue;
          }
        }
      }

      // A range: "20:00-23:00", "8pm to 11pm", "20~23".
      var rangeSep = part.match(/[-~–]|to/i);
      if (rangeSep) {
        var timeParts = part.split(rangeSep[0]);
        if (timeParts.length >= 2) {
          var start = parseTimeString(cleanAmPm(timeParts[0]));
          var end = parseTimeString(cleanAmPm(timeParts[1]));

          if (start !== null && end !== null) {
            // "20:00-00:00" means until the end of the day, not a zero-length
            // range that schedules nobody.
            if (end === 0 && start > 0) end = 24;

            if (start > end) {
              // Crosses midnight — see the note above.
              intervals.push({ start: start, end: 24, raw: part });
              intervals.push({ start: 0, end: end, raw: part });
            } else {
              intervals.push({ start: start, end: end, raw: part });
            }
            continue;
          }
        }
      }

      // A bare time ("2000") is read as that hour, one hour long.
      var singleTime = parseTimeString(cleanAmPm(part));
      if (singleTime !== null) {
        var singleEnd = singleTime + 1;
        if (singleEnd > 24) {
          intervals.push({ start: singleTime, end: 24, raw: part });
          intervals.push({ start: 0, end: singleEnd - 24, raw: part });
        } else {
          intervals.push({ start: singleTime, end: singleEnd, raw: part });
        }
      }
    }

    return intervals;
  }

  /**
   * A speedup total in days, from whatever the player wrote: "3 days", "72h",
   * "2d 6h", "5-7 days" (averaged to 6), "1,200 mins".
   *
   * A bare number is days, which is the convention the form asks for.
   */
  function parseSpeedupDays(str) {
    if (!str) return 0;
    str = String(str).toLowerCase().replace(/,/g, '');

    // "5-7 days" is a player estimating a range; take the middle of it.
    str = str.replace(/([0-9.]+)\s*[-~–]\s*([0-9.]+)/g, function (match, p1, p2) {
      return ((parseFloat(p1) + parseFloat(p2)) / 2).toString();
    });

    var regex = /([0-9.]+)\s*(days?|d|天|hours?|hrs?|h|小时|mins?|m|分钟)?/g;
    var totalDays = 0;
    var matchedAny = false;
    var match;

    while ((match = regex.exec(str)) !== null) {
      var num = parseFloat(match[1]);
      var unit = match[2];
      matchedAny = true;

      if (!unit) {
        totalDays += num;
      } else if (unit.charAt(0) === 'd' || unit === '天') {
        totalDays += num;
      } else if (unit.charAt(0) === 'h' || unit === '小时') {
        totalDays += num / 24;
      } else if (unit.charAt(0) === 'm' || unit === '分钟') {
        totalDays += num / 1440;
      }
    }

    return matchedAny ? totalDays : 0;
  }

  // -----------------------------------------------------------------
  // Points
  // -----------------------------------------------------------------

  /**
   * Points per troop trained, from the player's town center level.
   *
   * The level arrives as free text ("TC 30", "T10", "TG-3", "26"), so this is a
   * cascade of substring tests and ORDER IS LOAD-BEARING: "TC 30" must be caught
   * by the T10 test before the T3 test sees the "3" in it. Anything unrecognized
   * falls through to the configured default rather than to zero — a player whose
   * level nobody can parse still has speedups to spend.
   */
  function pointsPerTroopForTc(tcLevel, defaultPointsPerTroop) {
    var fallback = defaultPointsPerTroop === undefined || defaultPointsPerTroop === null
      ? DEFAULT_POINTS_PER_TROOP
      : defaultPointsPerTroop;

    if (!tcLevel) return fallback;
    var str = String(tcLevel).toUpperCase();

    // Any True-Gold level is TC 30+ and trains T10.
    if (has(str, ['TG', 'TRUE'])) return fallback;
    if (has(str, ['T10', '30'])) return fallback;
    if (has(str, ['T9', '29', '26', '27', '28'])) return 45;
    if (has(str, ['T8', '22', '23', '24', '25'])) return 35;
    if (has(str, ['T7', '19', '20', '21'])) return 25;
    if (has(str, ['T6', '16', '17', '18'])) return 18;
    if (has(str, ['T5', '13', '14', '15'])) return 12;
    if (has(str, ['T4', '11', '12'])) return 8;
    if (has(str, ['T3', '7', '8', '9', '10'])) return 5;
    if (has(str, ['T2', '4', '5', '6'])) return 3;
    if (has(str, ['T1', '1', '2', '3'])) return 3;

    return fallback;
  }

  function has(str, needles) {
    for (var i = 0; i < needles.length; i++) {
      if (str.indexOf(needles[i]) !== -1) return true;
    }
    return false;
  }

  // The points-calculator settings, with the dashboard's defaults filled in for
  // anything the caller left out.
  function normalizeConfig(config) {
    var c = config || {};
    return {
      baseSpeedupPct: numberOr(c.baseSpeedupPct, 0),
      nobleAdvisor: !!c.nobleAdvisor,
      kingSkill: !!c.kingSkill,
      baseTrainTimeSeconds: numberOr(c.baseTrainTimeSeconds, DEFAULT_TRAIN_TIME),
      pointsPerTroop: numberOr(c.pointsPerTroop, DEFAULT_POINTS_PER_TROOP)
    };
  }

  function numberOr(value, fallback) {
    var n = typeof value === 'number' ? value : parseFloat(value);
    return isNaN(n) || !n ? fallback : n;
  }

  /**
   * Estimated Combat Day points from a speedup budget.
   *
   * Speedup days become training seconds; training seconds divided by the
   * buffed per-troop time give troops; troops times the tier's value give
   * points. The buffs are additive percentages off the base training time.
   */
  function estimatePoints(speedupDays, tcLevel, config) {
    if (!speedupDays || speedupDays <= 0) return 0;

    var c = normalizeConfig(config);
    var totalSpeedup = c.baseSpeedupPct
      + (c.nobleAdvisor ? NOBLE_ADVISOR_PCT : 0)
      + (c.kingSkill ? KING_SKILL_PCT : 0);

    var trainingTime = c.baseTrainTimeSeconds / (1 + totalSpeedup / 100);
    var troops = (speedupDays * 86400) / trainingTime;
    return troops * pointsPerTroopForTc(tcLevel, c.pointsPerTroop);
  }

  /**
   * Speedup days a player can spend on troops.
   *
   * includeGeneral=false (the default priority metric) counts troop-training
   * speedups only, because that is what the player is guaranteed to burn on
   * Combat Day; general speedups can go anywhere.
   */
  function trainingDays(player, includeGeneral) {
    var training = (player && player.speedupDays) || 0;
    var general = (player && player.generalSpeedupDays) || 0;
    return includeGeneral ? training + general : training;
  }

  function playerPoints(player, includeGeneral, config) {
    return estimatePoints(trainingDays(player, includeGeneral), player && player.tcLevel, config);
  }

  function formatPoints(val) {
    if (val >= 1000000) return (val / 1000000).toFixed(2) + 'M';
    if (val >= 1000) return (val / 1000).toFixed(1) + 'K';
    return Math.round(val).toString();
  }

  // -----------------------------------------------------------------
  // Slots
  // -----------------------------------------------------------------

  // Slot 41 -> "20:30 - 21:00 UTC".
  function slotTimeRange(s) {
    var startHrs = Math.floor(s / 2);
    var startMins = (s % 2) * 30;
    var endHrs = Math.floor((s + 1) / 2);
    var endMins = ((s + 1) % 2) * 30;
    return pad2(startHrs) + ':' + pad2(startMins) + ' - ' + pad2(endHrs) + ':' + pad2(endMins) + ' UTC';
  }

  // -----------------------------------------------------------------
  // Combat Day
  // -----------------------------------------------------------------

  /*
   * KvK Day 4 is always a Thursday, so the grid is a Thursday in UTC and only
   * a Thursday. That matters because the dashboard has a live clock: a red
   * line crawling across the 24 hours and a follower panel counting the
   * current player down. On a Tuesday afternoon both of those point at a
   * Combat Day that is not happening — the line sits over somebody's slot and
   * the panel says they are "currently active" when they are asleep and the
   * event is two days away. The clock is only telling the truth on Thursday,
   * so that is the only day it is shown (Wes, 2026-08-12).
   */
  var COMBAT_DAY_UTC = 4; // Date#getUTCDay(): Sunday is 0, so Thursday is 4.

  function isCombatDay(now) {
    return now.getUTCDay() === COMBAT_DAY_UTC;
  }

  // Milliseconds until the next Thursday 00:00 UTC, or 0 while it is Thursday.
  function msUntilCombatDay(now) {
    if (isCombatDay(now)) return 0;
    var daysAhead = (COMBAT_DAY_UTC - now.getUTCDay() + 7) % 7;
    // Date.UTC normalizes a day-of-month past the end of the month for us.
    var start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysAhead);
    return start - now.getTime();
  }

  // 190861000 -> "2d 05:01:01"; under a day, the "0d " is dropped.
  function formatCountdown(ms) {
    if (!(ms > 0)) return '00:00:00';
    var totalSecs = Math.floor(ms / 1000);
    var days = Math.floor(totalSecs / 86400);
    var clock = pad2(Math.floor((totalSecs % 86400) / 3600)) + ':' +
                pad2(Math.floor((totalSecs % 3600) / 60)) + ':' +
                pad2(totalSecs % 60);
    return days > 0 ? days + 'd ' + clock : clock;
  }

  /**
   * Can this player take this slot?
   *
   * True if any stated interval OVERLAPS the slot at all, not if it contains it
   * — a player free 20:00-20:15 is offered the 20:00 slot. Endpoints touching is
   * not an overlap, so "free until 21:00" does not make the 21:00-21:30 slot
   * available.
   */
  function isPlayerAvailableForSlot(player, slotIndex) {
    var intervals = (player && player.intervals) || [];
    var slotStart = slotIndex / 2;
    var slotEnd = (slotIndex + 1) / 2;

    for (var i = 0; i < intervals.length; i++) {
      if (intervals[i].start < slotEnd && intervals[i].end > slotStart) return true;
    }
    return false;
  }

  function availableSlotCount(player) {
    var count = 0;
    for (var s = 0; s < SLOTS_PER_DAY; s++) {
      if (isPlayerAvailableForSlot(player, s)) count++;
    }
    return count;
  }

  /**
   * A slot assignment is a conflict when the player is not actually free for the
   * slot they hold — an organizer dragged them somewhere outside their stated
   * availability, or they edited their availability after being scheduled.
   */
  function isConflictingAssignment(player, slotIndex) {
    if (slotIndex === null || slotIndex === undefined) return false;
    return !isPlayerAvailableForSlot(player, slotIndex);
  }

  /**
   * The free-appointment window: the slots Auto-Schedule leaves empty so they
   * stay open for anyone who turns up on the day without a booking.
   *
   * Taken as two slot BOUNDARIES, 0..48 (18:00 is 36, the end of the day is
   * 48), and read as [start, end). An end before the start wraps through
   * midnight, so 22:00-02:00 is the last four slots and the first four. Equal
   * ends reserve nothing. Anything that is not a whole boundary in range also
   * reserves nothing — a broken setting must not silently empty the board.
   */
  function freeWindowSlots(startBoundary, endBoundary) {
    var start = startBoundary;
    var end = endBoundary;
    if (!isBoundary(start) || !isBoundary(end)) return [];
    var length = (end - start + SLOTS_PER_DAY) % SLOTS_PER_DAY;
    // 00:00-24:00 is the whole day, not nothing.
    if (length === 0 && start !== end) length = SLOTS_PER_DAY;
    var slots = [];
    for (var i = 0; i < length; i++) slots.push((start + i) % SLOTS_PER_DAY);
    return slots;
  }

  function isBoundary(n) {
    return Math.floor(n) === n && n >= 0 && n <= SLOTS_PER_DAY;
  }

  /**
   * Auto-Schedule: every player into their own 30-minute slot.
   *
   * Three passes, and each exists because of a way the previous one loses:
   *
   *  1. Most-constrained-first. Players are sorted by how FEW slots they can
   *     take, so the player free for one half hour is placed before the player
   *     free all day. Sorting by points instead strands the constrained player.
   *     A player free for nothing at all sorts last (999), not first.
   *  2. Greedy fill: earliest free slot each player can take.
   *  3. Displacement: whoever is left over takes the slot of the LOWEST-scoring
   *     occupant they can outscore, and that occupant re-enters the queue. A
   *     player who fails to find anyone to displace is remembered as failed, so
   *     the queue cannot cycle forever.
   *
   * The ">" in that last pass is load-bearing for TERMINATION, not just fairness:
   * relaxed to ">=", two players with equal points contending for one slot evict
   * each other forever and the organizer's tab locks up. mutation_sweep.py makes
   * that mutation and requires the suite to time out.
   *
   * options.blockedSlots is a list of slot indexes nobody is placed in — the
   * free-appointment window. A player is treated as if they had never said
   * they were free for those slots, so they also count toward nobody's "how
   * constrained am I" and a player free ONLY inside the window is left
   * unscheduled, to take a free slot on the day.
   *
   * Returns a plain { playerName: slotIndex | null } map, and never mutates the
   * players it was given.
   */
  function autoAssign(players, options) {
    var opts = options || {};
    var includeGeneral = !!opts.includeGeneral;
    var config = opts.config;
    var roster = (players || []).slice();

    var blocked = new Array(SLOTS_PER_DAY);
    for (var b = 0; b < SLOTS_PER_DAY; b++) blocked[b] = false;
    (opts.blockedSlots || []).forEach(function (slot) { blocked[slot] = true; });

    function canTake(player, slot) {
      return !blocked[slot] && isPlayerAvailableForSlot(player, slot);
    }

    function pointsOf(player) {
      return playerPoints(player, includeGeneral, config);
    }

    // Player names are whatever people called themselves in game, and a plain
    // {} answers to 'constructor' and 'toString' with something inherited and
    // truthy — which would read as "that player is already scheduled". These
    // maps have no prototype, so only what we put in them is in them.
    // 1. Fewest available slots first; ties broken by points, then by name so
    //    the same roster always produces the same schedule.
    var counts = Object.create(null);
    roster.forEach(function (player) {
      var count = 0;
      for (var s = 0; s < SLOTS_PER_DAY; s++) {
        if (canTake(player, s)) count++;
      }
      counts[player.name] = count;
    });

    var sortedPlayers = roster.slice().sort(function (a, b) {
      var countA = counts[a.name] === 0 ? 999 : counts[a.name];
      var countB = counts[b.name] === 0 ? 999 : counts[b.name];
      if (countA !== countB) return countA - countB;

      var ptsA = pointsOf(a);
      var ptsB = pointsOf(b);
      if (ptsB !== ptsA) return ptsB - ptsA;

      return a.name.localeCompare(b.name);
    });

    // 2. Greedy assignment, one player per slot.
    var slotOccupied = new Array(SLOTS_PER_DAY);
    for (var i = 0; i < SLOTS_PER_DAY; i++) slotOccupied[i] = false;

    var assignments = Object.create(null);
    sortedPlayers.forEach(function (player) {
      var chosenSlot = null;
      for (var s = 0; s < SLOTS_PER_DAY; s++) {
        if (canTake(player, s) && !slotOccupied[s]) {
          chosenSlot = s;
          break;
        }
      }
      assignments[player.name] = chosenSlot;
      if (chosenSlot !== null) slotOccupied[chosenSlot] = true;
    });

    // 3. Displacement pass for whoever is still unscheduled, highest points
    //    first — they have the most to lose by sitting out.
    var queue = roster.filter(function (player) {
      return assignments[player.name] === null || assignments[player.name] === undefined;
    });
    queue.sort(function (a, b) { return pointsOf(b) - pointsOf(a); });

    var failedToDisplace = Object.create(null);

    while (queue.length > 0) {
      var u = queue.shift();
      if (failedToDisplace[u.name]) continue;

      var uPoints = pointsOf(u);
      var bestSlot = -1;
      var lowestPoints = Infinity;
      var occupantToDisplace = null;

      for (var slot = 0; slot < SLOTS_PER_DAY; slot++) {
        if (!canTake(u, slot)) continue;

        var occupantName = null;
        for (var name in assignments) {
          if (assignments[name] === slot) {
            occupantName = name;
            break;
          }
        }

        if (!occupantName) {
          // An empty slot beats any displacement — nobody loses their time.
          bestSlot = slot;
          lowestPoints = -1;
          occupantToDisplace = null;
          break;
        }

        var occupant = findByName(roster, occupantName);
        if (!occupant) continue;

        var occupantPoints = pointsOf(occupant);
        // Only ever displace DOWNWARD, and pick the cheapest such swap.
        if (uPoints > occupantPoints && occupantPoints < lowestPoints) {
          lowestPoints = occupantPoints;
          bestSlot = slot;
          occupantToDisplace = occupant;
        }
      }

      if (bestSlot !== -1) {
        if (occupantToDisplace) {
          assignments[occupantToDisplace.name] = null;
          queue.push(occupantToDisplace);
        }
        assignments[u.name] = bestSlot;
        queue.sort(function (a, b) { return pointsOf(b) - pointsOf(a); });
      } else {
        failedToDisplace[u.name] = true;
      }
    }

    return assignments;
  }

  function findByName(roster, name) {
    for (var i = 0; i < roster.length; i++) {
      if (roster[i].name === name) return roster[i];
    }
    return null;
  }

  return {
    SLOTS_PER_DAY: SLOTS_PER_DAY,
    cleanAmPm: cleanAmPm,
    parseTimeString: parseTimeString,
    parseTimePreferences: parseTimePreferences,
    parseSpeedupDays: parseSpeedupDays,
    pointsPerTroopForTc: pointsPerTroopForTc,
    estimatePoints: estimatePoints,
    trainingDays: trainingDays,
    playerPoints: playerPoints,
    formatPoints: formatPoints,
    slotTimeRange: slotTimeRange,
    COMBAT_DAY_UTC: COMBAT_DAY_UTC,
    isCombatDay: isCombatDay,
    msUntilCombatDay: msUntilCombatDay,
    formatCountdown: formatCountdown,
    isPlayerAvailableForSlot: isPlayerAvailableForSlot,
    availableSlotCount: availableSlotCount,
    isConflictingAssignment: isConflictingAssignment,
    freeWindowSlots: freeWindowSlots,
    autoAssign: autoAssign
  };
});
