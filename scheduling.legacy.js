/**
 * The ORIGINAL scheduling logic, frozen — a test fixture, not shipped code.
 *
 * scheduling.js was lifted out of app.js so it could be tested; this is what it
 * was lifted FROM, copied out of app.js at commit 7a76d36 before the move. The
 * only edits are the ones that make it callable off the page: the DOM reads
 * become an explicit config object, and the confirm()/undo/save lines that
 * wrapped runAutoScheduler are gone. The algorithm itself is untouched, right
 * down to the 999 sentinel and the order of the substring tests.
 *
 * scheduling.test.js runs both over the same rosters and demands identical
 * output, which is what makes "this refactor changed nothing" a checked claim
 * rather than a hopeful one. It is NOT in the Dockerfile and must never be:
 * nothing in the app loads it.
 */

function legacyPointsPerTroopForTc(tcLevel, pointsPerTroopSetting) {
  if (!tcLevel) {
    return pointsPerTroopSetting;
  }
  const str = tcLevel.toUpperCase();

  if (str.includes('TG') || str.includes('TRUE')) {
    return pointsPerTroopSetting;
  }
  if (str.includes('T10') || str.includes('30')) {
    return pointsPerTroopSetting;
  }
  if (str.includes('T9') || str.includes('29') || str.includes('26') || str.includes('27') || str.includes('28')) {
    return 45;
  }
  if (str.includes('T8') || str.includes('22') || str.includes('23') || str.includes('24') || str.includes('25')) {
    return 35;
  }
  if (str.includes('T7') || str.includes('19') || str.includes('20') || str.includes('21')) {
    return 25;
  }
  if (str.includes('T6') || str.includes('16') || str.includes('17') || str.includes('18')) {
    return 18;
  }
  if (str.includes('T5') || str.includes('13') || str.includes('14') || str.includes('15')) {
    return 12;
  }
  if (str.includes('T4') || str.includes('11') || str.includes('12')) {
    return 8;
  }
  if (str.includes('T3') || str.includes('7') || str.includes('8') || str.includes('9') || str.includes('10')) {
    return 5;
  }
  if (str.includes('T2') || str.includes('4') || str.includes('5') || str.includes('6')) {
    return 3;
  }
  if (str.includes('T1') || str.includes('1') || str.includes('2') || str.includes('3')) {
    return 3;
  }

  return pointsPerTroopSetting;
}

function legacyCalculatedPointsForPlayer(speedupDays, tcLevel, cfg) {
  if (!speedupDays || speedupDays <= 0) return 0;

  const baseSpeedup = parseFloat(cfg.baseSpeedupPct) || 0;
  const nobleAdvisor = cfg.nobleAdvisor ? 50 : 0;
  const kingSkill = cfg.kingSkill ? 30 : 0;
  const totalSpeedup = baseSpeedup + nobleAdvisor + kingSkill;

  const baseTime = parseFloat(cfg.baseTrainTimeSeconds) || 152;
  const pointsPerTroop = legacyPointsPerTroopForTc(tcLevel, parseFloat(cfg.pointsPerTroop) || 60);

  const trainingTime = baseTime / (1 + totalSpeedup / 100);
  const troops = (speedupDays * 86400) / trainingTime;
  return troops * pointsPerTroop;
}

function legacyPlayerTrainingDays(player, includeGeneral) {
  const training = player.speedupDays || 0;
  const general = player.generalSpeedupDays || 0;
  return includeGeneral ? training + general : training;
}

function legacyPlayerPoints(player, includeGeneral, cfg) {
  return legacyCalculatedPointsForPlayer(legacyPlayerTrainingDays(player, includeGeneral), player.tcLevel, cfg);
}

function legacyIsPlayerAvailableForSlot(player, slotIndex) {
  const slotStart = slotIndex / 2;
  const slotEnd = (slotIndex + 1) / 2;

  return player.intervals.some(interval => {
    return interval.start < slotEnd && interval.end > slotStart;
  });
}

function legacyAutoSchedule(playersData, factorGeneralSpeedups, cfg) {
  const getPlayerPoints = (p, inc) => legacyPlayerPoints(p, inc, cfg);
  const isPlayerAvailableForSlot = legacyIsPlayerAvailableForSlot;

  playersData.forEach(player => {
    let count = 0;
    for (let s = 0; s < 48; s++) {
      if (isPlayerAvailableForSlot(player, s)) {
        count++;
      }
    }
    player.availableSlotsCount = count;
  });

  const sortedPlayers = [...playersData].sort((a, b) => {
    const countA = a.availableSlotsCount === 0 ? 999 : a.availableSlotsCount;
    const countB = b.availableSlotsCount === 0 ? 999 : b.availableSlotsCount;

    if (countA !== countB) {
      return countA - countB;
    }

    const ptsA = getPlayerPoints(a, factorGeneralSpeedups);
    const ptsB = getPlayerPoints(b, factorGeneralSpeedups);
    if (ptsB !== ptsA) {
      return ptsB - ptsA;
    }

    return a.name.localeCompare(b.name);
  });

  const slotOccupied = new Array(48).fill(false);
  const newAssignments = {};

  sortedPlayers.forEach(player => {
    const candidateSlots = [];
    for (let s = 0; s < 48; s++) {
      if (isPlayerAvailableForSlot(player, s) && !slotOccupied[s]) {
        candidateSlots.push(s);
      }
    }

    if (candidateSlots.length > 0) {
      const chosenSlot = candidateSlots[0];
      newAssignments[player.name] = chosenSlot;
      slotOccupied[chosenSlot] = true;
    } else {
      newAssignments[player.name] = null;
    }
  });

  let unscheduledQueue = [];
  playersData.forEach(player => {
    if (newAssignments[player.name] === null || newAssignments[player.name] === undefined) {
      unscheduledQueue.push(player);
    }
  });

  unscheduledQueue.sort((a, b) => {
    const ptsA = getPlayerPoints(a, factorGeneralSpeedups);
    const ptsB = getPlayerPoints(b, factorGeneralSpeedups);
    return ptsB - ptsA;
  });

  const failedToDisplace = new Set();

  while (unscheduledQueue.length > 0) {
    const u = unscheduledQueue.shift();
    if (failedToDisplace.has(u.name)) {
      continue;
    }

    const uPoints = getPlayerPoints(u, factorGeneralSpeedups);
    let bestSlot = -1;
    let lowestPoints = Infinity;
    let occupantToDisplace = null;

    for (let s = 0; s < 48; s++) {
      if (isPlayerAvailableForSlot(u, s)) {
        let currentOccupantName = null;
        for (let name in newAssignments) {
          if (newAssignments[name] === s) {
            currentOccupantName = name;
            break;
          }
        }

        if (!currentOccupantName) {
          bestSlot = s;
          lowestPoints = -1;
          occupantToDisplace = null;
          break;
        } else {
          const occupant = playersData.find(p => p.name === currentOccupantName);
          if (occupant) {
            const occupantPoints = getPlayerPoints(occupant, factorGeneralSpeedups);
            if (uPoints > occupantPoints) {
              if (occupantPoints < lowestPoints) {
                lowestPoints = occupantPoints;
                bestSlot = s;
                occupantToDisplace = occupant;
              }
            }
          }
        }
      }
    }

    if (bestSlot !== -1) {
      if (occupantToDisplace) {
        newAssignments[occupantToDisplace.name] = null;
        unscheduledQueue.push(occupantToDisplace);
      }
      newAssignments[u.name] = bestSlot;

      unscheduledQueue.sort((a, b) => {
        const ptsA = getPlayerPoints(a, factorGeneralSpeedups);
        const ptsB = getPlayerPoints(b, factorGeneralSpeedups);
        return ptsB - ptsA;
      });
    } else {
      failedToDisplace.add(u.name);
    }
  }

  return newAssignments;
}

module.exports = {
  legacyPointsPerTroopForTc,
  legacyCalculatedPointsForPlayer,
  legacyPlayerPoints,
  legacyIsPlayerAvailableForSlot,
  legacyAutoSchedule,
};
