const apiBase = window.location.pathname.startsWith('/kvk_planner') ? '/kvk_planner' : '';

// avatars.js — the placeholder silhouette and the missing-avatar fallback.
// Loaded as a plain script before this one, so it is on window by now.
const Avatars = window.KvkAvatars;

// i18n-dom.js — the chosen language and the strings in it. Also a plain script
// loaded before this one. Every player-visible string on this page goes through
// t(), including the ones built in JS: this portal is the only page a
// non-English-speaking player ever has to read, so a sentence left hardcoded
// here is one they cannot act on.
const I18nDom = window.KvkI18nDom;
const t = (key, params) => I18nDom.t(key, params);

// Any clock time, player ID or count dropped into a translated sentence goes
// through this first. In Arabic the page is dir="rtl", and the bidi algorithm
// reorders a run like "15:00 - 15:30" into "15:30 - 15:30"'s mirror — the
// player is shown their slot running backwards, beautifully typeset, with
// nothing to catch. See isolate() in i18n.js.
const iso = (value) => KvkI18n.isolate(value);

// Pick a language and draw the page in it BEFORE anything else runs. This is
// synchronous — everything it consults (a stored choice, ?lang=, the browser's
// own languages) is already in the browser — so a non-English reader never sees
// a frame of English.
I18nDom.init();

// The confirm screen is built in JS, so re-applying the markup's data-i18n
// attributes does not touch it. Keeping the last payload lets a language change
// redraw the one screen that matters most to a player who cannot read English.
let lastConfirmData = null;

I18nDom.onChange(() => {
  if (lastConfirmData) renderConfirmView(lastConfirmData);
  updateSelectionSummary();
  // The timezone prompt is written by JS from whichever of its two states the
  // player last saw; both are rebuilt from userTimeZone, so this is safe to run
  // at any point in the flow.
  if (typeof refreshTimezonePrompt === 'function') refreshTimezonePrompt();
});

// DOM Elements
const stepIndicator = document.getElementById('indicator-progress');
const stepDots = document.querySelectorAll('.step-dot');
const stepContents = document.querySelectorAll('.step-content');

// Step 1
const playerIdInput = document.getElementById('player-id-input');
const btnFetchDetails = document.getElementById('btn-fetch-details');
const fetchSpinner = document.getElementById('fetch-spinner');
const step1Error = document.getElementById('step1-error');

// Step 2
const charName = document.getElementById('char-name');
let playerAlliance = 'GBM';
const charAlliance = document.getElementById('char-alliance');
const charAllianceCustom = document.getElementById('char-alliance-custom');
const charTc = document.getElementById('char-tc');
const charSpeedups = document.getElementById('char-speedups');
const charGeneralSpeedups = document.getElementById('char-general-speedups');
const btnConfirmDetails = document.getElementById('btn-confirm-details');
const btnBackTo1 = document.getElementById('btn-back-to-1');


// Step 3
const currentLocalClock = document.getElementById('current-local-clock');
const timezonePromptText = document.getElementById('timezone-prompt-text');
const btnTimezoneYes = document.getElementById('btn-timezone-yes');
const btnTimezoneNo = document.getElementById('btn-timezone-no');
const timezoneManualSelection = document.getElementById('timezone-manual-selection');
const timezoneSelector = document.getElementById('timezone-selector');
const btnConfirmTimezoneManual = document.getElementById('btn-confirm-timezone-manual');
const btnBackTo2 = document.getElementById('btn-back-to-2');

// Step 4
const hourGridContainer = document.getElementById('hour-grid-container');
const charEmail = document.getElementById('char-email');
const charJoinRedeemer = document.getElementById('char-join-redeemer');
const selectedCountBadge = document.getElementById('selected-count-badge');
const btnSubmitAvailability = document.getElementById('btn-submit-availability');
const submitSpinner = document.getElementById('submit-spinner');
const btnBackTo3 = document.getElementById('btn-back-to-3');

// Success Screen
const successPlayerId = document.getElementById('success-player-id');
const successName = document.getElementById('success-name');
const successAlliance = document.getElementById('success-alliance');
const successTc = document.getElementById('success-tc');
const successHours = document.getElementById('success-hours');
const btnSubmitAnother = document.getElementById('btn-submit-another');

// Portal State
let currentStep = 1;
let playerId = '';
let playerDetails = null;
let userTimeZone = '';
let clockInterval = null;
let selectedLocalHours = new Set();

// Common Timezones List
// Dynamic Timezones Helper
function getAllTimeZones() {
  try {
    const timeZones = Intl.supportedValuesOf('timeZone');
    const list = timeZones.map(tz => {
      let offsetLabel = 'GMT+00:00';
      try {
        const formatter = new Intl.DateTimeFormat('en-US', {
          timeZone: tz,
          timeZoneName: 'longOffset'
        });
        const parts = formatter.formatToParts(new Date());
        const offsetPart = parts.find(p => p.type === 'timeZoneName');
        if (offsetPart) {
          offsetLabel = offsetPart.value;
        }
      } catch (e) {
        // Offset detection fallback
      }
      return {
        value: tz,
        label: `${tz} (${offsetLabel})`
      };
    });
    list.sort((a, b) => a.value.localeCompare(b.value));
    return list;
  } catch (e) {
    return [
      { value: 'UTC', label: 'UTC (GMT+00:00)' },
      { value: 'America/New_York', label: 'America/New_York (GMT-05:00)' },
      { value: 'America/Chicago', label: 'America/Chicago (GMT-06:00)' },
      { value: 'America/Denver', label: 'America/Denver (GMT-07:00)' },
      { value: 'America/Los_Angeles', label: 'America/Los_Angeles (GMT-08:00)' },
      { value: 'Europe/London', label: 'Europe/London (GMT+00:00)' },
      { value: 'Europe/Berlin', label: 'Europe/Berlin (GMT+01:00)' },
      { value: 'Asia/Singapore', label: 'Asia/Singapore (GMT+08:00)' },
      { value: 'Asia/Tokyo', label: 'Asia/Tokyo (GMT+09:00)' }
    ];
  }
}

// Helper: Get Timezone offset in decimal hours
function getTimeZoneOffset(timeZone) {
  try {
    const date = new Date();
    const tzString = date.toLocaleString('en-US', { timeZone });
    const localDate = new Date(tzString);
    const utcDate = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
    return (localDate - utcDate) / (60 * 60 * 1000);
  } catch (e) {
    console.error('Error calculating timezone offset:', e);
    return 0;
  }
}

// Helper: Get local time format HH:MM
function getLocalTimeString(timeZone) {
  try {
    return new Date().toLocaleTimeString('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  } catch (e) {
    return '00:00';
  }
}

// Navigation controller
function setStep(step) {
  currentStep = step;
  const ind = document.querySelector('.step-indicator');
  if (ind) ind.style.display = '';

  // Update indicators
  const progressPercent = ((step - 1) / 3) * 100;
  stepIndicator.style.width = `${progressPercent}%`;

  stepDots.forEach((dot, idx) => {
    const dotStep = idx + 1;
    dot.classList.remove('active', 'completed');
    if (dotStep === step) {
      dot.classList.add('active');
    } else if (dotStep < step) {
      dot.classList.add('completed');
    }
  });

  // Update content visibility
  stepContents.forEach(content => {
    content.classList.remove('active');
  });
  
  const targetContent = document.getElementById(`step-${step}-content`);
  if (targetContent) {
    targetContent.classList.add('active');
  } else if (step === 5) {
    document.getElementById('success-screen-content').classList.add('active');
  }
}

// Clock updates
function startClock(timeZone) {
  if (clockInterval) clearInterval(clockInterval);
  currentLocalClock.textContent = getLocalTimeString(timeZone);
  clockInterval = setInterval(() => {
    currentLocalClock.textContent = getLocalTimeString(timeZone);
  }, 10000);
}

btnFetchDetails.addEventListener('click', async () => {
  playerId = playerIdInput.value.trim();
  if (!playerId) {
    showError(step1Error, t('error.enterPlayerId'));
    return;
  }
  
  hideError(step1Error);
  btnFetchDetails.disabled = true;
  fetchSpinner.style.display = 'inline-block';

  try {
    const res = await fetch(apiBase + `/api/kingshot-player?playerId=${playerId}`);
    if (!res.ok) throw new Error('API request failed');
    playerDetails = await res.json();
    if (!playerDetails.found) {
      // Only say the ID is wrong when the game server actually said so. When it
      // is simply unreachable we have learned nothing about this player, and
      // telling a real player their ID is invalid sends them away for good.
      if (playerDetails.lookupStatus === 'missing') {
        const kingdom = playerDetails.kingdomId || 1522;
        showError(step1Error, t('error.notFound', { id: iso(playerId), kingdom: iso(kingdom) }));
      } else {
        showError(step1Error, t('error.gameServerDown'));
      }
      return;
    }

    // Remember this player ID in the browser to pre-populate on the next visit
    try { localStorage.setItem('kvk_last_player_id', playerId); } catch (e) {}

    // Check if they already have a portal submission
    const subRes = await fetch(apiBase + `/api/submissions?playerId=${playerId}`);
    let existingSub = {};
    if (subRes.ok) {
      existingSub = await subRes.json();
    }

    // Pre-populate fields (prioritizing existing portal submission details)
    charName.value = existingSub.name || playerDetails.name || '';
    
    // Normalize alliance to match option values: GBM, BFF, TSR, KNR, OTHER
    const rawAlliance = existingSub.alliance || playerDetails.alliance || 'GBM';
    let normalizedAlliance = 'OTHER';
    const lowerAlliance = rawAlliance.toLowerCase().trim();
    if (lowerAlliance.includes('gbm')) {
      normalizedAlliance = 'GBM';
    } else if (lowerAlliance.includes('bpm') || lowerAlliance.includes('bff')) {
      normalizedAlliance = 'BFF';
    } else if (lowerAlliance.includes('tsl') || lowerAlliance.includes('tsr')) {
      normalizedAlliance = 'TSR';
    } else if (lowerAlliance.includes('knr')) {
      normalizedAlliance = 'KNR';
    }
    playerAlliance = normalizedAlliance;

    // Prefill the alliance selector (and custom tag input when it's an unknown tag)
    if (charAlliance) {
      charAlliance.value = normalizedAlliance;
      if (charAllianceCustom) {
        const rawTag = rawAlliance.trim().toUpperCase();
        // Show the actual tag in the custom box if it's an unrecognized alliance
        const isKnownWord = ['GBM', 'BFF', 'BPM', 'TSR', 'TSL', 'KNR', 'OTHER', ''].includes(rawTag);
        charAllianceCustom.value = (normalizedAlliance === 'OTHER' && !isKnownWord) ? rawTag : '';
      }
      updateAllianceCustomVisibility();
    }

    charTc.value = existingSub.tcLevel || playerDetails.tcLevel || 'TG1';
    charSpeedups.value = existingSub.speedupDays !== undefined ? existingSub.speedupDays : (playerDetails.speedupDays || 0);
    if (charGeneralSpeedups) {
      charGeneralSpeedups.value = existingSub.generalSpeedupDays !== undefined ? existingSub.generalSpeedupDays : (playerDetails.generalSpeedupDays || 0);
    }
    if (charEmail) {
      charEmail.value = existingSub.email || '';
    }

    // Pre-populate avatar card elements
    const charAvatar = document.getElementById('char-avatar');
    if (charAvatar) {
      charAvatar.src = Avatars.avatarSrcFor(playerId, apiBase);
      Avatars.wireAvatar(charAvatar);
    }

    document.getElementById('char-verified-name').textContent = charName.value;
    document.getElementById('char-verified-id').textContent =
      t('step2.playerIdLine', { id: iso(playerId), alliance: iso(playerAlliance) });

    // Pre-populate availability if existing submission is found
    selectedLocalHours.clear();
    if (existingSub.intervals && existingSub.timeZone) {
      // Re-map UTC intervals back to local hours based on saved timezone
      const offset = getTimeZoneOffset(existingSub.timeZone);
      existingSub.intervals.forEach(interval => {
        // We know each interval was mapped to UTC. We check all 24 local hours and see if their UTC maps into this interval
        for (let lh = 0; lh < 24; lh++) {
          let utcHour = (lh - offset + 24) % 24;
          // check if utcHour is inside interval range
          // Let's handle wrap-around boundaries:
          if (interval.start < interval.end) {
            if (utcHour >= interval.start && utcHour < interval.end) {
              selectedLocalHours.add(lh);
            }
          } else {
            // crosses midnight (e.g. start: 22, end: 2)
            if (utcHour >= interval.start || utcHour < interval.end) {
              selectedLocalHours.add(lh);
            }
          }
        }
      });
      // Saved Timezone
      userTimeZone = existingSub.timeZone;
    } else if (playerDetails && playerDetails.rememberedIntervals && playerDetails.rememberedIntervals.length && playerDetails.rememberedTimeZone) {
      // Pre-fill from their remembered availability (from before a data reset) so
      // they can confirm or change it. Same UTC→local mapping as a saved submission.
      const offset = getTimeZoneOffset(playerDetails.rememberedTimeZone);
      playerDetails.rememberedIntervals.forEach(interval => {
        for (let lh = 0; lh < 24; lh++) {
          let utcHour = (lh - offset + 24) % 24;
          if (interval.start < interval.end) {
            if (utcHour >= interval.start && utcHour < interval.end) selectedLocalHours.add(lh);
          } else {
            if (utcHour >= interval.start || utcHour < interval.end) selectedLocalHours.add(lh);
          }
        }
      });
      userTimeZone = playerDetails.rememberedTimeZone;
    } else if (playerDetails && playerDetails.rawPrefTime) {
      // Otherwise pre-populate from CSV/GSheet intervals if available
      userTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const offset = getTimeZoneOffset(userTimeZone);
      const parsedIntervals = parseTimePreferences(playerDetails.rawPrefTime);
      parsedIntervals.forEach(interval => {
        // Since rawPrefTime is already in UTC, treat interval as UTC
        for (let lh = 0; lh < 24; lh++) {
          let utcHour = (lh - offset + 24) % 24;
          if (interval.start < interval.end) {
            if (utcHour >= interval.start && utcHour < interval.end) {
              selectedLocalHours.add(lh);
            }
          } else {
            // crosses midnight
            if (utcHour >= interval.start || utcHour < interval.end) {
              selectedLocalHours.add(lh);
            }
          }
        }
      });
    } else {
      // Auto detect user timezone as starting point
      userTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    }

    // Go to step 2
    setStep(2);
  } catch (e) {
    showError(step1Error, t('error.generic', { message: e.message }));
  } finally {
    btnFetchDetails.disabled = false;
    fetchSpinner.style.display = 'none';
  }
});

// Update profile card name live preview
charName.addEventListener('input', () => {
  const name = charName.value.trim() || 'Player';
  document.getElementById('char-verified-name').textContent = name;

});

// Show the custom-tag input only when "Other" is selected
function updateAllianceCustomVisibility() {
  if (!charAlliance || !charAllianceCustom) return;
  charAllianceCustom.style.display = (charAlliance.value === 'OTHER') ? 'block' : 'none';
}
if (charAlliance) {
  charAlliance.addEventListener('change', updateAllianceCustomVisibility);
}

// Resolve the chosen alliance: known key, or the custom 3-letter tag when "Other"
function resolveSelectedAlliance() {
  if (!charAlliance) return playerAlliance;
  if (charAlliance.value === 'OTHER') {
    const tag = (charAllianceCustom ? charAllianceCustom.value : '').trim().toUpperCase();
    return tag || 'OTHER';
  }
  return charAlliance.value;
}

// Step 2: Confirm Character Details
btnConfirmDetails.addEventListener('click', () => {
  playerDetails.name = charName.value.trim();
  playerDetails.alliance = resolveSelectedAlliance();
  playerAlliance = playerDetails.alliance;
  playerDetails.tcLevel = charTc.value;
  playerDetails.speedupDays = parseInt(charSpeedups.value, 10) || 0;
  playerDetails.generalSpeedupDays = charGeneralSpeedups ? (parseInt(charGeneralSpeedups.value, 10) || 0) : 0;

  if (!playerDetails.name) {
    alert(t('error.enterName'));
    return;
  }

  if (charAlliance && charAlliance.value === 'OTHER') {
    const tag = (charAllianceCustom ? charAllianceCustom.value : '').trim();
    if (!tag || tag.length < 2) {
      alert(t('error.enterAllianceTag'));
      return;
    }
  }

  // Setup Timezone step
  if (!userTimeZone) {
    userTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }
  
  startClock(userTimeZone);
  setTimezonePrompt('detected');
  
  setStep(3);
});

btnBackTo1.addEventListener('click', () => {
  setStep(1);
});

// The timezone prompt says one of two things — "we think you are in X, is that
// right?" before the player answers, and "we have set you to X" after. Both are
// derived entirely from userTimeZone, so remembering WHICH one is showing is
// enough to rebuild it in another language.
let timezonePromptState = '';

function setTimezonePrompt(state) {
  if (state) timezonePromptState = state;
  if (!timezonePromptText || !timezonePromptState || !userTimeZone) return;
  const zone = `<strong dir="ltr">${escapeHtml(userTimeZone)}</strong>`;
  const time = `<strong dir="ltr">${escapeHtml(getLocalTimeString(userTimeZone))}</strong>`;
  timezonePromptText.innerHTML = timezonePromptState === 'set'
    ? t('step3.tzSet', { zone }) + '<br>' + t('step3.tzCurrentLocal', { time })
    : t('step3.tzDetected', { zone }) + '<br>' + t('step3.tzIsItNow', { time });
}

function refreshTimezonePrompt() { setTimezonePrompt(); }

// Step 3: Timezone Verification
btnTimezoneYes.addEventListener('click', () => {
  buildAvailabilityGrid();
  setStep(4);
});

btnTimezoneNo.addEventListener('click', () => {
  // Populate manual timezone selector
  timezoneSelector.innerHTML = '';
  getAllTimeZones().forEach(tz => {
    const opt = document.createElement('option');
    opt.value = tz.value;
    opt.textContent = tz.label;
    if (tz.value === userTimeZone) {
      opt.selected = true;
    }
    timezoneSelector.appendChild(opt);
  });
  
  timezoneManualSelection.style.display = 'block';
});

btnConfirmTimezoneManual.addEventListener('click', () => {
  const oldTz = userTimeZone;
  userTimeZone = timezoneSelector.value;
  shiftSelectedHours(oldTz, userTimeZone);
  startClock(userTimeZone);
  setTimezonePrompt('set');
  timezoneManualSelection.style.display = 'none';
  buildAvailabilityGrid();
  setStep(4);
});

btnBackTo2.addEventListener('click', () => {
  setStep(2);
});

// Helper: shift selected hours when changing timezone to preserve UTC selection
function shiftSelectedHours(oldTimeZone, newTimeZone) {
  if (selectedLocalHours.size === 0 || oldTimeZone === newTimeZone) return;
  const oldOffset = getTimeZoneOffset(oldTimeZone);
  const newOffset = getTimeZoneOffset(newTimeZone);
  
  const shifted = new Set();
  selectedLocalHours.forEach(lh => {
    let utcHour = (lh - oldOffset + 24) % 24;
    let newLh = Math.round(utcHour + newOffset);
    newLh = (newLh % 24 + 24) % 24;
    shifted.add(newLh);
  });
  selectedLocalHours = shifted;
}

// Step 4: Availability Timeline with Click & Drag Support
let isDragging = false;
let drawMode = true; // true = select, false = deselect

function buildAvailabilityGrid() {
  hourGridContainer.innerHTML = '';
  const offset = getTimeZoneOffset(userTimeZone);
  
  for (let lh = 0; lh < 24; lh++) {
    const slot = document.createElement('div');
    slot.className = 'timeline-slot';
    slot.dataset.hour = lh;
    
    if (selectedLocalHours.has(lh)) {
      slot.classList.add('selected');
    }

    // Format local time label (AM/PM)
    const ampm = lh >= 12 ? 'PM' : 'AM';
    const displayHour = lh % 12 === 0 ? 12 : lh % 12;
    const label = `${displayHour} ${ampm}`;
    
    // Calculate UTC mapping
    let utcStartDecimal = (lh - offset + 24) % 24;
    const utcStartH = Math.floor(utcStartDecimal);
    const utcStartM = Math.round((utcStartDecimal - utcStartH) * 60);
    const utcStartStr = String(utcStartH).padStart(2, '0') + (utcStartM > 0 ? ':30' : '');
    const utcEndStr = String((utcStartH + 1) % 24).padStart(2, '0') + (utcStartM > 0 ? ':30' : '');
    const utcLabel = `${utcStartStr} UTC`;

    slot.innerHTML = `
      <div class="slot-hour">${String(lh).padStart(2, '0')}</div>
      <div class="slot-label">${label}</div>
      <div class="slot-utc">${utcLabel}</div>
    `;

    // Toggle logic helper
    const handleToggle = (select) => {
      if (select) {
        selectedLocalHours.add(lh);
        slot.classList.add('selected');
      } else {
        selectedLocalHours.delete(lh);
        slot.classList.remove('selected');
      }
      updateSelectionSummary();
    };

    // MOUSE EVENTS
    slot.addEventListener('mousedown', (e) => {
      e.preventDefault();
      isDragging = true;
      drawMode = !selectedLocalHours.has(lh);
      handleToggle(drawMode);
    });

    slot.addEventListener('mouseenter', () => {
      if (isDragging) {
        handleToggle(drawMode);
      }
    });

    // TOUCH EVENTS (for mobile initial tap)
    slot.addEventListener('touchstart', (e) => {
      e.preventDefault();
      isDragging = true;
      drawMode = !selectedLocalHours.has(lh);
      handleToggle(drawMode);
    });

    hourGridContainer.appendChild(slot);
  }

  // Handle global mouse up to stop drag
  const stopDrag = () => {
    isDragging = false;
  };
  window.removeEventListener('mouseup', stopDrag);
  window.addEventListener('mouseup', stopDrag);
  
  // Mobile touch drag selection support
  hourGridContainer.removeEventListener('touchmove', handleTouchMove);
  hourGridContainer.addEventListener('touchmove', handleTouchMove);
  
  window.removeEventListener('touchend', stopDrag);
  window.addEventListener('touchend', stopDrag);

  updateSelectionSummary();
}

// Mobile touch move event handler helper
function handleTouchMove(e) {
  if (!isDragging) return;
  e.preventDefault();
  const touch = e.touches[0];
  const element = document.elementFromPoint(touch.clientX, touch.clientY);
  const slot = element ? element.closest('.timeline-slot') : null;
  if (slot) {
    const lh = parseInt(slot.dataset.hour, 10);
    if (lh >= 0 && lh < 24) {
      if (drawMode) {
        selectedLocalHours.add(lh);
        slot.classList.add('selected');
      } else {
        selectedLocalHours.delete(lh);
        slot.classList.remove('selected');
      }
      updateSelectionSummary();
    }
  }
}

function getFormattedRanges(localHoursSet, toUtc = false) {
  if (localHoursSet.size === 0) return 'None';
  
  const offset = toUtc ? getTimeZoneOffset(userTimeZone) : 0;
  
  const formatTime = (t) => {
    t = (t % 24 + 24) % 24;
    const h = Math.floor(t);
    const m = Math.round((t - h) * 60);
    return `${h}:${String(m).padStart(2, '0')}`;
  };
  
  let intervals = [];
  localHoursSet.forEach(lh => {
    let start = lh - offset;
    let end = lh - offset + 1;
    while (start < 0) {
      start += 24;
      end += 24;
    }
    while (start >= 24) {
      start -= 24;
      end -= 24;
    }
    intervals.push({ start, end });
  });
  
  intervals.sort((a, b) => a.start - b.start);
  
  const merged = [];
  if (intervals.length > 0) {
    let current = { ...intervals[0] };
    for (let i = 1; i < intervals.length; i++) {
      const next = intervals[i];
      if (Math.abs(next.start - current.end) < 0.01) {
        current.end = next.end;
      } else {
        merged.push(current);
        current = { ...next };
      }
    }
    merged.push(current);
  }
  
  if (merged.length > 1) {
    const first = merged[0];
    const last = merged[merged.length - 1];
    if (last.end > 24 && Math.abs((last.end - 24) - first.start) < 0.01) {
      first.start = last.start - 24;
      merged.pop();
    }
  }
  
  return merged.map(interval => {
    let s = interval.start;
    let e = interval.end;
    
    let sStr, eStr;
    if (s < 0) {
      sStr = formatTime(s + 24);
      eStr = formatTime(e);
    } else {
      sStr = formatTime(s);
      if (Math.abs(e - 24) < 0.01) {
        eStr = "24:00";
      } else {
        eStr = formatTime(e);
      }
    }
    return `${sStr}-${eStr}`;
  }).join(', ');
}

function updateSelectionSummary() {
  const count = selectedLocalHours.size;
  if (selectedCountBadge) selectedCountBadge.textContent = t('step4.selectedCount', { count: iso(count) });
  btnSubmitAvailability.disabled = (count === 0);

  const summaryEl = document.getElementById('live-availability-summary');
  const localEl = document.getElementById('summary-text-local');
  const utcEl = document.getElementById('summary-text-utc');

  if (summaryEl && localEl && utcEl) {
    if (count > 0) {
      summaryEl.style.display = 'block';
      localEl.textContent = getFormattedRanges(selectedLocalHours, false);
      utcEl.textContent = getFormattedRanges(selectedLocalHours, true);
    } else {
      summaryEl.style.display = 'none';
      localEl.textContent = t('common.none');
      utcEl.textContent = t('common.none');
    }
  }
}

btnBackTo3.addEventListener('click', () => {
  setStep(3);
});

// Submit Data
btnSubmitAvailability.addEventListener('click', async () => {
  btnSubmitAvailability.disabled = true;
  submitSpinner.style.display = 'inline-block';

  // Generate UTC Intervals
  const intervals = generateUtcIntervals(Array.from(selectedLocalHours), userTimeZone);

  const payload = {
    playerId,
    name: playerDetails.name,
    alliance: playerDetails.alliance,
    tcLevel: playerDetails.tcLevel,
    speedupDays: playerDetails.speedupDays,
    generalSpeedupDays: playerDetails.generalSpeedupDays,
    email: charEmail ? charEmail.value.trim() : '',
    joinRedeemer: charJoinRedeemer ? charJoinRedeemer.checked : false,
    timeZone: userTimeZone,
    intervals: intervals
  };

  try {
    const res = await fetch(apiBase + '/api/submissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    
    const result = await res.json();
    if (!result.success) throw new Error(result.message || 'Submission failed');

    // Remember (this browser) that they've registered, so the scheduler won't
    // auto-pop the submission popup for them again.
    try {
      localStorage.setItem('kvk_submitted', playerId);
      localStorage.setItem('kvk_last_player_id', playerId);
    } catch (e) {}

    // Populate Success Screen
    successPlayerId.textContent = playerId;
    successName.textContent = playerDetails.name;
    successAlliance.textContent = playerDetails.alliance;
    successTc.textContent = playerDetails.tcLevel;
    successHours.textContent = t('success.hoursValue', {
      count: iso(intervals.length),
      blocks: iso(intervals.map(i => i.raw).join(', ')),
    });

    setStep(5);
  } catch (e) {
    alert(t('error.submission', { message: e.message }));
    btnSubmitAvailability.disabled = false;
  } finally {
    submitSpinner.style.display = 'none';
  }
});

btnSubmitAnother.addEventListener('click', () => {
  // Keep their ID pre-filled so they can quickly edit / submit again
  let lastId = playerId;
  try { lastId = localStorage.getItem('kvk_last_player_id') || playerId || ''; } catch (e) {}
  playerIdInput.value = lastId || '';
  selectedLocalHours.clear();
  setStep(1);
});

const btnCloseViewSchedule = document.getElementById('btn-close-view-schedule');
if (btnCloseViewSchedule) {
  btnCloseViewSchedule.addEventListener('click', () => {
    if (window.parent !== window && typeof window.parent.closeSubmitModal === 'function') {
      window.parent.closeSubmitModal();
    } else {
      window.location.href = 'index.html';
    }
  });
}

// -------------------------------------------------------------
// Confirm-my-time view (ID-based, email-independent)
// -------------------------------------------------------------
let confirmViewPid = '';

// The confirm screens echo the Player ID back to whoever typed it, and it lands
// in innerHTML, so it gets escaped on the way through.
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// These two screens stand outside the numbered submission flow, so the 1-2-3-4
// indicator above them would be lying about where the player is.
function showStandaloneView(contentId) {
  stepContents.forEach(c => c.classList.remove('active'));
  const el = document.getElementById(contentId);
  if (el) el.classList.add('active');
  const ind = document.querySelector('.step-indicator');
  if (ind) ind.style.display = 'none';
}

function showConfirmView() {
  showStandaloneView('confirm-view-content');
}

/**
 * Fetch this player's slot and put the confirm screen on screen.
 * Returns false if the server could not be reached, so the caller can decide
 * whether to show an error in place or fall back to asking for the ID again.
 */
async function openMySlot(pid) {
  try {
    const res = await fetch(apiBase + `/api/my-slot?playerId=${encodeURIComponent(pid)}`);
    const data = await res.json();
    confirmViewPid = pid;
    try { localStorage.setItem('kvk_last_player_id', pid); } catch (e) {}
    renderConfirmView(data);
    showConfirmView();
    return true;
  } catch (e) {
    return false;
  }
}

document.getElementById('btn-view-my-slot').addEventListener('click', async () => {
  const pid = (playerIdInput.value || '').trim();
  if (!pid) { showError(step1Error, t('error.enterPlayerIdFirst')); return; }
  hideError(step1Error);
  const spinner = document.getElementById('myslot-spinner');
  if (spinner) spinner.style.display = 'inline-block';
  const ok = await openMySlot(pid);
  if (spinner) spinner.style.display = 'none';
  if (!ok) showError(step1Error, t('error.couldNotLoadSlot'));
});

function renderConfirmView(data) {
  lastConfirmData = data;
  const titleEl = document.getElementById('confirm-view-title');
  const nameEl = document.getElementById('confirm-view-name');
  const bodyEl = document.getElementById('confirm-view-body');
  const actionsEl = document.getElementById('confirm-view-actions');
  const resultEl = document.getElementById('confirm-view-result');
  const backEl = document.getElementById('btn-confirm-back');
  resultEl.style.display = 'none';
  resultEl.textContent = '';
  if (titleEl) titleEl.textContent = t('confirmView.title');
  if (backEl) backEl.style.display = '';
  nameEl.textContent = data && data.name ? data.name : '';

  if (!data || data.slot === null || data.slot === undefined) {
    // Someone who never signed up must not be told the slots filled up without
    // them — their next step is the form, not an appeal to the organizers.
    // Checked against false explicitly so a server that predates this field
    // (or a stale cached response) keeps the old wording instead of accusing a
    // real submitter of never having submitted.
    if (data && data.submitted === false) {
      // The name line would just echo the ID back a second time, and "Back"
      // would be a second button doing what "Submit my availability" does.
      if (titleEl) titleEl.textContent = t('confirmView.noneTitle');
      nameEl.textContent = '';
      if (backEl) backEl.style.display = 'none';
      bodyEl.innerHTML = '<div style="text-align:center; color:#fbbf24; font-weight:600; margin-bottom:0.5rem;">' +
          escapeHtml(t('confirmView.nothingSubmitted', { id: iso(String(data.playerId || '')) })) + '</div>' +
        '<div style="text-align:center; color:var(--text-secondary); line-height:1.6; margin-bottom:1rem;">' +
          escapeHtml(t('confirmView.nothingSubmittedHelp')) + '</div>' +
        '<button id="btn-confirm-view-submit" class="btn-portal" style="margin:0;"><span>' +
          escapeHtml(t('confirmId.submitInstead')) + '</span></button>';
      const go = document.getElementById('btn-confirm-view-submit');
      if (go) go.addEventListener('click', () => {
        playerIdInput.value = data.playerId || '';
        setStep(1);
      });
      actionsEl.style.display = 'none';
      return;
    }
    if (data && data.notified) {
      bodyEl.innerHTML = '<div style="text-align:center; color:#fbbf24; font-weight:600; margin-bottom:0.5rem;">' +
          escapeHtml(t('confirmView.notAssigned')) + '</div>' +
        '<div style="text-align:center; color:var(--text-secondary); line-height:1.6;">' +
          escapeHtml(t('confirmView.notAssignedHelp')) + '</div>';
    } else {
      bodyEl.innerHTML = '<div style="text-align:center; color:var(--text-secondary); line-height:1.6;">' +
        escapeHtml(t('confirmView.noSlotYet')) + '<br>' + escapeHtml(t('confirmView.noSlotYetHelp')) + '</div>';
    }
    actionsEl.style.display = 'none';
    return;
  }

  const localLine = data.local
    ? `<div style="font-size:0.85rem; color:var(--text-muted); margin-top:0.35rem;">${escapeHtml(t('confirmView.localTime', { time: iso(data.local) }))}</div>`
    : '';
  let statusNote = '';
  if (data.status === 'confirmed') {
    statusNote = '<div style="color:#34d399; font-weight:600; text-align:center; margin-bottom:0.75rem;">✓ ' + escapeHtml(t('confirmView.alreadyConfirmed')) + '</div>';
  } else if (data.status === 'unavailable') {
    statusNote = '<div style="color:#f87171; font-weight:600; text-align:center; margin-bottom:0.75rem;">✕ ' + escapeHtml(t('confirmView.markedUnavailable')) + '</div>';
  }
  bodyEl.innerHTML = `
    ${statusNote}
    <div style="text-align:center; background: var(--bg-secondary); border:1px solid var(--border-color); border-radius:12px; padding:1.1rem; margin-bottom:0.75rem;">
      <div dir="ltr" style="font-size:1.6rem; font-weight:700; color:var(--text-primary);">${escapeHtml(data.utc)} UTC</div>
      ${localLine}
    </div>
    ${KvkLanding.hasAnswered(data.status) ? '' : '<div id="confirm-view-hint" style="text-align:center; font-size:0.85rem; color:var(--text-secondary);">' + escapeHtml(t('confirmView.notLockedIn')) + '</div>'}
  `;
  actionsEl.style.display = 'block';
}

async function submitConfirmSlot(action) {
  const actionsEl = document.getElementById('confirm-view-actions');
  const resultEl = document.getElementById('confirm-view-result');
  try {
    const res = await fetch(apiBase + '/api/confirm-slot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId: confirmViewPid, action })
    });
    const result = await res.json();
    if (!result.success) { alert(result.message || t('error.somethingWrong')); return; }
    actionsEl.style.display = 'none';
    // "Your slot isn't locked in until you confirm it" is the prompt to act; it
    // contradicts the answer sitting right under it once they have acted.
    const hint = document.getElementById('confirm-view-hint');
    if (hint) hint.style.display = 'none';
    resultEl.style.display = 'block';
    if (result.status === 'confirmed') {
      resultEl.innerHTML = '<div style="text-align:center; color:#34d399; font-weight:700; font-size:1.05rem;">✓ ' + escapeHtml(t('confirmResult.confirmedTitle')) + '</div>' +
        '<div style="text-align:center; color:var(--text-secondary); font-size:0.85rem; margin-top:0.35rem;">' + escapeHtml(t('confirmResult.confirmedBody')) + '</div>';
    } else {
      resultEl.innerHTML = '<div style="text-align:center; color:#f59e0b; font-weight:700; font-size:1.05rem;">' + escapeHtml(t('confirmResult.declinedTitle')) + '</div>' +
        '<div style="text-align:center; color:var(--text-secondary); font-size:0.85rem; margin-top:0.35rem;">' + escapeHtml(t('confirmResult.declinedBody')) + '</div>';
    }
  } catch (e) {
    alert(t('error.couldNotSubmit'));
  }
}

document.getElementById('btn-confirm-yes').addEventListener('click', () => submitConfirmSlot('confirm'));
document.getElementById('btn-confirm-no').addEventListener('click', () => submitConfirmSlot('decline'));
document.getElementById('btn-confirm-back').addEventListener('click', () => setStep(1));

// UTC conversion and contiguous hour merging
function generateUtcIntervals(selectedLocalHours, timeZone) {
  const offset = getTimeZoneOffset(timeZone);
  
  // Map local hours to UTC hour values
  const utcHours = [];
  selectedLocalHours.forEach(lh => {
    let utcHour = (lh - offset + 24) % 24;
    utcHours.push(utcHour);
  });
  
  // Sort UTC hours
  utcHours.sort((a, b) => a - b);
  
  const intervals = [];
  if (utcHours.length === 0) return intervals;
  
  let start = utcHours[0];
  let end = start + 1;
  
  for (let i = 1; i < utcHours.length; i++) {
    const nextHour = utcHours[i];
    if (Math.abs(nextHour - end) < 0.01) {
      end = nextHour + 1;
    } else {
      intervals.push({ start, end });
      start = nextHour;
      end = start + 1;
    }
  }
  intervals.push({ start, end });
  
  // Format raw
  intervals.forEach(interval => {
    const startH = Math.floor(interval.start);
    const startM = Math.round((interval.start - startH) * 60);
    const endH = Math.floor(interval.end);
    const endM = Math.round((interval.end - endH) * 60);
    
    const startStr = `${String(startH).padStart(2, '0')}:${String(startM).padStart(2, '0')}`;
    const endStr = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;
    
    interval.raw = `${startStr}-${endStr}`;
  });
  
  return intervals;
}

// Error Helpers
function showError(element, text) {
  element.textContent = text;
  element.style.display = 'flex';
}

function hideError(element) {
  element.style.display = 'none';
}

// Time preference parsing — shared with the dashboard.
//
// This file used to carry its own copy of cleanAmPm/parseTimeString/
// parseTimePreferences, ported from app.js. Two copies of the code that reads a
// player's availability means the form and the board can disagree about what
// that player said, so there is now one, in scheduling.js, and both load it.
function parseTimePreferences(timeStr) {
  return KvkScheduling.parseTimePreferences(timeStr);
}

// -------------------------------------------------------------
// Landing: which screen the portal opens on
//
// Once the schedule is finalized and the emails go out, a returning player's
// only remaining job is to confirm or decline their time. So in confirm mode
// (?confirm=1, which the dashboard sets) the portal opens on their slot if this
// browser remembers who they are, and on a Player ID box if it doesn't —
// neither of which requires them to find a button first.
// -------------------------------------------------------------
function readRememberedPlayerId() {
  try {
    return KvkLanding.rememberedPlayerId(localStorage.getItem('kvk_last_player_id'));
  } catch (e) {
    return '';
  }
}

const confirmIdInput = document.getElementById('confirm-id-input');
const confirmIdError = document.getElementById('confirm-id-error');
const confirmIdSpinner = document.getElementById('confirm-id-spinner');

function showAskIdView(prefill) {
  if (confirmIdInput && prefill) confirmIdInput.value = prefill;
  showStandaloneView('confirm-id-content');
}

document.getElementById('btn-confirm-id-go').addEventListener('click', async () => {
  const pid = (confirmIdInput.value || '').trim();
  if (!pid) { showError(confirmIdError, t('error.enterIdToContinue')); return; }
  hideError(confirmIdError);
  confirmIdSpinner.style.display = 'inline-block';
  const ok = await openMySlot(pid);
  confirmIdSpinner.style.display = 'none';
  if (!ok) showError(confirmIdError, t('error.couldNotReachServer'));
});

confirmIdInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('btn-confirm-id-go').click();
});

document.getElementById('btn-confirm-id-submit-instead').addEventListener('click', () => {
  playerIdInput.value = (confirmIdInput.value || '').trim() || playerIdInput.value;
  setStep(1);
});

(function applyLanding() {
  const remembered = readRememberedPlayerId();

  // Pre-populate every ID box from the last-used one stored in this browser.
  if (playerIdInput && !playerIdInput.value && remembered) playerIdInput.value = remembered;
  if (confirmIdInput && !confirmIdInput.value && remembered) confirmIdInput.value = remembered;

  const params = new URLSearchParams(window.location.search);
  const view = KvkLanding.decideSubmitLanding({
    confirmParam: params.get('confirm') === '1',
    rememberedId: remembered,
  });
  if (view === 'form') return;

  // Landing straight on the confirm screen makes "Back" meaningless — there is
  // nowhere behind it — so it becomes the way to go change your availability.
  const back = document.getElementById('btn-confirm-back');
  if (back) back.textContent = t('confirmView.updateInstead');

  if (view === 'ask-id') { showAskIdView(remembered); return; }

  // 'slot': show the screen immediately with a placeholder rather than leaving
  // the submission form up for the moment the fetch takes.
  showConfirmView();
  const bodyEl = document.getElementById('confirm-view-body');
  if (bodyEl) bodyEl.innerHTML = '<div style="text-align:center; color:var(--text-secondary);">' + escapeHtml(t('confirmView.loading')) + '</div>';
  openMySlot(remembered).then(ok => {
    if (!ok) showAskIdView(remembered);
  });
})();

// ---------------------------------------------------------------- language
//
// The switcher is a plain <select> listing each language in its OWN name, which
// is the only label a reader who cannot read this page is certain to recognize.
//
// The country lookup happens after everything above has already drawn: it is
// the one signal that needs the network, and it can only ever improve on what
// is on screen. See refineFromServer / countryOffer.
(function setUpLanguageControls() {
  const select = document.getElementById('lang-select');
  const offerEl = document.getElementById('lang-offer');
  I18nDom.buildSwitcher(select);

  function showOffer(code) {
    if (!offerEl) return;
    // Written in the OFFERED language, not the current one. A Portuguese
    // speaker looking at an English page cannot act on an English offer.
    const endonym = KvkI18n.languageInfo(code).endonym;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'lang-offer-btn';
    button.lang = code;
    button.dir = KvkI18n.languageInfo(code).dir;
    button.textContent = I18nDom.tIn(code, 'lang.offer', { language: endonym });
    button.addEventListener('click', () => {
      I18nDom.setLanguage(code, { source: 'saved' });
      if (select) select.value = I18nDom.lang();
      offerEl.hidden = true;
    });
    offerEl.textContent = '';
    offerEl.appendChild(button);
    offerEl.hidden = false;
  }

  I18nDom.refineFromServer(
    () => fetch(apiBase + '/api/locale').then(r => r.json()),
    showOffer
  ).then(switched => {
    if (switched && select) select.value = I18nDom.lang();
  });
})();
