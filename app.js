const apiBase = window.location.pathname.startsWith('/kvk_planner') ? '/kvk_planner' : '';

// avatars.js — the placeholder silhouette and the missing-avatar fallback.
// Loaded as a plain script before this one, so it is on window by now.
const Avatars = window.KvkAvatars;

// The dashboard is translated too, not just the submission portal: a player who
// opens kvk.wesyarber.net lands HERE, and the confirm prompt is a page of it.
// The stored choice is shared with the portal iframe through localStorage on
// the same origin, so switching language in one switches both.
//
// Two things on this page are deliberately NOT translated. The organizer-only
// machinery — the admin panel, the schedule controls, the export and edit
// dialogs, and every confirm() behind an editor action — stays in English,
// because the organizers work in English and a mistranslated "Archive & Reset"
// prompt destroys a KvK's data. And <html> carries no data-i18n-dir, so Arabic
// gets Arabic text without mirroring the Gantt grid, which is a clock.
const I18nDom = window.KvkI18nDom;
I18nDom.init();
const t = (key, params) => I18nDom.t(key, params);

// Core application state
let playersData = [];
let filteredPlayers = [];
let scheduleModeActive = false;
let playerAssignments = {}; // Maps playerName to slotIndex (0 to 47) or null
let undoStack = [];
let redoStack = [];
let activeAlliance = 'ALL';
let activeTc = 'ALL';
let sortDirection = 'asc'; // 'asc' or 'desc'
// When true, the auto-scheduler and points displays factor in general speedups
// (troop training speedups + general speedups). Default is training-only.
let factorGeneralSpeedups = false;
// The free appointment window: hours Auto Schedule leaves empty so anyone
// without a booking can still take a slot on the day. Stored as slot
// boundaries (0-48); 18:00-24:00 UTC is what the alliance asked for.
const FREE_WINDOW_DEFAULT = { enabled: true, start: 36, end: 48 };
let freeWindow = Object.assign({}, FREE_WINDOW_DEFAULT);

// Auth state (populated from /api/me). Editing is gated on canEdit.
let authState = { loggedIn: false, isEditor: false, isAdmin: false, email: null, name: null, linkedPlayerId: null };
let canEdit = false;
let authResolved = false;
// Player slot-confirmation statuses, keyed by playerId: { status, slot }
let confirmations = {};
// The planner runs its own sign-in against the shared login (id.wesyarber.net) since
// 2026-08-07. It used to borrow ProxyTable's at /sim-api/auth/google.
const SIGNIN_URL = '/auth/start?next=' + encodeURIComponent(window.location.pathname + window.location.search);



// DOM Elements
const playerSearch = document.getElementById('player-search');
const allianceFilters = document.getElementById('alliance-filters');
const tcFilters = document.getElementById('tc-filters');
const sortSelector = document.getElementById('sort-selector');
const sortDirectionBtn = document.getElementById('sort-direction-btn');

const statTotalPlayers = document.getElementById('stat-total-players');
const statFilteredPlayers = document.getElementById('stat-filtered-players');
const statPeakHour = document.getElementById('stat-peak-hour');
const statPeakCount = document.getElementById('stat-peak-count');
const statTotalHours = document.getElementById('stat-total-hours');
const statTotalPoints = document.getElementById('stat-total-points');

// Points Settings Elements
const pointsSettingsTrigger = document.getElementById('points-settings-trigger');
const pointsSettingsContent = document.getElementById('points-settings-content');
const baseSpeedupInput = document.getElementById('base-speedup-pct');
const nobleAdvisorInput = document.getElementById('noble-advisor-checkbox');
const kingSkillInput = document.getElementById('king-skill-checkbox');
const baseTrainTimeInput = document.getElementById('base-train-time');
const pointsPerTroopInput = document.getElementById('points-per-troop');

// Schedule Mode Elements
const scheduleModeToggle = document.getElementById('schedule-mode-toggle');
const scheduleControlsPanel = document.getElementById('schedule-controls-panel');
const unscheduledPanel = document.getElementById('unscheduled-panel');
const autoScheduleBtn = document.getElementById('auto-schedule-btn');
const factorGeneralToggle = document.getElementById('factor-general-toggle');
const freeWindowToggle = document.getElementById('free-window-toggle');
const freeWindowStartSelect = document.getElementById('free-window-start');
const freeWindowEndSelect = document.getElementById('free-window-end');
const freeWindowRange = document.getElementById('free-window-range');
const resetScheduleBtn = document.getElementById('reset-schedule-btn');
const exportJsonBtn = document.getElementById('export-json-btn');
const importJsonInput = document.getElementById('import-json-input');
const exportCsvBtn = document.getElementById('export-csv-btn');
const unscheduledCount = document.getElementById('unscheduled-count');
const unscheduledListContainer = document.getElementById('unscheduled-list-container');

const heatmapBarsContainer = document.getElementById('heatmap-bars-container');
const heatmapXLabelsContainer = document.getElementById('heatmap-x-labels-container');
const ganttHeaderTimeline = document.getElementById('gantt-header-timeline');
const ganttRowsContainer = document.getElementById('gantt-rows-container');
const ganttViewport = document.getElementById('gantt-viewport');

// Centralized Editor & Undo/Redo References
const editorNicknameInput = document.getElementById('editor-nickname');
const undoBtn = document.getElementById('undo-btn');
const redoBtn = document.getElementById('redo-btn');
const exportAllianceBtn = document.getElementById('export-alliance-btn');

// Export Modal References
const exportModal = document.getElementById('export-modal');
const closeExportModalBtn = document.getElementById('close-export-modal');
const exportTabsContainer = document.getElementById('export-tabs');
const exportTextArea = document.getElementById('export-text-area');
const copyExportTextBtn = document.getElementById('copy-export-text');

// Undo / Redo Stacks Actions
function pushUndoState() {
  undoStack.push(JSON.parse(JSON.stringify(playerAssignments)));
  redoStack = []; // clear redo on new action
  updateUndoRedoButtons();
}

function updateUndoRedoButtons() {
  if (undoBtn) undoBtn.disabled = undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = redoStack.length === 0;
}

async function handleUndo() {
  if (!requireEdit()) return;
  if (undoStack.length === 0) return;
  const currentState = JSON.parse(JSON.stringify(playerAssignments));
  redoStack.push(currentState);
  playerAssignments = undoStack.pop();
  updateUndoRedoButtons();
  applyFiltersAndSort();
  await saveSchedule('Undo');
}

async function handleRedo() {
  if (!requireEdit()) return;
  if (redoStack.length === 0) return;
  const currentState = JSON.parse(JSON.stringify(playerAssignments));
  undoStack.push(currentState);
  playerAssignments = redoStack.pop();
  updateUndoRedoButtons();
  applyFiltersAndSort();
  await saveSchedule('Redo');
}

// -------------------------------------------------------------
// The rules of the board live in scheduling.js
//
// The parsers, the points formula, the slot arithmetic and the auto-scheduler
// itself were moved out of this file so they could be tested off the page
// (scheduling.test.js) and so submit.js could stop carrying its own second copy
// of the time parsers. What is left here is the DOM half: reading the points
// calculator's inputs, and wrapping the algorithm in the confirm/undo/save that
// makes it an organizer action.
// -------------------------------------------------------------

// The points-calculator settings, as the number inputs currently read.
function readPointsConfig() {
  return {
    baseSpeedupPct: parseFloat(baseSpeedupInput.value) || 0,
    nobleAdvisor: nobleAdvisorInput.checked,
    kingSkill: kingSkillInput.checked,
    baseTrainTimeSeconds: parseFloat(baseTrainTimeInput.value) || 152,
    pointsPerTroop: pointsPerTroopInput ? (parseFloat(pointsPerTroopInput.value) || 60) : 60
  };
}

function cleanAmPm(s) {
  return KvkScheduling.cleanAmPm(s);
}

function parseTimeString(s) {
  return KvkScheduling.parseTimeString(s);
}

function parseTimePreferences(timeStr) {
  return KvkScheduling.parseTimePreferences(timeStr);
}

function parseSpeedupDays(str) {
  return KvkScheduling.parseSpeedupDays(str);
}

function getPointsPerTroopForTc(tcLevel) {
  return KvkScheduling.pointsPerTroopForTc(tcLevel, readPointsConfig().pointsPerTroop);
}

function getCalculatedPointsForPlayer(speedupDays, tcLevel) {
  return KvkScheduling.estimatePoints(speedupDays, tcLevel, readPointsConfig());
}

// Total speedup days available to a player for troop training.
// includeGeneral=false -> troop training speedups only (default priority metric).
// includeGeneral=true  -> troop training speedups + general speedups.
function getPlayerTrainingDays(player, includeGeneral) {
  return KvkScheduling.trainingDays(player, includeGeneral);
}

// Estimated combat-day points for a player, optionally factoring in general speedups.
function getPlayerPoints(player, includeGeneral) {
  return KvkScheduling.playerPoints(player, includeGeneral, readPointsConfig());
}

function formatPoints(val) {
  return KvkScheduling.formatPoints(val);
}

// Short aliases for the two things every tooltip string needs. `esc` matters
// because an in-game name is player-typed and these tooltips are innerHTML.
const esc = escapeHtmlBasic;

// A points figure with the reader's own thousands separator. The rule (and why
// Arabic is a special case) lives in i18n.js, where it is tested.
function fmtPoints(val) {
  return KvkI18n.formatNumber(val, I18nDom.lang());
}

function getSlotTimeRangeStr(s) {
  return KvkScheduling.slotTimeRange(s);
}

function isPlayerAvailableForSlot(player, slotIndex) {
  return KvkScheduling.isPlayerAvailableForSlot(player, slotIndex);
}

// A slot boundary as a clock: 36 -> "18:00", 48 -> "24:00".
function boundaryLabel(b) {
  return String(Math.floor(b / 2)).padStart(2, '0') + (b % 2 ? ':30' : ':00');
}

function readStoredFreeWindow() {
  try {
    const stored = JSON.parse(localStorage.getItem('free_window') || 'null');
    if (stored && typeof stored.enabled === 'boolean'
        && Number.isInteger(stored.start) && stored.start >= 0 && stored.start < 48
        && Number.isInteger(stored.end) && stored.end >= 1 && stored.end <= 48) {
      return stored;
    }
  } catch (e) { /* fall through to the default */ }
  return Object.assign({}, FREE_WINDOW_DEFAULT);
}

function syncFreeWindowControls() {
  if (!freeWindowToggle) return;
  // Every half hour: a window starts at 00:00-23:30 and ends at 00:30-24:00.
  if (!freeWindowStartSelect.options.length) {
    for (let b = 0; b < 48; b++) freeWindowStartSelect.add(new Option(boundaryLabel(b), String(b)));
    for (let b = 1; b <= 48; b++) freeWindowEndSelect.add(new Option(boundaryLabel(b), String(b)));
  }
  freeWindowToggle.checked = freeWindow.enabled;
  freeWindowStartSelect.value = String(freeWindow.start);
  freeWindowEndSelect.value = String(freeWindow.end);
  freeWindowStartSelect.disabled = freeWindowEndSelect.disabled = !freeWindow.enabled;
  freeWindowRange.classList.toggle('disabled', !freeWindow.enabled);
}

// The slots Auto Schedule must leave empty right now — none when the window is off.
function activeFreeWindowSlots() {
  return freeWindow.enabled ? KvkScheduling.freeWindowSlots(freeWindow.start, freeWindow.end) : [];
}

function freeWindowLabel() {
  return `${boundaryLabel(freeWindow.start)}-${boundaryLabel(freeWindow.end)} UTC`;
}

function runAutoScheduler() {
  if (!requireEdit()) return;
  const priorityLabel = factorGeneralSpeedups
    ? "troop training + general speedups"
    : "troop training speedups only";
  const blockedSlots = activeFreeWindowSlots();
  const windowLine = blockedSlots.length
    ? `Free appointment window: ${freeWindowLabel()} is left open — nobody is booked into it.`
    : 'Free appointment window: off — every hour can be booked.';
  if (!confirm(`Are you sure you want to auto-schedule? This will overwrite the current schedule.\n\nPrioritizing by: ${priorityLabel}.\n${windowLine}`)) {
    return;
  }
  pushUndoState();

  playerAssignments = Object.assign({}, KvkScheduling.autoAssign(playersData, {
    includeGeneral: factorGeneralSpeedups,
    config: readPointsConfig(),
    blockedSlots
  }));

  const windowNote = blockedSlots.length ? `, ${freeWindowLabel()} kept free` : '';
  saveSchedule(`Auto-scheduled all players (${priorityLabel}${windowNote})`);
  applyFiltersAndSort();
}

async function saveSchedule(actionName = 'Updated schedule') {
  const editorName = (editorNicknameInput && editorNicknameInput.value) ? editorNicknameInput.value.trim() : '';
  try {
    const res = await fetch(apiBase + '/api/global-schedule', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assignments: playerAssignments,
        editorName,
        action: actionName
      })
    });
    if (res.ok) {
      const result = await res.json();
      if (!result.success) {
        console.error('Server save error:', result.message);
        if (result.message && result.message.toLowerCase().includes('unauthorized')) {
          alert(result.message);
        }
      } else {
        loadHistoryLog();
      }
    }
  } catch (e) {
    console.error('Failed to save global schedule:', e);
  }
}

let scheduleNotifiedAt = '';

async function loadSavedSchedule() {
  try {
    const res = await fetch(apiBase + '/api/global-schedule');
    if (res.ok) {
      const data = await res.json();
      playerAssignments = data.assignments || {};
      scheduleNotifiedAt = data.notifiedAt || '';
      undoStack = [];
      redoStack = [];
      updateUndoRedoButtons();
    }
  } catch (e) {
    console.error('Failed to load global schedule', e);
  }
}

// -------------------------------------------------------------
// CSV Parser (Manual)
// -------------------------------------------------------------

function parseCSV(content) {
  const rows = [];
  let currentLine = [];
  let currentToken = '';
  let inQuotes = false;
  
  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    const nextChar = content[i + 1];
    
    if (char === '"') {
      if (inQuotes && nextChar === '"') {
        currentToken += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      currentLine.push(currentToken);
      currentToken = '';
    } else if ((char === '\r' || char === '\n') && !inQuotes) {
      if (char === '\r' && nextChar === '\n') {
        i++;
      }
      currentLine.push(currentToken);
      rows.push(currentLine);
      currentLine = [];
      currentToken = '';
    } else {
      currentToken += char;
    }
  }
  if (currentToken || currentLine.length > 0) {
    currentLine.push(currentToken);
    rows.push(currentLine);
  }
  return rows;
}

// -------------------------------------------------------------
// Data Loading
// -------------------------------------------------------------

async function loadCSVData(csvText) {
  playersData = [];
  
  const rows = parseCSV(csvText);
  if (rows.length >= 2) {
    const headers = rows[0].map(h => h.trim());
    
    const nameIdx = headers.indexOf('In-game name');
    const timeIdx = headers.indexOf('Formatted UTC');
    const allianceIdx = headers.indexOf('Alliance');
    const playerIdIdx = headers.indexOf('Player ID');
    const tcIdx = headers.indexOf('Town Center Level (troops level)');
    const speedupsIdx = headers.indexOf("Training Speedups (in number of days, including general if you'll use it)");
    // Optional separate "General Speedups" column (added after the training/general split).
    // Requires "general" adjacent to "speedup" and excludes the training column
    // (whose header only mentions "general" parenthetically). Falls back to -1.
    const generalSpeedupsIdx = headers.findIndex(h => /general\s*speedups?/i.test(h) && !/training/i.test(h));
    const rawPrefIdx = headers.indexOf('Preferred time (in UTC only) [ex. 08:00-12:00]');

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (row.length <= 1 || !row[nameIdx]) continue;
      
      const rawTime = (row[timeIdx] && row[timeIdx].trim() !== '') ? row[timeIdx] : (row[rawPrefIdx] || '');
      const parsedIntervals = parseTimePreferences(rawTime);
      
      const speedupRaw = row[speedupsIdx] || '';
      const speedupDays = parseSpeedupDays(speedupRaw);

      const generalSpeedupRaw = (generalSpeedupsIdx >= 0 && row[generalSpeedupsIdx]) ? row[generalSpeedupsIdx] : '';
      const generalSpeedupDays = parseSpeedupDays(generalSpeedupRaw);

      let alliance = (row[allianceIdx] || 'OTHER').trim();
      let allianceKey = 'OTHER';
      const lowerAlliance = alliance.toLowerCase();
      
      if (lowerAlliance.includes('gbm')) {
        allianceKey = 'GBM';
      } else if (lowerAlliance.includes('bpm') || lowerAlliance.includes('bff')) {
        allianceKey = 'BFF';
      } else if (lowerAlliance.includes('tsl') || lowerAlliance.includes('tsr')) {
        allianceKey = 'TSR';
      } else if (lowerAlliance.includes('knr')) {
        allianceKey = 'KNR';
      }
      
      const player = {
        name: row[nameIdx].trim(),
        playerId: row[playerIdIdx] ? row[playerIdIdx].trim() : 'N/A',
        alliance: alliance,
        allianceKey: allianceKey,
        tcLevel: row[tcIdx] ? row[tcIdx].trim() : 'N/A',
        speedupRaw: speedupRaw,
        speedupDays: speedupDays,
        generalSpeedupRaw: generalSpeedupRaw,
        generalSpeedupDays: generalSpeedupDays,
        rawPrefTime: row[rawPrefIdx] ? row[rawPrefIdx].trim() : '',
        formattedUTC: rawTime,
        intervals: parsedIntervals
      };
      
      playersData.push(player);
    }
  }

  // 1. Fetch portal submissions
  let portalSubmissions = {};
  try {
    const res = await fetch(apiBase + '/api/submissions');
    if (res.ok) {
      portalSubmissions = await res.json();
    }
  } catch (e) {
    console.warn('Failed to fetch portal submissions:', e);
  }

  // 2. Merge portal submissions
  const playersById = {};
  playersData.forEach(p => {
    if (p.playerId && p.playerId !== 'N/A') {
      playersById[p.playerId] = p;
    }
  });

  for (const pId in portalSubmissions) {
    const submission = portalSubmissions[pId];
    const existingPlayer = playersById[pId];
    const speedupDays = submission.speedupDays !== undefined ? submission.speedupDays : 0;
    const generalSpeedupDays = submission.generalSpeedupDays !== undefined ? submission.generalSpeedupDays : 0;

    let alliance = (submission.alliance || 'OTHER').trim();
    let allianceKey = 'OTHER';
    const lowerAlliance = alliance.toLowerCase();
    
    if (lowerAlliance.includes('gbm')) {
      allianceKey = 'GBM';
    } else if (lowerAlliance.includes('bpm') || lowerAlliance.includes('bff')) {
      allianceKey = 'BFF';
    } else if (lowerAlliance.includes('tsl') || lowerAlliance.includes('tsr')) {
      allianceKey = 'TSR';
    } else if (lowerAlliance.includes('knr')) {
      allianceKey = 'KNR';
    }

    if (existingPlayer) {
      existingPlayer.name = submission.name || existingPlayer.name;
      existingPlayer.alliance = alliance;
      existingPlayer.allianceKey = allianceKey;
      existingPlayer.tcLevel = submission.tcLevel || existingPlayer.tcLevel;
      existingPlayer.speedupDays = speedupDays;
      existingPlayer.generalSpeedupDays = generalSpeedupDays;
      existingPlayer.intervals = submission.intervals || [];
      existingPlayer.timeZone = submission.timeZone;
      existingPlayer.fromPortal = true;
      existingPlayer.rawSubmission = submission;
    } else {
      const newPlayer = {
        name: submission.name || `Warrior_${pId}`,
        playerId: pId,
        alliance: alliance,
        allianceKey: allianceKey,
        tcLevel: submission.tcLevel || 'TG1',
        speedupRaw: String(speedupDays),
        speedupDays: speedupDays,
        generalSpeedupRaw: String(generalSpeedupDays),
        generalSpeedupDays: generalSpeedupDays,
        rawPrefTime: '',
        formattedUTC: '',
        intervals: submission.intervals || [],
        timeZone: submission.timeZone,
        fromPortal: true,
        rawSubmission: submission
      };
      playersData.push(newPlayer);
    }
  }
  
  await loadSavedSchedule();
  await fetchConfirmations();
  applyFiltersAndSort();
  applyViewerLayout(); // default viewers into the finalized schedule view
  if (authState.isAdmin) renderAdminEntries();
}

// Once assigned times have been emailed, the site's job is confirmation: an
// arriving player is shown their slot (or asked for their Player ID, if this
// browser doesn't know them) rather than having to find the button for it. That
// happens on every visit until they actually answer, because an unanswered slot
// is the one thing the organizers are waiting on. Before times go out, only a
// first-time visitor is prompted, and only to submit. This is the single place
// that decides to open the popup; the rules themselves are in landing.js.
//
// It is deliberately NOT downstream of the roster load. It used to be the last
// statement of loadCSVData(), which meant a failed CSV fetch, an unparseable
// row or any throw in ~140 lines of dashboard code took the confirm prompt with
// it — no error a player would ever see, just a site that quietly stopped
// asking. Everything it needs it now fetches itself.
let autoPromptDone = false;

// Whether this visitor is an organizer changes the answer, and /api/me resolves
// on its own clock, so give it a moment rather than prompting the wrong person.
function waitForAuth(timeoutMs) {
  if (authResolved) return Promise.resolve();
  const limit = timeoutMs || 2000;
  return new Promise(resolve => {
    const started = Date.now();
    const tick = setInterval(() => {
      if (authResolved || Date.now() - started >= limit) {
        clearInterval(tick);
        resolve();
      }
    }, 50);
  });
}

// Is the confirm-your-time round open? Asked of the server directly, so this
// does not inherit the schedule load's failure modes. Falls back to what the
// dashboard's own load saw, and to "not open" if neither answered.
async function fetchConfirmRoundOpen() {
  try {
    const res = await fetch(apiBase + '/api/confirm-round');
    if (res.ok) {
      const round = await res.json();
      return !!round.open;
    }
  } catch (e) { /* fall through to the dashboard's copy */ }
  return !!scheduleNotifiedAt;
}

async function maybePromptConfirm() {
  if (autoPromptDone) return; // once per page load, not once per data refresh
  autoPromptDone = true;

  await waitForAuth();

  let hasSubmitted = false, storedPlayerId = '';
  try {
    hasSubmitted = !!localStorage.getItem('kvk_submitted');
    storedPlayerId = localStorage.getItem('kvk_last_player_id');
  } catch (e) {}

  // A signed-in player is known to the server whatever this browser remembers.
  const known = KvkLanding.resolveIdentity({
    linkedPlayerId: authState.linkedPlayerId,
    storedPlayerId: storedPlayerId,
  });
  if (known) hasSubmitted = true;

  const notified = await fetchConfirmRoundOpen();

  // Only ask the server who this player is when the answer could change the
  // decision — times are out and we have an ID to ask about. A failed lookup
  // deliberately leaves slot undefined, which prompts, rather than quietly
  // deciding this player has nothing to confirm.
  let slot, slotStatus;
  if (notified && known) {
    try {
      const res = await fetch(apiBase + `/api/my-slot?playerId=${encodeURIComponent(known)}`);
      if (res.ok) {
        const data = await res.json();
        slot = data.slot;
        slotStatus = data.status;
      }
    } catch (e) { /* leave it undefined */ }
  }

  const action = KvkLanding.decideAutoPrompt({
    notified: notified,
    isEditor: !!authState.isEditor,
    hasSubmitted: hasSubmitted,
    slot: slot,
    slotStatus: slotStatus,
  });
  if (action === 'confirm') openSubmitModal({ confirm: true });
  else if (action === 'form') openSubmitModal();
}

async function fetchConfirmations() {
  try {
    const res = await fetch(apiBase + '/api/confirmations');
    if (res.ok) confirmations = await res.json();
  } catch (e) {
    console.warn('Failed to fetch confirmations:', e);
  }
}

// Confirmation status for a player at their currently-assigned slot.
// Returns 'confirmed', 'unavailable', or null (pending/none/stale).
function getConfirmStatus(player) {
  const rec = confirmations[player.playerId];
  if (!rec) return null;
  const assigned = playerAssignments[player.name];
  if (assigned === undefined || assigned === null) return null;
  if (rec.slot !== assigned) return null; // confirmation was for a different slot
  return rec.status === 'confirmed' ? 'confirmed' : (rec.status === 'unavailable' ? 'unavailable' : null);
}

// Combined email + confirmation status for a scheduled player at their current slot.
// { state, label, marker, cls } — states: confirmed | unavailable | emailed | pending
function getPlayerConfirmDetail(player) {
  const assigned = playerAssignments[player.name];
  const scheduled = assigned !== undefined && assigned !== null;
  const rec = confirmations[player.playerId] || {};
  const confirmedForThis = rec.slot === assigned;
  if (scheduled && rec.status === 'confirmed' && confirmedForThis)
    return { state: 'confirmed', label: 'Confirmed', marker: '✓', cls: 'cf-confirmed' };
  if (scheduled && rec.status === 'unavailable' && confirmedForThis)
    return { state: 'unavailable', label: 'Not available', marker: '✕', cls: 'cf-unavailable' };
  const emailedForThis = scheduled && rec.emailedSlot !== undefined && rec.emailedSlot === assigned;
  if (emailedForThis)
    return { state: 'emailed', label: 'Emailed · awaiting confirmation', marker: '✉', cls: 'cf-emailed' };
  return { state: 'pending', label: 'Not emailed · awaiting confirmation', marker: '', cls: '' };
}

function updateSortDirectionButton() {
  if (sortDirectionBtn) {
    sortDirectionBtn.textContent = sortDirection === 'asc' ? '↑' : '↓';
  }
}

// -------------------------------------------------------------
// Submission page popup (iframe)
// -------------------------------------------------------------
// The default is a fallback, not a no-op. If the modal markup is missing this
// used to leave openSubmitModal swallowing every call, so the confirm prompt
// vanished without a trace — the exact failure this run exists to remove. Send
// the player to the portal page itself instead; it lands on the same screen.
let openSubmitModal = (opts) => {
  console.warn('Submit modal unavailable; navigating to the portal page instead.');
  window.location.href = (opts && opts.confirm) ? 'submit.html?confirm=1' : 'submit.html';
};

function setupSubmitModal() {
  const openBtn = document.getElementById('open-submit-btn');
  const modal = document.getElementById('submit-modal');
  const closeBtn = document.getElementById('submit-modal-close');
  const frame = document.getElementById('submit-modal-frame');
  if (!openBtn || !modal) return;
  // Always (re)load the portal so it opens back at the start (or in confirm mode).
  const open = (opts) => {
    opts = opts || {};
    // The language goes on the URL rather than being left for the iframe to
    // read out of localStorage. Same-origin storage does reach it, but storage
    // is the one signal that can be missing — Safari private browsing throws on
    // getItem outright — and a player who just switched the dashboard to
    // Portuguese must not have the form open in English. ?lang= is the highest
    // priority signal i18n.js has, so this is also the strongest way to say it.
    const params = new URLSearchParams();
    if (opts.confirm) params.set('confirm', '1');
    params.set('lang', I18nDom.lang());
    const target = 'submit.html?' + params.toString();
    try {
      if (frame.contentWindow && frame.src && frame.src !== 'about:blank') {
        frame.contentWindow.location.replace(target);
      } else {
        frame.src = target;
      }
    } catch (e) { frame.src = target; }
    modal.classList.add('visible');
    document.body.style.overflow = 'hidden';
  };
  openSubmitModal = open;
  const close = () => {
    modal.classList.remove('visible');
    document.body.style.overflow = '';
    loadLocalDefaultCSV(); // pick up any new submission made in the popup
  };
  window.closeSubmitModal = close; // callable from the submit iframe
  openBtn.addEventListener('click', open);
  if (closeBtn) closeBtn.addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.classList.contains('visible')) close();
  });

  // Auto-opening this popup — for a first-time visitor before the schedule is
  // out, or for confirmation after it is — is maybePromptConfirm's call alone.
  // It used to also happen here on a 900ms timer, which meant two independent
  // rules could both fire and the second would replace the first's screen.
}

// -------------------------------------------------------------
// Auto-size the player-name column to the widest row's content
// -------------------------------------------------------------
function autosizePlayerColumn() {
  const container = document.getElementById('gantt-rows-container');
  if (!container) return;
  const rows = container.querySelectorAll('.gantt-row .gantt-player-col');
  if (!rows.length) return;
  const root = document.documentElement;
  // Widen temporarily so nothing clips, then measure natural content width.
  // The name/meta wrappers stretch to fill, so sum their (content-sized) children.
  root.style.setProperty('--player-col-width', '1200px');
  const sumChildren = (el, gap) => {
    if (!el || !el.children.length) return 0;
    return [...el.children].reduce((a, c) => a + c.offsetWidth, 0) + (el.children.length - 1) * gap;
  };
  let max = 0;
  rows.forEach(col => {
    const avatar = col.querySelector('.player-row-avatar');
    const aw = avatar ? avatar.offsetWidth : 0;
    const nw = sumChildren(col.querySelector('.player-name-wrapper'), 8);
    const mw = sumChildren(col.querySelector('.player-meta-row'), 6);
    max = Math.max(max, aw + 14 + Math.max(nw, mw));
  });
  // + horizontal padding, clamped. Narrow (phone) screens get a smaller name
  // column so the timeline stays usable and the schedule can scroll sideways.
  const narrow = window.innerWidth < 640;
  const floor = narrow ? 120 : 200;
  const cap = narrow ? 185 : 460;
  const width = Math.min(Math.max(Math.ceil(max) + 22, floor), cap);
  root.style.setProperty('--player-col-width', width + 'px');
}

let _autosizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(_autosizeTimer);
  _autosizeTimer = setTimeout(autosizePlayerColumn, 150);
});

function updateSortSelectorVisibility() {
  const scheduledOption = sortSelector.querySelector('option[value="scheduled"]');
  if (scheduleModeActive) {
    if (!scheduledOption) {
      const opt = document.createElement('option');
      opt.value = 'scheduled';
      opt.textContent = t('sort.scheduled');
      const startOpt = sortSelector.querySelector('option[value="start"]');
      if (startOpt) {
        startOpt.after(opt);
      } else {
        sortSelector.insertBefore(opt, sortSelector.firstChild);
      }
    }
  } else {
    if (scheduledOption) {
      if (sortSelector.value === 'scheduled') {
        sortSelector.value = 'start';
        sortDirection = 'asc';
        updateSortDirectionButton();
      }
      scheduledOption.remove();
    }
  }
}

function saveSortStateForActiveMode() {
  const modeKey = scheduleModeActive ? 'schedule' : 'availability';
  localStorage.setItem(`sort_by_${modeKey}_mode`, sortSelector.value);
  localStorage.setItem(`sort_dir_${modeKey}_mode`, sortDirection);
}

function restoreSortStateForActiveMode() {
  const modeKey = scheduleModeActive ? 'schedule' : 'availability';
  const defaultSortBy = scheduleModeActive ? 'scheduled' : 'start';
  const defaultSortDir = 'asc';
  
  const sortBy = localStorage.getItem(`sort_by_${modeKey}_mode`) || defaultSortBy;
  const sortDir = localStorage.getItem(`sort_dir_${modeKey}_mode`) || defaultSortDir;
  
  sortSelector.value = sortBy;
  sortDirection = sortDir;
  updateSortDirectionButton();
}

// -------------------------------------------------------------
// Filters, Sorting, and Core Event Bindings
// -------------------------------------------------------------

function setupFilterEvents() {
  playerSearch.addEventListener('input', applyFiltersAndSort);
  
  allianceFilters.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    
    allianceFilters.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    activeAlliance = chip.dataset.alliance;
    applyFiltersAndSort();
  });
  
  tcFilters.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    
    tcFilters.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    activeTc = chip.dataset.tc;
    applyFiltersAndSort();
  });
  
  sortSelector.addEventListener('change', () => {
    const sortBy = sortSelector.value;
    if (sortBy === 'start' || sortBy === 'name' || sortBy === 'scheduled') {
      sortDirection = 'asc';
    } else {
      sortDirection = 'desc';
    }
    updateSortDirectionButton();
    saveSortStateForActiveMode();
    applyFiltersAndSort();
  });

  if (sortDirectionBtn) {
    sortDirectionBtn.addEventListener('click', () => {
      sortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
      updateSortDirectionButton();
      saveSortStateForActiveMode();
      applyFiltersAndSort();
    });
  }
  
  setupSubmitModal();

  if (pointsSettingsTrigger && pointsSettingsContent) {
    pointsSettingsTrigger.addEventListener('click', () => {
      pointsSettingsTrigger.classList.toggle('collapsed');
      pointsSettingsContent.classList.toggle('collapsed');
    });
  }

  // Mobile "Stats" dropdown (stat cards + Hourly Coverage Breakdown) —
  // collapsed by default, remembers open/closed state.
  const statsToggle = document.getElementById('stats-mobile-toggle');
  const statsPanelGroup = document.getElementById('stats-panel-group');
  if (statsToggle && statsPanelGroup) {
    const applyStatsState = (open) => {
      statsToggle.classList.toggle('collapsed', !open);
      statsPanelGroup.classList.toggle('collapsed', !open);
      statsToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    // Default collapsed; only open if the user previously chose to.
    applyStatsState(localStorage.getItem('kvk_stats_open') === '1');
    statsToggle.addEventListener('click', () => {
      const open = statsPanelGroup.classList.contains('collapsed');
      applyStatsState(open);
      localStorage.setItem('kvk_stats_open', open ? '1' : '0');
    });
  }

  [baseSpeedupInput, nobleAdvisorInput, kingSkillInput, baseTrainTimeInput, pointsPerTroopInput].forEach(input => {
    if (input) {
      input.addEventListener('input', () => {
        localStorage.setItem(input.id, input.type === 'checkbox' ? input.checked : input.value);
        applyFiltersAndSort();
      });
      input.addEventListener('change', () => {
        localStorage.setItem(input.id, input.type === 'checkbox' ? input.checked : input.value);
        applyFiltersAndSort();
      });
    }
  });

  // Schedule Mode Toggle
  scheduleModeToggle.addEventListener('change', (e) => {
    const prevModeActive = !e.target.checked;
    const prevModeKey = prevModeActive ? 'schedule' : 'availability';
    localStorage.setItem(`sort_by_${prevModeKey}_mode`, sortSelector.value);
    localStorage.setItem(`sort_dir_${prevModeKey}_mode`, sortDirection);

    scheduleModeActive = e.target.checked;
    localStorage.setItem('schedule_mode_active', scheduleModeActive);
    
    if (scheduleModeActive) {
      document.body.classList.add('schedule-mode-active');
      scheduleControlsPanel.style.display = 'block';
      unscheduledPanel.style.display = 'block';
      if (document.getElementById('history-panel')) document.getElementById('history-panel').style.display = 'block';
      if (document.getElementById('appointment-helper-panel')) document.getElementById('appointment-helper-panel').style.display = 'block';
      loadHistoryLog();
    } else {
      document.body.classList.remove('schedule-mode-active');
      scheduleControlsPanel.style.display = 'none';
      unscheduledPanel.style.display = 'none';
      if (document.getElementById('history-panel')) document.getElementById('history-panel').style.display = 'none';
      if (document.getElementById('appointment-helper-panel')) document.getElementById('appointment-helper-panel').style.display = 'none';
    }
    updateSortSelectorVisibility();
    restoreSortStateForActiveMode();
    applyFiltersAndSort();
  });

  // Scheduling Buttons
  autoScheduleBtn.addEventListener('click', runAutoScheduler);

  // Toggle: factor general speedups into auto-scheduler priority + points displays
  if (factorGeneralToggle) {
    factorGeneralToggle.addEventListener('change', () => {
      factorGeneralSpeedups = factorGeneralToggle.checked;
      localStorage.setItem('factor_general_speedups', factorGeneralSpeedups);
      applyFiltersAndSort();
    });
  }

  // Free appointment window: on/off plus its start and end, all remembered.
  if (freeWindowToggle && freeWindowStartSelect && freeWindowEndSelect) {
    const saveFreeWindow = () => {
      freeWindow = {
        enabled: freeWindowToggle.checked,
        start: parseInt(freeWindowStartSelect.value, 10),
        end: parseInt(freeWindowEndSelect.value, 10)
      };
      localStorage.setItem('free_window', JSON.stringify(freeWindow));
      syncFreeWindowControls();
      applyFiltersAndSort();
    };
    [freeWindowToggle, freeWindowStartSelect, freeWindowEndSelect].forEach(el => el.addEventListener('change', saveFreeWindow));
  }

  resetScheduleBtn.addEventListener('click', async () => {
    if (!requireEdit()) return;
    if (confirm('Are you sure you want to clear all assignments?')) {
      pushUndoState();
      playerAssignments = {};
      await saveSchedule('Cleared all assignments');
      applyFiltersAndSort();
    }
  });

  exportJsonBtn.addEventListener('click', () => {
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(playerAssignments, null, 2));
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute("download", "kingshot_schedule_state.json");
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  });

  importJsonInput.addEventListener('change', (e) => {
    if (!requireEdit()) return;
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async function(evt) {
      try {
        const parsed = JSON.parse(evt.target.result);
        if (typeof parsed === 'object' && parsed !== null) {
          pushUndoState();
          playerAssignments = parsed;
          await saveSchedule('Imported JSON schedule state');
          applyFiltersAndSort();
          alert('Schedule state imported successfully!');
        } else {
          alert('Invalid JSON file format.');
        }
      } catch (err) {
        alert('Failed to parse JSON file.');
      }
    };
    reader.readAsText(file);
  });

  exportCsvBtn.addEventListener('click', () => {
    let csvContent = "data:text/csv;charset=utf-8,";
    csvContent += "In-game Name,Alliance,TC Level,Scheduled Slot (UTC),Training Speedups (d),General Speedups (d),Points (Training),Points (w/ General),Confirmation Status\n";

    playersData.forEach(player => {
      const slot = playerAssignments[player.name];
      const scheduled = slot !== undefined && slot !== null;
      const timeStr = scheduled ? getSlotTimeRangeStr(slot) : "Unscheduled";
      const trainingDays = (player.speedupDays || 0);
      const generalDays = (player.generalSpeedupDays || 0);
      const ptsTraining = getPlayerPoints(player, false);
      const ptsWithGeneral = getPlayerPoints(player, true);
      const confLabel = scheduled ? getPlayerConfirmDetail(player).label : "";
      csvContent += `"${player.name}","${player.alliance}","${player.tcLevel}","${timeStr}",${trainingDays},${generalDays},${Math.round(ptsTraining)},${Math.round(ptsWithGeneral)},"${confLabel}"\n`;
    });
    
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", "kingshot_combat_schedule.csv");
    document.body.appendChild(link);
    link.click();
    link.remove();
  });
}

function loadSavedSettings() {
  const settingsKeys = ['base-speedup-pct', 'noble-advisor-checkbox', 'king-skill-checkbox', 'base-train-time', 'points-per-troop'];
  settingsKeys.forEach(id => {
    const val = localStorage.getItem(id);
    if (val !== null) {
      const el = document.getElementById(id);
      if (el) {
        if (el.type === 'checkbox') {
          el.checked = val === 'true';
        } else {
          el.value = val;
        }
      }
    }
  });

  // Restore "factor general speedups" toggle state
  factorGeneralSpeedups = localStorage.getItem('factor_general_speedups') === 'true';
  if (factorGeneralToggle) factorGeneralToggle.checked = factorGeneralSpeedups;

  // Restore the free appointment window; anything unreadable falls back to 18:00-24:00.
  freeWindow = readStoredFreeWindow();
  syncFreeWindowControls();

  // Restore Schedule Mode State
  const savedMode = localStorage.getItem('schedule_mode_active');
  if (savedMode === 'true') {
    scheduleModeActive = true;
    scheduleModeToggle.checked = true;
    document.body.classList.add('schedule-mode-active');
    scheduleControlsPanel.style.display = 'block';
    unscheduledPanel.style.display = 'block';
    if (document.getElementById('history-panel')) document.getElementById('history-panel').style.display = 'block';
    if (document.getElementById('appointment-helper-panel')) document.getElementById('appointment-helper-panel').style.display = 'block';
    loadHistoryLog();
  }
  updateSortSelectorVisibility();
  restoreSortStateForActiveMode();
}

function loadLocalDefaultCSV() {
  // Attempt to fetch the server name first, then fallback to original name
  fetch('combat_day_answers.csv')
    .then(response => {
      if (response.ok) return response;
      return fetch('1522 KvK 4 Combat Day  (Answers) - Answers.csv');
    })
    .then(response => {
      if (!response.ok) throw new Error('Default CSV not found');
      return response.text();
    })
    .then(csvText => {
      loadCSVData(csvText);
    })
    .catch(err => {
      console.warn('Failed to fetch default CSV, attempting to load submissions only:', err);
      // Even if the default CSV is completely missing, load the website submissions!
      loadCSVData('');
    });
}

function applyFiltersAndSort() {
  const searchQuery = playerSearch.value.trim().toLowerCase();
  
  filteredPlayers = playersData.filter(player => {
    if (searchQuery && !player.name.toLowerCase().includes(searchQuery)) {
      return false;
    }
    
    if (activeAlliance !== 'ALL' && player.allianceKey !== activeAlliance) {
      return false;
    }
    
    if (activeTc !== 'ALL') {
      const tc = player.tcLevel.toUpperCase();
      if (activeTc === 'TG5') {
        if (!tc.includes('TG5')) return false;
      } else if (activeTc === 'TG4') {
        if (!tc.includes('TG4')) return false;
      } else if (activeTc === 'TG3') {
        if (!tc.includes('TG3')) return false;
      } else if (activeTc === 'TG2') {
        if (!tc.includes('TG2')) return false;
      } else if (activeTc === 'TG1') {
        if (!tc.includes('TG1')) return false;
      } else if (activeTc === 'T10') {
        // Plain TC30 — no True-Gold sub-level yet (and not tagged TG#).
        if (!tc.includes('T10') && !(tc.includes('30') && !tc.includes('TG'))) return false;
      } else if (activeTc === 'T9') {
        if (!tc.includes('29') && !tc.includes('T9') && !tc.includes('BELOW') && !tc.includes('LESS')) return false;
      }
    }
    
    return true;
  });
  
  // Sort
  const sortBy = sortSelector.value;
  filteredPlayers.sort((a, b) => {
    let result = 0;
    
    if (sortBy === 'name') {
      result = a.name.localeCompare(b.name);
    } else if (sortBy === 'start') {
      const startA = a.intervals.length > 0 ? Math.min(...a.intervals.map(i => i.start)) : 999;
      const startB = b.intervals.length > 0 ? Math.min(...b.intervals.map(i => i.start)) : 999;
      if (startA !== startB) {
        result = startA - startB;
      } else {
        // Tie-breaker 1: Generated points (descending by default)
        const ptsA = getPlayerPoints(a, factorGeneralSpeedups);
        const ptsB = getPlayerPoints(b, factorGeneralSpeedups);
        if (ptsB !== ptsA) {
          return ptsB - ptsA;
        }
        // Tie-breaker 2: Player name (ascending by default)
        return a.name.localeCompare(b.name);
      }
    } else if (sortBy === 'speedups') {
      // Troop training speedups only
      result = getPlayerTrainingDays(a, false) - getPlayerTrainingDays(b, false);
    } else if (sortBy === 'speedups-general') {
      // Troop training + general speedups
      result = getPlayerTrainingDays(a, true) - getPlayerTrainingDays(b, true);
    } else if (sortBy === 'points') {
      // Estimated points from troop training speedups only
      result = getPlayerPoints(a, false) - getPlayerPoints(b, false);
    } else if (sortBy === 'points-general') {
      // Estimated points factoring in general speedups
      result = getPlayerPoints(a, true) - getPlayerPoints(b, true);
    } else if (sortBy === 'scheduled') {
      const slotA = playerAssignments[a.name];
      const slotB = playerAssignments[b.name];
      const hasA = slotA !== null && slotA !== undefined;
      const hasB = slotB !== null && slotB !== undefined;
      
      if (hasA && !hasB) return -1;
      if (!hasA && hasB) return 1;
      if (!hasA && !hasB) return a.name.localeCompare(b.name);
      
      if (slotA !== slotB) {
        return sortDirection === 'asc' ? slotA - slotB : slotB - slotA;
      }
      return a.name.localeCompare(b.name);
    }
    
    if (sortDirection === 'desc') {
      return -result;
    }
    return result;
  });
  
  renderDashboard();
}

// -------------------------------------------------------------
// Dashboard Rendering
// -------------------------------------------------------------

function formatDuration(hrs) {
  const h = Math.floor(hrs);
  const m = Math.round((hrs - h) * 60);
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function renderDashboard() {
  statTotalPlayers.textContent = playersData.length;
  statFilteredPlayers.textContent = t('dash.showing', { shown: filteredPlayers.length, total: playersData.length });
  
  let totalHoursSum = 0;
  let totalPointsSum = 0;
  
  const hourCounts = new Array(24).fill(0);
  const hourPlayers = Array.from({ length: 24 }, () => []);
  const unscheduledPlayersList = [];
  
  filteredPlayers.forEach(player => {
    totalPointsSum += getPlayerPoints(player, factorGeneralSpeedups);

    // Accumulate Unscheduled list
    if (scheduleModeActive) {
      const assigned = playerAssignments[player.name];
      if (assigned === undefined || assigned === null) {
        unscheduledPlayersList.push(player);
      }
    }
    
    if (scheduleModeActive) {
      // Heatmap in schedule mode is based on scheduled slot density
      const slot = playerAssignments[player.name];
      if (slot !== undefined && slot !== null) {
        const hr = Math.floor(slot / 2);
        hourCounts[hr]++;
        hourPlayers[hr].push(player);
      }
      
      // Still sum raw availability hours for general stats
      player.intervals.forEach(interval => {
        totalHoursSum += (interval.end - interval.start);
      });
    } else {
      player.intervals.forEach(interval => {
        totalHoursSum += (interval.end - interval.start);
        
        for (let h = 0; h < 24; h++) {
          if (interval.start < h + 1 && interval.end > h) {
            hourCounts[h]++;
            hourPlayers[h].push(player);
          }
        }
      });
    }
  });
  
  statTotalHours.textContent = formatDuration(totalHoursSum);
  statTotalPoints.textContent = formatPoints(totalPointsSum);
  
  // Update Unscheduled sidebar count & list
  if (scheduleModeActive) {
    unscheduledCount.textContent = unscheduledPlayersList.length;
    unscheduledListContainer.innerHTML = '';
    
    if (unscheduledPlayersList.length === 0) {
      unscheduledListContainer.innerHTML = '<div style="font-size:0.75rem;color:var(--text-muted);text-align:center;padding:1rem;">All players scheduled!</div>';
    } else {
      unscheduledPlayersList.forEach(player => {
        const item = document.createElement('div');
        item.className = 'unscheduled-item';
        const pts = getPlayerPoints(player, factorGeneralSpeedups);
        item.innerHTML = `
          <span>${player.name}</span>
          <span class="unscheduled-item-points">🏆 ${formatPoints(pts)}</span>
        `;
        unscheduledListContainer.appendChild(item);
      });
    }
  }
  
  // Find Peak Hour
  let peakHour = 0;
  let peakCount = 0;
  for (let h = 0; h < 24; h++) {
    if (hourCounts[h] > peakCount) {
      peakCount = hourCounts[h];
      peakHour = h;
    }
  }
  
  if (filteredPlayers.length > 0 && peakCount > 0) {
    const startStr = peakHour.toString().padStart(2, '0') + ':00';
    const endStr = ((peakHour + 1) % 24).toString().padStart(2, '0') + ':00';
    statPeakHour.textContent = `${startStr}-${endStr} UTC`;
    statPeakCount.textContent = t('dash.playersAvailable', { count: peakCount });
  } else {
    statPeakHour.textContent = '—';
    statPeakCount.textContent = t('dash.playersAvailable', { count: 0 });
  }
  
  // 2. Render Heatmap Bars
  heatmapBarsContainer.innerHTML = '';
  heatmapXLabelsContainer.innerHTML = '';
  
  const maxCount = Math.max(...hourCounts, 1);
  
  for (let h = 0; h < 24; h++) {
    const count = hourCounts[h];
    const pct = (count / maxCount) * 100;
    
    const wrapper = document.createElement('div');
    wrapper.className = 'heatmap-bar-wrapper';
    
    const bar = document.createElement('div');
    bar.className = 'heatmap-bar';
    bar.style.height = `${Math.max(pct, 4)}%`;
    
    if (h === peakHour && count > 0) {
      bar.style.background = 'linear-gradient(180deg, var(--accent) 0%, #fb7185 100%)';
    }
    
    const tooltip = document.createElement('div');
    tooltip.className = 'heatmap-tooltip';
    
    const pNames = hourPlayers[h].slice(0, 5).map(p => p.name).join(', ');
    const remaining = hourPlayers[h].length - 5;
    const pNamesList = escapeHtmlBasic(pNames) + (remaining > 0 ? ' ' + escapeHtmlBasic(t('dash.andMore', { count: remaining })) : '');
    
    const startStr = h.toString().padStart(2, '0') + ':00';
    const endStr = ((h + 1) % 24).toString().padStart(2, '0') + ':00';
    
    tooltip.innerHTML = `
      <div style="font-weight:600;margin-bottom:0.25rem;">${startStr} - ${endStr} UTC</div>
      <div style="color:var(--text-primary);font-weight:700;margin-bottom:0.25rem;">${escapeHtmlBasic(t(scheduleModeActive ? 'dash.playersScheduled' : 'dash.playersOnline', { count: count }))}</div>
      ${count > 0 ? `<div style="color:var(--text-secondary);font-size:0.65rem;">${pNamesList}</div>` : ''}
    `;
    
    wrapper.appendChild(bar);
    wrapper.appendChild(tooltip);
    heatmapBarsContainer.appendChild(wrapper);
    
    const xLabel = document.createElement('div');
    xLabel.className = 'heatmap-x-label';
    xLabel.textContent = h.toString().padStart(2, '0');
    heatmapXLabelsContainer.appendChild(xLabel);
  }
  
  // 3. Render Gantt Header (depending on mode)
  ganttHeaderTimeline.innerHTML = '';
  const totalColumns = scheduleModeActive ? 48 : 24;
  
  // In schedule mode the free appointment window is tinted on every row, so an
  // organizer can see which hours Auto Schedule will leave open.
  const freeSlotSet = new Set(scheduleModeActive ? activeFreeWindowSlots() : []);

  for (let s = 0; s < totalColumns; s++) {
    const cell = document.createElement('div');
    cell.className = freeSlotSet.has(s) ? 'gantt-time-cell free-window' : 'gantt-time-cell';
    
    if (scheduleModeActive) {
      // In 30m mode, cell label is every 1 hour (s % 2 === 0)
      if (s % 2 === 0) {
        cell.textContent = (s / 2).toString().padStart(2, '0') + ':00';
        cell.style.fontSize = '0.6rem';
        cell.style.color = 'var(--text-primary)';
      }
    } else {
      cell.textContent = s.toString().padStart(2, '0') + ':00';
    }
    
    ganttHeaderTimeline.appendChild(cell);
  }
  
  // 4. Render Gantt Rows
  ganttRowsContainer.innerHTML = '';
  
  if (filteredPlayers.length === 0) {
    ganttRowsContainer.innerHTML = `
      <div class="empty-state">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        <p>${escapeHtmlBasic(t('dash.noPlayersMatch'))}</p>
      </div>
    `;
    return;
  }
  
  filteredPlayers.forEach(player => {
    const row = document.createElement('div');
    row.className = 'gantt-row';
    
    const playerCol = document.createElement('div');
    playerCol.className = 'gantt-player-col';
    
    const contentWrapper = document.createElement('div');
    contentWrapper.className = 'gantt-player-col-content';
    
    const avatarImg = document.createElement('img');
    avatarImg.className = 'player-row-avatar';
    
    // The player's own avatar file if they have an ID, the silhouette if not.
    avatarImg.src = Avatars.avatarSrcFor(player.playerId, apiBase);
    Avatars.wireAvatar(avatarImg);
    avatarImg.alt = player.name;
    
    const textDetails = document.createElement('div');
    textDetails.className = 'player-text-details';
    
    const nameWrapper = document.createElement('div');
    nameWrapper.className = 'player-name-wrapper';
    
    const nameSpan = document.createElement('span');
    nameSpan.className = 'player-name';
    nameSpan.textContent = player.name;
    nameSpan.title = player.name;
    nameWrapper.appendChild(nameSpan);
    
    const allianceBadge = document.createElement('span');
    allianceBadge.className = `alliance-badge ${player.allianceKey.toLowerCase()}`;
    allianceBadge.textContent = player.allianceKey;
    nameWrapper.appendChild(allianceBadge);
    
    if (scheduleModeActive) {
      const assigned = playerAssignments[player.name];
      if (assigned === undefined || assigned === null) {
        // Yellow-tinted cell instead of a text badge (fits better in the row)
        row.classList.add('unscheduled-row');
        playerCol.title = t('dash.unscheduledTooltip');
      }
    }

    textDetails.appendChild(nameWrapper);
    
    const metaRow = document.createElement('div');
    metaRow.className = 'player-meta-row';

    const generalDays = player.generalSpeedupDays || 0;
    if (player.speedupDays > 0 || generalDays > 0) {
      const speedupsBadge = document.createElement('span');
      speedupsBadge.className = 'speedups-badge';
      speedupsBadge.textContent = `⚡ ${(player.speedupDays || 0).toFixed(1)}d`;
      speedupsBadge.title = t('dash.trainingSpeedupsTip');
      metaRow.appendChild(speedupsBadge);

      if (generalDays > 0) {
        const generalBadge = document.createElement('span');
        // Subdued (gray) unless the schedule is being weighted by general speedups.
        generalBadge.className = 'speedups-badge general-speedups-badge' + (factorGeneralSpeedups ? ' general-active' : '');
        generalBadge.textContent = `+${generalDays.toFixed(1)}d`;
        generalBadge.title = t('dash.generalSpeedupsTip');
        metaRow.appendChild(generalBadge);
      }

      const pointsVal = getPlayerPoints(player, factorGeneralSpeedups);
      const pointsBadge = document.createElement('span');
      pointsBadge.className = 'points-badge';
      pointsBadge.textContent = `🏆 ${formatPoints(pointsVal)}`;
      const withGenNote = generalDays > 0
        ? '\n' + t('dash.withGeneralTip', { points: fmtPoints(getPlayerPoints(player, true)) }) +
          '\n' + t('dash.trainingOnlyTip', { points: fmtPoints(getPlayerPoints(player, false)) })
        : '';
      pointsBadge.title = t('dash.estPointsTip', { points: fmtPoints(pointsVal) }) + withGenNote;
      metaRow.appendChild(pointsBadge);
    }
    
    textDetails.appendChild(metaRow);
    contentWrapper.appendChild(avatarImg);
    contentWrapper.appendChild(textDetails);
    playerCol.appendChild(contentWrapper);
    row.appendChild(playerCol);
    
    const timelineCol = document.createElement('div');
    timelineCol.className = 'gantt-timeline-col';
    
    // Render timeline dividers
    for (let s = 0; s < totalColumns; s++) {
      const div = document.createElement('div');
      div.className = freeSlotSet.has(s) ? 'gantt-time-cell free-window' : 'gantt-time-cell';
      
      if (scheduleModeActive) {
        div.dataset.slot = s;
        div.dataset.playerName = player.name;
        div.addEventListener('click', async (e) => {
          if (!requireEdit()) return;
          const slot = parseInt(e.currentTarget.dataset.slot, 10);
          const name = e.currentTarget.dataset.playerName;

          if (playerAssignments[name] === slot) return;
          
          let occupiedBy = null;
          for (let otherName in playerAssignments) {
            if (playerAssignments[otherName] === slot && otherName !== name) {
              occupiedBy = otherName;
              break;
            }
          }
          
          if (occupiedBy) {
            if (!confirm(`Slot ${getSlotTimeRangeStr(slot)} is already occupied by ${occupiedBy}. Do you want to overwrite it and schedule ${name} instead?`)) {
              return;
            }
            pushUndoState();
            playerAssignments[occupiedBy] = null;
          } else {
            pushUndoState();
          }
          
          playerAssignments[name] = slot;
          await saveSchedule(`Scheduled ${name} at ${getSlotTimeRangeStr(slot)}`);
          applyFiltersAndSort();
        });
      }
      
      timelineCol.appendChild(div);
    }
    
    const barsOverlay = document.createElement('div');
    barsOverlay.className = 'gantt-bars-container';
    
    // Draw availability backdrop in schedule mode, or standard bars in availability mode
    const scaleFactor = scheduleModeActive ? 0.5 : 1; // 30m slots (2 per hour) vs 1h slots
    const cellWidth = scheduleModeActive ? 36 : 60;
    
    player.intervals.forEach(interval => {
      const barItem = document.createElement('div');
      barItem.className = `gantt-bar-item ${player.allianceKey.toLowerCase()}`;
      
      // Calculate coordinates
      const leftPx = interval.start * (scheduleModeActive ? 72 : 60); // normalized start time px
      const widthPx = (interval.end - interval.start) * (scheduleModeActive ? 72 : 60);
      
      barItem.style.left = `${leftPx}px`;
      barItem.style.width = `${widthPx}px`;
      
      if (!scheduleModeActive) {
        const startStr = Math.floor(interval.start).toString().padStart(2, '0') + ':' + Math.round((interval.start % 1) * 60).toString().padStart(2, '0');
        const endStr = Math.floor(interval.end).toString().padStart(2, '0') + ':' + Math.round((interval.end % 1) * 60).toString().padStart(2, '0');
        
        const pointsVal = getPlayerPoints(player, factorGeneralSpeedups);
        const genDays = player.generalSpeedupDays || 0;

        const tooltipHtml = `
          <div class="gantt-bar-tooltip-title">${esc(player.name)} (${esc(player.alliance)})</div>
          <div><strong>${esc(t('tip.tcLevel'))}:</strong> ${esc(player.tcLevel)}</div>
          <div><strong>${esc(t('tip.trainingSpeedups'))}:</strong> ${(player.speedupDays || 0).toFixed(1)}d</div>
          <div><strong>${esc(t('tip.generalSpeedups'))}:</strong> ${genDays.toFixed(1)}d</div>
          <div><strong>${esc(t('tip.estPoints'))}:</strong> ${fmtPoints(pointsVal)}${genDays > 0 ? ` <span style="color:#a5b4fc;">(${esc(t('tip.withGeneral', { points: fmtPoints(getPlayerPoints(player, true)) }))})</span>` : ''}</div>
          <div><strong>${esc(t('tip.preferred'))}:</strong> ${esc(player.rawPrefTime || '—')}</div>
          <div style="margin-top:0.35rem;border-top:1px solid var(--border-color);padding-top:0.25rem;color:#a5b4fc;font-weight:500;">
            <strong>${esc(t('tip.interval'))}:</strong> ${startStr} - ${endStr} UTC (${formatDuration(interval.end - interval.start)})
          </div>
        `;
        barItem.dataset.tooltipHtml = tooltipHtml.trim();
      }
      
      barsOverlay.appendChild(barItem);
    });
    
    // Draw Scheduled active slot in schedule mode
    if (scheduleModeActive) {
      const assignedSlot = playerAssignments[player.name];
      if (assignedSlot !== undefined && assignedSlot !== null) {
        const pill = document.createElement('div');
        
        // Check availability conflict
        const isConflict = !isPlayerAvailableForSlot(player, assignedSlot);
        const confirmDetail = getPlayerConfirmDetail(player);
        pill.className = `gantt-scheduled-pill ${player.allianceKey.toLowerCase()} ${isConflict ? 'conflict' : ''} ${confirmDetail.cls}`;

        // Identify the player for the right-click / long-press confirmation menu.
        const playerEmail = ((player.rawSubmission && player.rawSubmission.email) || '').trim();
        pill.dataset.playerId = player.playerId || '';
        pill.dataset.playerName = player.name;
        pill.dataset.confirmState = confirmDetail.state;
        pill.dataset.playerEmail = playerEmail;

        // Status marker (✓ confirmed, ✕ not available, ✉ emailed/awaiting)
        if (confirmDetail.marker) {
          const marker = document.createElement('span');
          marker.className = 'confirm-marker';
          marker.textContent = confirmDetail.marker;
          pill.appendChild(marker);
        }

        pill.style.left = `${assignedSlot * cellWidth}px`;
        pill.style.width = `${cellWidth}px`;
        
        const timeRangeStr = getSlotTimeRangeStr(assignedSlot);
        const pointsVal = getPlayerPoints(player, factorGeneralSpeedups);
        const genDays = player.generalSpeedupDays || 0;

        const tooltipHtml = `
          <div class="gantt-bar-tooltip-title">${esc(player.name)} (${esc(player.alliance)})</div>
          <div><strong>${esc(t('tip.scheduled'))}:</strong> ${timeRangeStr}</div>
          <div><strong>${esc(t('tip.estPoints'))}:</strong> ${fmtPoints(pointsVal)}${genDays > 0 ? ` <span style="color:#a5b4fc;">(${esc(t('tip.withGeneral', { points: fmtPoints(getPlayerPoints(player, true)) }))})</span>` : ''}</div>
          <div><strong>${esc(t('tip.tcLevel'))}:</strong> ${esc(player.tcLevel)}</div>
          <div><strong>${esc(t('tip.preferred'))}:</strong> ${esc(player.rawPrefTime || '—')}</div>
          ${playerEmail ? `<div><strong>${esc(t('tip.email'))}:</strong> ${esc(playerEmail)}</div>` : `<div style="color:#94a3b8;"><strong>${esc(t('tip.email'))}:</strong> ${esc(t('tip.noEmail'))}</div>`}
          ${confirmDetail.state === 'confirmed' ? `<div style="color:#34d399;font-weight:600;margin-top:0.25rem;">✓ ${esc(t('tip.confirmedByPlayer'))}</div>` : ''}
          ${confirmDetail.state === 'unavailable' ? `<div style="color:#f87171;font-weight:600;margin-top:0.25rem;">✕ ${esc(t('tip.markedNotAvailable'))}</div>` : ''}
          ${confirmDetail.state === 'emailed' ? `<div style="color:#fbbf24;font-weight:600;margin-top:0.25rem;">✉ ${esc(t('tip.emailedAwaiting'))}</div>` : ''}
          ${confirmDetail.state === 'pending' ? `<div style="color:#94a3b8;font-weight:500;margin-top:0.25rem;">◷ ${esc(t('tip.notEmailedAwaiting'))}</div>` : ''}
          ${isConflict ? `<div style="color:#f75d5d;font-weight:600;margin-top:0.25rem;">⚠️ ${esc(t('tip.conflict'))}</div>` : ''}
          <div style="margin-top:0.35rem;border-top:1px solid var(--border-color);padding-top:0.25rem;color:var(--text-secondary);font-size:0.65rem;">
            ${esc(t('tip.clickToReschedule'))}
          </div>
        `;
        pill.dataset.tooltipHtml = tooltipHtml.trim();
        barsOverlay.appendChild(pill);
      }
    }
    
    timelineCol.appendChild(barsOverlay);
    row.appendChild(timelineCol);
    ganttRowsContainer.appendChild(row);
  });

  autosizePlayerColumn();
}

function positionTooltip(target, tooltipEl) {
  const targetRect = target.getBoundingClientRect();
  
  tooltipEl.style.display = 'block';
  const tooltipRect = tooltipEl.getBoundingClientRect();
  const tooltipWidth = tooltipRect.width || 220;
  const tooltipHeight = tooltipRect.height || 140;
  
  // 1. Calculate horizontal center
  let left = targetRect.left + targetRect.width / 2 - tooltipWidth / 2;
  
  // Avoid left/right screen edges
  if (left < 10) {
    left = 10;
  }
  if (left + tooltipWidth > window.innerWidth - 10) {
    left = window.innerWidth - tooltipWidth - 10;
  }
  
  // 2. Calculate vertical position (default above the target)
  let top = targetRect.top - tooltipHeight - 8;
  
  // If tooltip would go off the top of the screen (or under the page header), render it below the target
  if (top < 85) {
    top = targetRect.bottom + 8;
  }
  
  tooltipEl.style.left = `${left}px`;
  tooltipEl.style.top = `${top}px`;
}

function setupTooltipEvents() {
  const globalTooltip = document.getElementById('gantt-global-tooltip');
  if (!globalTooltip) return;
  
  document.addEventListener('mouseover', (e) => {
    const target = e.target.closest('.gantt-bar-item, .gantt-scheduled-pill');
    if (target && target.dataset.tooltipHtml) {
      globalTooltip.innerHTML = target.dataset.tooltipHtml;
      globalTooltip.classList.add('visible');
      positionTooltip(target, globalTooltip);
    }
  });
  
  document.addEventListener('mouseout', (e) => {
    const target = e.target.closest('.gantt-bar-item, .gantt-scheduled-pill');
    if (target) {
      globalTooltip.classList.remove('visible');
      globalTooltip.style.display = 'none';
    }
  });
  
  if (ganttViewport) {
    ganttViewport.addEventListener('scroll', () => {
      globalTooltip.classList.remove('visible');
      globalTooltip.style.display = 'none';
    });
  }
  
  window.addEventListener('scroll', () => {
    globalTooltip.classList.remove('visible');
    globalTooltip.style.display = 'none';
  });
}

// -------------------------------------------------------------
// Manual confirmation context menu (right-click / long-press on a
// scheduled pill). Editor-only. Lets an organizer mark a player
// confirmed / not-available / clear — an override that writes only the
// confirmation record (no email, no schedule change).
// -------------------------------------------------------------

let confirmMenuEl = null;

function escapeHtmlBasic(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function closeConfirmMenu() {
  if (confirmMenuEl) {
    confirmMenuEl.remove();
    confirmMenuEl = null;
  }
}

function openConfirmMenu(pill, clientX, clientY) {
  closeConfirmMenu();
  const playerId = pill.dataset.playerId;
  const playerName = pill.dataset.playerName || 'this player';
  const current = pill.dataset.confirmState || 'pending';
  const playerEmail = (pill.dataset.playerEmail || '').trim();
  if (!playerId) return; // legacy players without an ID can't be tracked

  const menu = document.createElement('div');
  menu.className = 'confirm-context-menu';

  const header = document.createElement('div');
  header.className = 'ccm-header';
  header.textContent = playerName;
  menu.appendChild(header);

  const options = [
    { status: 'confirmed', label: '✓ Mark confirmed', cls: 'ccm-confirm' },
    { status: 'unavailable', label: '✕ Mark not available', cls: 'ccm-decline' },
    { status: 'pending', label: '◷ Clear confirmation', cls: 'ccm-clear' },
  ];
  options.forEach(opt => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'ccm-item ' + opt.cls + (current === opt.status ? ' ccm-active' : '');
    item.textContent = opt.label + (current === opt.status ? '  •' : '');
    item.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeConfirmMenu();
      setPlayerConfirmation(playerId, opt.status, playerName);
    });
    menu.appendChild(item);
  });

  // Manual "send their time email" — only when the player has an email on file.
  const emailItem = document.createElement('button');
  emailItem.type = 'button';
  emailItem.className = 'ccm-item ccm-email';
  if (playerEmail) {
    emailItem.textContent = '✉ Send time email';
    emailItem.title = playerEmail;
    emailItem.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeConfirmMenu();
      sendPlayerTimeEmail(playerId, playerName, playerEmail);
    });
  } else {
    emailItem.textContent = '✉ No email on file';
    emailItem.disabled = true;
    emailItem.classList.add('ccm-active');
  }
  menu.appendChild(emailItem);

  // Copy the in-game player ID (for searching them in-game). Label shows the ID
  // so it's visible at a glance.
  const idItem = document.createElement('button');
  idItem.type = 'button';
  idItem.className = 'ccm-item ccm-copyid';
  idItem.textContent = `⧉ Copy ID: ${playerId}`;
  idItem.title = `Copy player ID ${playerId}`;
  idItem.addEventListener('click', (ev) => {
    ev.stopPropagation();
    copyPlayerId(playerId, idItem);
  });
  menu.appendChild(idItem);

  // Position within viewport (flip if it would overflow the edges).
  menu.style.visibility = 'hidden';
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  let left = clientX;
  let top = clientY;
  if (left + rect.width > window.innerWidth - 8) left = window.innerWidth - rect.width - 8;
  if (top + rect.height > window.innerHeight - 8) top = window.innerHeight - rect.height - 8;
  menu.style.left = Math.max(8, left) + 'px';
  menu.style.top = Math.max(8, top) + 'px';
  menu.style.visibility = 'visible';
  confirmMenuEl = menu;
}

async function setPlayerConfirmation(playerId, status, playerName) {
  if (!requireEdit()) return;
  try {
    const res = await fetch(apiBase + '/api/admin/set-confirmation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ playerId, status }),
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || !result.success) {
      alert(result.message || 'Could not update confirmation.');
      return;
    }
    // Refresh confirmation records and re-render so the marker updates.
    await fetchConfirmations();
    applyFiltersAndSort();
    const verb = status === 'confirmed' ? 'confirmed'
      : (status === 'unavailable' ? 'marked not available' : 'confirmation cleared');
    if (typeof setAdminStatus === 'function') setAdminStatus(`${playerName}: ${verb}.`, false);
  } catch (e) {
    alert('Network error updating confirmation.');
  }
}

async function sendPlayerTimeEmail(playerId, playerName, playerEmail) {
  if (!requireEdit()) return;
  if (!confirm(`Send the scheduled-time email to ${playerName} at ${playerEmail}?`)) return;
  try {
    const res = await fetch(apiBase + '/api/admin/send-one-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ playerId }),
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || !result.success) {
      alert(result.message || 'Could not send email.');
      return;
    }
    // Refresh so the ✉ "emailed" marker appears.
    await fetchConfirmations();
    applyFiltersAndSort();
    if (typeof setAdminStatus === 'function') setAdminStatus(`Emailed ${playerName} (${result.email}).`, false);
  } catch (e) {
    alert('Network error sending email.');
  }
}

// Copy a player ID to the clipboard. Uses the async Clipboard API when available
// (needs a secure context + user gesture — the click provides both), and falls
// back to a hidden textarea + execCommand for older Safari. Does NOT close the
// menu, so the organizer can glance at the ID and copy again if needed; shows a
// brief "Copied!" confirmation on the item itself.
async function copyPlayerId(playerId, itemEl) {
  const flash = (msg) => {
    if (!itemEl) return;
    const original = `⧉ Copy ID: ${playerId}`;
    itemEl.textContent = msg;
    setTimeout(() => { if (itemEl.isConnected) itemEl.textContent = original; }, 1200);
  };
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(playerId);
      flash('✓ Copied!');
      return;
    }
  } catch (e) { /* fall through to legacy path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = playerId;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    flash(ok ? '✓ Copied!' : `ID: ${playerId}`);
  } catch (e) {
    flash(`ID: ${playerId}`);
  }
}

// Resolve the scheduled pill for a right-click / long-press at a given point.
// We DON'T trust e.target alone: near the red current-time line, Safari can report
// the line/badge as the target even though it's pointer-events:none, and that
// element isn't inside a .gantt-row. So we fall back to hit-testing by geometry —
// find the scheduled player row whose box contains the click's x/y — which works
// regardless of what element captured the event.
function pillForContextEvent(target, clientX, clientY) {
  if (target && target.closest) {
    const direct = target.closest('.gantt-scheduled-pill');
    if (direct) return direct;
    const row = target.closest('.gantt-row');
    if (row && !row.classList.contains('header')) {
      const p = row.querySelector('.gantt-scheduled-pill');
      if (p) return p;
    }
  }
  // Geometric fallback: which scheduled-player row contains this point?
  const rows = document.querySelectorAll('#gantt-rows-container .gantt-row');
  for (const row of rows) {
    const r = row.getBoundingClientRect();
    if (clientY >= r.top && clientY <= r.bottom && clientX >= r.left && clientX <= r.right) {
      return row.querySelector('.gantt-scheduled-pill'); // null if that row isn't scheduled
    }
  }
  return null;
}

// Temporary diagnostic: load the page with ?ctxdebug=1 to see, on every
// right-click, exactly what element was hit and whether a scheduled row/pill was
// resolved. Shows a small on-screen readout (no console needed).
const CTX_DEBUG = /(?:^|[?&])ctxdebug/.test(location.search);
function showCtxDebug(e, pill) {
  let box = document.getElementById('ctx-debug-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'ctx-debug-box';
    box.style.cssText = 'position:fixed;bottom:8px;left:8px;z-index:99999;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:8px;padding:8px 10px;font:12px/1.4 monospace;max-width:92vw;white-space:pre-wrap;box-shadow:0 6px 20px rgba(0,0,0,.5)';
    document.body.appendChild(box);
  }
  const target = e.target;
  const tDesc = target ? (target.tagName + (target.className && typeof target.className === 'string' ? '.' + target.className.trim().split(/\s+/).join('.') : '')) : 'null';
  const rows = document.querySelectorAll('#gantt-rows-container .gantt-row');
  let geoRow = null;
  rows.forEach(row => {
    const r = row.getBoundingClientRect();
    if (e.clientY >= r.top && e.clientY <= r.bottom && e.clientX >= r.left && e.clientX <= r.right && !geoRow) geoRow = row;
  });
  box.textContent =
    `canEdit: ${canEdit}\n` +
    `target: ${tDesc.slice(0,80)}\n` +
    `geo row matched: ${geoRow ? (geoRow.querySelector('.player-name') ? geoRow.querySelector('.player-name').textContent : 'yes') : 'NONE'}\n` +
    `pill resolved: ${pill ? 'YES → ' + (pill.dataset.playerName||'?') : 'no'}\n` +
    `click xy: ${Math.round(e.clientX)},${Math.round(e.clientY)}`;
}

function setupConfirmContextMenu() {
  // Desktop right-click. Capture phase so no inner handler can pre-empt it.
  document.addEventListener('contextmenu', (e) => {
    const pill = pillForContextEvent(e.target, e.clientX, e.clientY);
    if (CTX_DEBUG) showCtxDebug(e, pill);
    if (!canEdit) return; // viewers get the normal browser menu / nothing
    if (!pill) return;
    e.preventDefault();
    openConfirmMenu(pill, e.clientX, e.clientY);
  }, true);

  // Touch long-press (tap and hold).
  let pressTimer = null;
  let pressPill = null;
  const cancelPress = () => {
    if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    pressPill = null;
  };
  document.addEventListener('touchstart', (e) => {
    if (!canEdit) return;
    const touch = e.touches[0];
    const x = touch.clientX, y = touch.clientY;
    const pill = pillForContextEvent(e.target, x, y);
    if (!pill) return;
    pressPill = pill;
    pressTimer = setTimeout(() => {
      pressTimer = null;
      if (pressPill === pill) openConfirmMenu(pill, x, y);
    }, 500);
  }, { passive: true });
  document.addEventListener('touchmove', cancelPress, { passive: true });
  document.addEventListener('touchend', cancelPress, { passive: true });
  document.addEventListener('touchcancel', cancelPress, { passive: true });

  // Dismiss the menu on any outside interaction.
  document.addEventListener('click', (e) => {
    if (confirmMenuEl && !e.target.closest('.confirm-context-menu')) closeConfirmMenu();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeConfirmMenu(); });
  window.addEventListener('scroll', closeConfirmMenu, true);
  window.addEventListener('resize', closeConfirmMenu);
}

// -------------------------------------------------------------
// Live Follower Tool & Clock Loop
// -------------------------------------------------------------

function updateUTCIndicator() {
  const table = document.getElementById('gantt-table');
  if (!table) return;
  
  let line = document.getElementById('gantt-utc-line');
  let badge = document.getElementById('gantt-utc-badge');
  
  if (!line) {
    line = document.createElement('div');
    line.id = 'gantt-utc-line';
    line.className = 'gantt-time-indicator-line';
    table.appendChild(line);
  }
  if (!badge) {
    badge = document.createElement('div');
    badge.id = 'gantt-utc-badge';
    badge.className = 'gantt-time-indicator-badge';
    table.appendChild(badge);
  }
  
  const now = new Date();
  // Combat Day is a Thursday. On any other day the line would sit over a
  // player's slot and read as "this is happening now", so it is not drawn.
  if (!KvkScheduling.isCombatDay(now)) {
    line.style.display = 'none';
    badge.style.display = 'none';
    return;
  }
  line.style.display = '';
  badge.style.display = '';

  const currentHours = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;

  const cellWidth = scheduleModeActive ? 36 : 60;
  const slotsPerHour = scheduleModeActive ? 2 : 1;
  const pixelsPerHour = cellWidth * slotsPerHour;
  const colW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--player-col-width')) || 310;
  const leftOffset = colW + currentHours * pixelsPerHour; // sticky player column width
  
  line.style.left = `${leftOffset}px`;
  badge.style.left = `${leftOffset}px`;
  
  const utcTimeStr = now.getUTCHours().toString().padStart(2, '0') + ':' + now.getUTCMinutes().toString().padStart(2, '0') + ':' + now.getUTCSeconds().toString().padStart(2, '0');
  badge.textContent = utcTimeStr;
}

// The follower panel between Combat Days: a countdown to Thursday 00:00 UTC
// and whoever opens the day, instead of a live clock that is pointing at the
// wrong day of the week.
function renderPreCombatDayPanel(now) {
  const panel = document.getElementById('appointment-helper-panel');
  if (panel) panel.classList.add('pre-combat-day');

  const msToGo = KvkScheduling.msUntilCombatDay(now);
  const startsAt = new Date(now.getTime() + msToGo);

  // The badge says WHEN, the timer says HOW LONG — saying both twice is what
  // the first cut of this did.
  const utcClock = document.getElementById('live-utc-clock');
  if (utcClock) {
    const when = startsAt.toLocaleDateString(I18nDom.lang(), {
      timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric'
    });
    utcClock.textContent = `${when}, 00:00 UTC`;
  }

  const activeLabel = document.getElementById('active-block-label');
  if (activeLabel) activeLabel.textContent = t('dash.waitingForCombatDay');

  const activeProfile = document.getElementById('active-player-profile');
  const activeTimer = document.getElementById('active-player-timer');
  if (activeProfile) activeProfile.innerHTML = `<span class="no-player-text">${esc(t('dash.combatDayNotStarted'))}</span>`;
  if (activeTimer) activeTimer.textContent = t('dash.toGo', { time: KvkScheduling.formatCountdown(msToGo) });

  // "Up next" is still true on a Tuesday: it is whoever opens the day.
  let firstSlot = -1;
  let firstPlayer = null;
  for (let name in playerAssignments) {
    const slot = playerAssignments[name];
    if (slot === null || slot === undefined) continue;
    if (firstSlot === -1 || slot < firstSlot) {
      firstSlot = slot;
      firstPlayer = name;
    }
  }

  const nextProfile = document.getElementById('next-player-profile');
  const nextTimeIn = document.getElementById('next-player-time-in');
  setFollowerPlayerCard(nextProfile, firstPlayer);
  if (nextTimeIn) {
    nextTimeIn.textContent = firstSlot === -1
      ? 'In --:--'
      : t('dash.opensThursday', { clock: `${pad2Utc(Math.floor(firstSlot / 2))}:${pad2Utc((firstSlot % 2) * 30)}` });
  }

  // Nobody is active, so no row is.
  document.querySelectorAll('.gantt-row.active-player-row')
    .forEach(row => row.classList.remove('active-player-row'));
}

function pad2Utc(n) {
  return n.toString().padStart(2, '0');
}

// The avatar + name + alliance badge card the follower panel shows for a player.
//
// The <img> carries data-avatar-fallback rather than an inline onerror= — see
// avatars.js. Anything that writes this string into the DOM must call
// setFollowerPlayerCard (below) rather than assigning innerHTML itself, or the
// fallback is never wired and a missing avatar stays a broken-image icon.
function renderFollowerPlayerCard(name) {
  const pData = playersData.find(p => p.name === name) || { name };
  const avatarSrc = Avatars.avatarSrcFor(pData.playerId, apiBase);
  return `
      <img src="${avatarSrc}" data-avatar-fallback alt="${name}">
      <div>
        <div class="player-name-text">${name}</div>
        <span class="alliance-badge ${pData.allianceKey ? pData.allianceKey.toLowerCase() : 'other'}">${pData.allianceKey || 'OTHER'}</span>
      </div>
    `;
}

// Put a follower card (or the "None" placeholder) into a panel, with the avatar
// fallback wired. The one entry point, so the wiring cannot be forgotten.
function setFollowerPlayerCard(container, name) {
  if (!container) return;
  container.innerHTML = name
    ? renderFollowerPlayerCard(name)
    : `<span class="no-player-text">None</span>`;
  Avatars.applyAvatarFallback(container);
}

function updateLiveFollowerPanel() {
  const panel = document.getElementById('appointment-helper-panel');
  if (!panel) return;

  // Only relevant once players are actually scheduled.
  const anyScheduled = Object.values(playerAssignments).some(v => v !== null && v !== undefined);
  if (!scheduleModeActive || !anyScheduled) {
    panel.style.display = 'none';
    return;
  }

  panel.style.display = 'block';

  const now = new Date();
  // Off Thursday there is no "currently active" player to follow — counting a
  // sleeping player down is worse than saying the day has not started yet.
  if (!KvkScheduling.isCombatDay(now)) {
    renderPreCombatDayPanel(now);
    return;
  }
  panel.classList.remove('pre-combat-day');
  const activeLabel = document.getElementById('active-block-label');
  if (activeLabel) activeLabel.textContent = t('dash.currentlyActive');

  const currentHours = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
  const currentMinutesTotal = currentHours * 60;
  const currentSlot = Math.floor(currentHours * 2);
  
  const utcClock = document.getElementById('live-utc-clock');
  if (utcClock) {
    const utcTimeStr = now.getUTCHours().toString().padStart(2, '0') + ':' + now.getUTCMinutes().toString().padStart(2, '0') + ':' + now.getUTCSeconds().toString().padStart(2, '0');
    utcClock.textContent = t('dash.slotLabel', { time: utcTimeStr, slot: currentSlot });
  }
  
  // 1. Current Active Player
  let activePlayer = null;
  for (let name in playerAssignments) {
    if (playerAssignments[name] === currentSlot) {
      activePlayer = name;
      break;
    }
  }
  
  const activeProfile = document.getElementById('active-player-profile');
  const activeTimer = document.getElementById('active-player-timer');
  
  if (activePlayer) {
    setFollowerPlayerCard(activeProfile, activePlayer);

    const slotEndMinutes = (currentSlot + 1) * 30;
    const remainingMinutes = slotEndMinutes - currentMinutesTotal;
    const remMinFloor = Math.floor(remainingMinutes);
    const remSec = Math.floor((remainingMinutes * 60) % 60);
    activeTimer.textContent = t('dash.remaining', {
      time: `${remMinFloor.toString().padStart(2, '0')}:${remSec.toString().padStart(2, '0')}`
    });
  } else {
    activeProfile.innerHTML = `<span class="no-player-text">${esc(t('dash.vacant'))}</span>`;
    activeTimer.textContent = `--:--`;
  }
  
  // 2. Next Appointment
  let nextSlot = -1;
  let nextPlayer = null;
  for (let i = 1; i <= 48; i++) {
    const checkSlot = (currentSlot + i) % 48;
    for (let name in playerAssignments) {
      if (playerAssignments[name] === checkSlot) {
        nextSlot = checkSlot;
        nextPlayer = name;
        break;
      }
    }
    if (nextPlayer) break;
  }
  
  const nextProfile = document.getElementById('next-player-profile');
  const nextTimeIn = document.getElementById('next-player-time-in');
  
  if (nextPlayer && nextSlot !== -1) {
    setFollowerPlayerCard(nextProfile, nextPlayer);

    let nextSlotStartMinutes = nextSlot * 30;
    let diffMinutes = nextSlotStartMinutes - currentMinutesTotal;
    if (diffMinutes < 0) {
      diffMinutes += 1440;
    }
    
    const diffHrs = Math.floor(diffMinutes / 60);
    const diffMins = Math.floor(diffMinutes % 60);
    const diffSecs = Math.floor((diffMinutes * 60) % 60);
    
    const timeStr = diffHrs > 0
      ? t('dash.inHm', { hours: diffHrs, minutes: diffMins })
      : t('dash.inMs', { minutes: diffMins, seconds: diffSecs });
    
    const slotStartHour = Math.floor(nextSlotStartMinutes / 60).toString().padStart(2, '0');
    const slotStartMin = (nextSlotStartMinutes % 60).toString().padStart(2, '0');
    nextTimeIn.textContent = t('dash.atUtc', { time: timeStr, clock: `${slotStartHour}:${slotStartMin}` });
  } else {
    nextProfile.innerHTML = `<span class="no-player-text">${esc(t('common.none'))}</span>`;
    nextTimeIn.textContent = `In --:--`;
  }
  
  // 3. Highlight rows
  const rows = document.querySelectorAll('.gantt-row:not(.header)');
  rows.forEach(row => {
    const nameSpan = row.querySelector('.player-name');
    if (nameSpan) {
      const rowName = nameSpan.textContent.trim();
      if (rowName === activePlayer) {
        row.classList.add('active-player-row');
      } else {
        row.classList.remove('active-player-row');
      }
    }
  });
}

// -------------------------------------------------------------
// Revision History Log
// -------------------------------------------------------------

async function loadHistoryLog() {
  if (!scheduleModeActive) return;
  const container = document.getElementById('history-list-container');
  if (!container) return;
  
  try {
    const res = await fetch(apiBase + '/api/schedule-history');
    if (res.ok) {
      const history = await res.json();
      container.innerHTML = '';
      if (history.length === 0) {
        container.innerHTML = '<div style="font-size:0.7rem;color:var(--text-muted);text-align:center;padding:0.5rem;">No revisions yet.</div>';
        return;
      }
      history.reverse().forEach(entry => {
        const item = document.createElement('div');
        item.className = 'history-item';
        
        const timestampDate = new Date(entry.timestamp);
        const timeStr = timestampDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        const dateStr = timestampDate.toLocaleDateString([], { month: 'short', day: 'numeric' });
        
        item.innerHTML = `
          <div class="history-item-header">
            <span>${dateStr} ${timeStr}</span>
            <strong style="color:var(--primary);">${entry.editorName}</strong>
          </div>
          <div class="history-item-desc">${entry.action}</div>
          <button class="history-revert-btn" data-id="${entry.id}">Revert</button>
        `;
        
        item.querySelector('.history-revert-btn').addEventListener('click', async (e) => {
          const id = e.currentTarget.dataset.id;
          if (confirm('Are you sure you want to revert to this revision?')) {
            await revertSchedule(id);
          }
        });
        
        container.appendChild(item);
      });
    }
  } catch (e) {
    console.error('Failed to load schedule history:', e);
  }
}

async function revertSchedule(revId) {
  if (!requireEdit()) return;
  const editorName = (editorNicknameInput && editorNicknameInput.value) ? editorNicknameInput.value.trim() : '';
  try {
    const res = await fetch(apiBase + '/api/schedule-revert', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: revId,
        editorName
      })
    });
    if (res.ok) {
      const result = await res.json();
      if (result.success) {
        pushUndoState();
        playerAssignments = result.assignments || {};
        applyFiltersAndSort();
        loadHistoryLog();
      } else {
        alert('Revert failed: ' + result.message);
      }
    }
  } catch (e) {
    console.error('Error during revert:', e);
  }
}

// -------------------------------------------------------------
// Per-Alliance Plain Text Exporter
// -------------------------------------------------------------

function generateAllianceSchedules(formatMode = 'individual') {
  const allianceSchedules = {};
  const alliances = ['GBM', 'BFF', 'TSR', 'KNR', 'OTHER'];
  
  alliances.forEach(all => {
    const scheduledPlayers = playersData.filter(p => {
      const slot = playerAssignments[p.name];
      return p.allianceKey === all && slot !== undefined && slot !== null;
    });
    
    scheduledPlayers.sort((a, b) => playerAssignments[a.name] - playerAssignments[b.name]);
    
    if (scheduledPlayers.length === 0) {
      allianceSchedules[all] = `No players from ${all === 'BFF' ? 'BFF' : all === 'OTHER' ? 'other alliances' : all} scheduled yet.`;
      return;
    }
    
    let text = `=== ${all === 'BFF' ? 'BFF' : all === 'OTHER' ? 'OTHER ALLIANCES' : all} COMBAT DAY SCHEDULE ===\n`;
    text += `Please set an alarm leading up to this time so you don't miss it!\n\n`;
    
    scheduledPlayers.forEach((p, idx) => {
      const s = playerAssignments[p.name];
      const sh = Math.floor((s * 30) / 60).toString().padStart(2, '0');
      const sm = ((s * 30) % 60).toString().padStart(2, '0');
      const eh = Math.floor(((s + 1) * 30) / 60).toString().padStart(2, '0');
      const em = (((s + 1) * 30) % 60).toString().padStart(2, '0');
      
      let localStr = "";
      if (p.timeZone) {
        try {
          const todayStr = new Date().toISOString().split('T')[0];
          const utcStart = new Date(`${todayStr}T${sh}:${sm}:00Z`);
          const utcEnd = new Date(`${todayStr}T${eh}:${em}:00Z`);
          
          const fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: p.timeZone,
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
          });
          const localStart = fmt.format(utcStart);
          const localEnd = fmt.format(utcEnd);
          localStr = ` (${localStart} - ${localEnd} ${p.timeZone.split('/').pop().replace('_', ' ')})`;
        } catch (err) {}
      }
      
      const cd = getPlayerConfirmDetail(p);
      const confTag = cd.state === 'confirmed' ? ' [✅ confirmed]'
        : cd.state === 'unavailable' ? ' [❌ not available]'
        : cd.state === 'emailed' ? ' [✉ emailed, awaiting]'
        : ' [⏳ awaiting]';

      if (formatMode === 'individual') {
        text += `${idx + 1}. ${p.name}: ${sh}:${sm} - ${eh}:${em} UTC${localStr}${confTag}\n`;
        text += `   * Reminder: Please set an alarm leading up to this time so you don't miss it!\n\n`;
      } else {
        text += `${idx + 1}. ${p.name}: ${sh}:${sm} - ${eh}:${em} UTC${localStr}${confTag}\n`;
      }
    });
    
    allianceSchedules[all] = text;
  });
  
  return allianceSchedules;
}

let activeExportAlliance = 'GBM';
let activeExportFormat = 'individual';
let allExportTexts = {};

function openAllianceExportModal() {
  if (!exportModal) return;
  
  allExportTexts = generateAllianceSchedules(activeExportFormat);
  exportModal.classList.add('visible');
  
  // Sync format buttons
  const exportFormatIndividual = document.getElementById('export-format-individual');
  const exportFormatAlliance = document.getElementById('export-format-alliance');
  if (exportFormatIndividual && exportFormatAlliance) {
    if (activeExportFormat === 'individual') {
      exportFormatIndividual.classList.add('active');
      exportFormatAlliance.classList.remove('active');
    } else {
      exportFormatAlliance.classList.add('active');
      exportFormatIndividual.classList.remove('active');
    }
  }
  
  // Render tabs
  const alliances = ['GBM', 'BFF', 'TSR', 'KNR', 'OTHER'];
  exportTabsContainer.innerHTML = '';
  
  alliances.forEach(all => {
    const tab = document.createElement('button');
    tab.className = `modal-tab-btn ${all === activeExportAlliance ? 'active' : ''}`;
    tab.textContent = all === 'BFF' ? 'BFF' : all === 'OTHER' ? 'Others' : all;
    tab.dataset.alliance = all;
    
    tab.addEventListener('click', (e) => {
      activeExportAlliance = e.currentTarget.dataset.alliance;
      document.querySelectorAll('.modal-tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.alliance === activeExportAlliance);
      });
      exportTextArea.value = allExportTexts[activeExportAlliance];
    });
    
    exportTabsContainer.appendChild(tab);
  });
  
  exportTextArea.value = allExportTexts[activeExportAlliance];
}

// -------------------------------------------------------------
// Authentication & Edit Gating
// -------------------------------------------------------------

async function fetchAuthState() {
  try {
    const res = await fetch(apiBase + '/api/me', { credentials: 'include' });
    if (res.ok) {
      authState = await res.json();
    }
  } catch (e) {
    console.warn('Failed to fetch auth state:', e);
  }
  // If this Google account is linked to a player submission, restore their
  // player info on this device (prefill ID, treat as a returning player).
  if (authState.linkedPlayerId) {
    try {
      localStorage.setItem('kvk_last_player_id', String(authState.linkedPlayerId));
      localStorage.setItem('kvk_submitted', '1');
    } catch (e) {}
  }
  canEdit = !!authState.isEditor;
  authResolved = true;
  applyAuthUI();
}

function applyAuthUI() {
  document.body.classList.toggle('can-edit', canEdit);
  document.body.classList.toggle('is-admin', !!authState.isAdmin);

  // Header auth area. The button and the menu belong to the shared widget - it names
  // who you are and owns "sign out". What is left here is the role badge, which is the
  // planner's own verdict and nothing the shared login knows about.
  const roleEl = document.getElementById('auth-user-role');
  if (roleEl) {
    const signedIn = authState.loggedIn && (authState.email || authState.name);
    roleEl.style.display = signedIn ? 'inline-flex' : 'none';
    if (signedIn) {
      roleEl.textContent = authState.isAdmin ? 'ADMIN' : (authState.isEditor ? 'EDITOR' : 'VIEWER');
      roleEl.className = 'auth-role ' + (authState.isAdmin ? 'admin' : (authState.isEditor ? 'editor' : 'viewer'));
    }
  }

  // Sign-in prompt (shown to non-editors)
  const promptSection = document.getElementById('signin-prompt-section');
  if (promptSection) promptSection.style.display = canEdit ? 'none' : 'block';
  // The shared login also accepts a password, but editing here needs a Google-verified
  // address. Signed in that way you would otherwise sit at VIEWER with no explanation.
  const promptText = document.getElementById('signin-prompt-text');
  if (promptText) {
    promptText.textContent = t((authState.loggedIn && !authState.googleVerified)
      ? 'dash.needsGoogle'
      : 'dash.readOnly');
  }

  // Toggle edit-only controls
  const editControls = [autoScheduleBtn, resetScheduleBtn, undoBtn, redoBtn];
  editControls.forEach(el => { if (el) el.style.display = canEdit ? '' : 'none'; });
  const importWrapper = importJsonInput ? importJsonInput.closest('.btn-sync-secondary') : null;
  if (importWrapper) importWrapper.style.display = canEdit ? '' : 'none';
  if (factorGeneralToggle) {
    const ftc = factorGeneralToggle.closest('.toggle-container');
    if (ftc) ftc.style.display = canEdit ? '' : 'none';
  }
  const nickWrap = editorNicknameInput ? editorNicknameInput.parentElement : null;
  if (nickWrap) nickWrap.style.display = canEdit ? '' : 'none';

  // Admin panel
  const adminPanel = document.getElementById('admin-panel');
  if (adminPanel) adminPanel.style.display = authState.isAdmin ? 'block' : 'none';
  const emailWarn = document.getElementById('email-config-warning');
  const notifyBtn = document.getElementById('notify-times-btn');
  if (emailWarn) emailWarn.style.display = (authState.isAdmin && !authState.emailConfigured) ? 'block' : 'none';
  if (notifyBtn) notifyBtn.disabled = !authState.emailConfigured;
  if (authState.isAdmin) refreshAdminPanel();

  applyViewerLayout();
}

// View-only mode: viewers get a clean read-only layout. When a schedule exists it
// becomes the default view, and the editing/history/scheduling panels are hidden.
function scheduleExists() {
  return Object.values(playerAssignments).some(v => v !== null && v !== undefined);
}

function enableScheduleViewForViewer() {
  scheduleModeActive = true;
  document.body.classList.add('schedule-mode-active');
  const helper = document.getElementById('appointment-helper-panel');
  if (helper) helper.style.display = 'block';
  updateSortSelectorVisibility();
  restoreSortStateForActiveMode();
  applyFiltersAndSort();
}

function applyViewerLayout() {
  if (!authResolved) return; // wait until we know if this user can edit
  const sbSection = scheduleModeToggle ? scheduleModeToggle.closest('.sidebar-section') : null;
  const editorPanels = [scheduleControlsPanel, document.getElementById('history-panel'), unscheduledPanel];
  if (!canEdit) {
    // Hide editing/history/unscheduled + the schedule-mode toggle for viewers
    if (sbSection) sbSection.style.display = 'none';
    editorPanels.forEach(el => { if (el) el.style.display = 'none'; });
    // Default to the finalized schedule view once a schedule is set
    if (scheduleExists() && !scheduleModeActive) enableScheduleViewForViewer();
  } else {
    if (sbSection) sbSection.style.display = '';
    editorPanels.forEach(el => { if (el) el.style.display = scheduleModeActive ? 'block' : 'none'; });
  }
}

// Sign in without leaving the page. `window.open` has to happen inside the click that
// asked for it, so this is only ever called straight from a handler. If the shared
// widget did not load (a blocked script, an old cached page) it falls back to the
// full-page flow rather than doing nothing at all.
function signInHere(via) {
  if (window.yarberAuth && window.yarberAuth.signIn) {
    window.yarberAuth.open();      // so the menu shows "signing in" while the window is up
    window.yarberAuth.signIn(via || null);
    return true;
  }
  window.location.href = SIGNIN_URL;
  return false;
}

// Guard: returns true if allowed to edit, otherwise says why, in that order.
function requireEdit() {
  if (canEdit) return true;
  if (authState.loggedIn && !authState.googleVerified) {
    // Signed in with a password at the shared login. Editing here needs Google, so
    // saying "sign in" again would be a button that changes nothing.
    alert('Editing needs a Google-verified account. Choose "continue with Google" in the sign-in menu.');
    if (window.yarberAuth) window.yarberAuth.open();
    return false;
  }
  if (authState.loggedIn) {
    alert('That account is not on the editor list. Ask an admin to add '
      + (authState.email || 'your address') + '.');
    return false;
  }
  if (window.yarberAuth && window.yarberAuth.open) {
    window.yarberAuth.open();
    return false;
  }
  if (confirm('Editing requires signing in with an authorized Google account. Sign in now?')) {
    window.location.href = SIGNIN_URL;
  }
  return false;
}

// -------------------------------------------------------------
// Admin Panel
// -------------------------------------------------------------

function setAdminStatus(msg, isError) {
  const el = document.getElementById('admin-status');
  if (!el) return;
  el.textContent = msg || '';
  el.style.color = isError ? 'var(--accent)' : 'var(--alliance-tsr, #34d399)';
  if (msg) setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, 4000);
}

async function refreshAdminPanel() {
  await Promise.all([loadEditorsList(), loadArchivesList()]);
  renderAdminEntries();
}

async function loadEditorsList() {
  const listEl = document.getElementById('editor-list');
  if (!listEl) return;
  try {
    const res = await fetch(apiBase + '/api/editors', { credentials: 'include' });
    if (!res.ok) return;
    const data = await res.json();
    listEl.innerHTML = '';
    (data.admins || []).forEach(email => {
      const row = document.createElement('div');
      row.className = 'admin-list-item';
      row.innerHTML = `<span>${email} <span class="admin-tag">admin</span></span>`;
      listEl.appendChild(row);
    });
    (data.editors || []).forEach(email => {
      const row = document.createElement('div');
      row.className = 'admin-list-item';
      const span = document.createElement('span');
      span.textContent = email;
      const btn = document.createElement('button');
      btn.className = 'admin-remove-btn';
      btn.textContent = 'Remove';
      btn.addEventListener('click', () => removeEditor(email));
      row.appendChild(span);
      row.appendChild(btn);
      listEl.appendChild(row);
    });
    if ((data.editors || []).length === 0) {
      const none = document.createElement('div');
      none.className = 'admin-hint';
      none.textContent = 'No additional editors yet.';
      listEl.appendChild(none);
    }
  } catch (e) { console.warn(e); }
}

async function addEditor() {
  const input = document.getElementById('editor-email-input');
  const email = (input.value || '').trim().toLowerCase();
  if (!email || !email.includes('@')) { setAdminStatus('Enter a valid email.', true); return; }
  try {
    const res = await fetch(apiBase + '/api/editors', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', email })
    });
    const result = await res.json();
    if (result.success) { input.value = ''; setAdminStatus('Editor added.'); loadEditorsList(); }
    else setAdminStatus(result.message || 'Failed to add editor.', true);
  } catch (e) { setAdminStatus('Error adding editor.', true); }
}

async function removeEditor(email) {
  if (!confirm(`Remove editor ${email}?`)) return;
  try {
    const res = await fetch(apiBase + '/api/editors', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'remove', email })
    });
    const result = await res.json();
    if (result.success) { setAdminStatus('Editor removed.'); loadEditorsList(); }
    else setAdminStatus(result.message || 'Failed.', true);
  } catch (e) { setAdminStatus('Error removing editor.', true); }
}

function renderAdminEntries() {
  const listEl = document.getElementById('admin-entry-list');
  if (!listEl) return;
  listEl.innerHTML = '';
  const sorted = [...playersData].filter(p => p.playerId && p.playerId !== 'N/A')
    .sort((a, b) => a.name.localeCompare(b.name));
  if (sorted.length === 0) {
    listEl.innerHTML = '<div class="admin-hint">No entries.</div>';
    return;
  }
  sorted.forEach(p => {
    const row = document.createElement('div');
    row.className = 'admin-list-item';
    const label = document.createElement('span');
    label.innerHTML = `${p.name} <span class="admin-tag">${p.allianceKey}</span>`;
    const actions = document.createElement('span');
    actions.style.display = 'flex';
    actions.style.gap = '0.3rem';
    const editBtn = document.createElement('button');
    editBtn.className = 'admin-edit-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openEditEntry(p.playerId));
    const clrBtn = document.createElement('button');
    clrBtn.className = 'admin-remove-btn';
    clrBtn.textContent = 'Clear';
    clrBtn.addEventListener('click', () => clearPlayerEntry(p.playerId, p.name));
    actions.appendChild(editBtn);
    actions.appendChild(clrBtn);
    row.appendChild(label);
    row.appendChild(actions);
    listEl.appendChild(row);
  });
}

async function clearPlayerEntry(playerId, name) {
  if (!confirm(`Clear ${name}'s entry? This removes their submission and schedule slot.`)) return;
  try {
    const res = await fetch(apiBase + '/api/admin/clear-player', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId, name })
    });
    const result = await res.json();
    if (result.success) { setAdminStatus(`${name} cleared.`); loadLocalDefaultCSV(); }
    else setAdminStatus(result.message || 'Failed.', true);
  } catch (e) { setAdminStatus('Error clearing entry.', true); }
}

const ALLIANCE_KNOWN = ['GBM', 'BFF', 'TSR', 'KNR'];
function openEditEntry(playerId) {
  const p = playersData.find(pl => pl.playerId === playerId);
  if (!p) return;
  document.getElementById('edit-entry-id').value = playerId;
  document.getElementById('edit-entry-name').value = p.name || '';
  const rawAll = (p.alliance || '').toUpperCase();
  const allSel = document.getElementById('edit-entry-alliance');
  const allCustom = document.getElementById('edit-entry-alliance-custom');
  if (ALLIANCE_KNOWN.includes(p.allianceKey) && ALLIANCE_KNOWN.includes(rawAll)) {
    allSel.value = rawAll;
    allCustom.style.display = 'none';
    allCustom.value = '';
  } else if (p.allianceKey === 'BFF' || p.allianceKey === 'TSR' || ALLIANCE_KNOWN.includes(p.allianceKey)) {
    allSel.value = p.allianceKey;
    allCustom.style.display = 'none';
    allCustom.value = '';
  } else {
    allSel.value = 'OTHER';
    allCustom.style.display = 'block';
    allCustom.value = rawAll.slice(0, 3);
  }
  document.getElementById('edit-entry-tc').value = (p.tcLevel || 'TG1').split(' ')[0];
  document.getElementById('edit-entry-training').value = p.speedupDays || 0;
  document.getElementById('edit-entry-general').value = p.generalSpeedupDays || 0;
  document.getElementById('edit-entry-modal').classList.add('visible');
}

async function saveEditEntry() {
  const playerId = document.getElementById('edit-entry-id').value;
  const p = playersData.find(pl => pl.playerId === playerId) || {};
  const allSel = document.getElementById('edit-entry-alliance').value;
  let alliance = allSel;
  if (allSel === 'OTHER') {
    alliance = (document.getElementById('edit-entry-alliance-custom').value || '').trim().toUpperCase() || 'OTHER';
  }
  // Preserve the existing submission's other fields (intervals, timeZone, email…)
  const payload = Object.assign({}, p.rawSubmission || {}, {
    playerId,
    name: document.getElementById('edit-entry-name').value.trim(),
    alliance,
    tcLevel: document.getElementById('edit-entry-tc').value,
    speedupDays: parseInt(document.getElementById('edit-entry-training').value, 10) || 0,
    generalSpeedupDays: parseInt(document.getElementById('edit-entry-general').value, 10) || 0,
    intervals: p.intervals || (p.rawSubmission || {}).intervals || [],
    timeZone: p.timeZone || (p.rawSubmission || {}).timeZone
  });
  try {
    const res = await fetch(apiBase + '/api/admin/edit-submission', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await res.json();
    if (result.success) {
      document.getElementById('edit-entry-modal').classList.remove('visible');
      setAdminStatus('Entry updated.');
      loadLocalDefaultCSV();
    } else setAdminStatus(result.message || 'Failed.', true);
  } catch (e) { setAdminStatus('Error saving entry.', true); }
}

async function archiveAndReset() {
  const label = (document.getElementById('archive-label-input').value || '').trim() || 'Past KvK';
  if (!confirm(`Archive the current data as "${label}" and reset for a new KvK?\n\nSubmissions and the schedule will be cleared. Player IDs, alliances, and avatars are remembered.`)) return;
  try {
    const res = await fetch(apiBase + '/api/admin/archive-reset', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label })
    });
    const result = await res.json();
    if (result.success) {
      document.getElementById('archive-label-input').value = '';
      setAdminStatus(`Archived (${result.rosterCount} players remembered). Reset complete.`);
      playerAssignments = {};
      loadLocalDefaultCSV();
      loadArchivesList();
    } else setAdminStatus(result.message || 'Failed.', true);
  } catch (e) { setAdminStatus('Error during archive/reset.', true); }
}

async function notifyAssignedTimes() {
  const scheduledWithEmail = playersData.filter(p =>
    (playerAssignments[p.name] !== undefined && playerAssignments[p.name] !== null) &&
    ((p.rawSubmission && p.rawSubmission.email) || '').includes('@')
  ).length;
  if (!confirm(`Email their assigned start time to scheduled players who opted in?\n\n${scheduledWithEmail} scheduled player(s) currently have an email on file.`)) return;
  try {
    const res = await fetch(apiBase + '/api/admin/notify-times', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const result = await res.json();
    if (result.success) {
      setAdminStatus(result.queued > 0 ? `Queued ${result.queued} email(s).` : (result.message || 'No emails to send.'));
    } else {
      setAdminStatus(result.message || 'Failed to send.', true);
    }
  } catch (e) { setAdminStatus('Error sending notifications.', true); }
}

async function loadArchivesList() {
  const listEl = document.getElementById('admin-archives-list');
  if (!listEl) return;
  try {
    const res = await fetch(apiBase + '/api/admin/archives', { credentials: 'include' });
    if (!res.ok) return;
    const data = await res.json();
    listEl.innerHTML = '';
    (data.archives || []).forEach(a => {
      const row = document.createElement('div');
      row.className = 'admin-list-item';
      row.innerHTML = `<span title="${a.file}">${a.label || a.file} <span class="admin-hint" style="display:inline;">(${a.submissionCount || 0} players)</span></span>`;
      listEl.appendChild(row);
    });
  } catch (e) { console.warn(e); }
}

function setupAdminPanel() {
  const trigger = document.getElementById('admin-panel-trigger');
  const content = document.getElementById('admin-panel-content');
  if (trigger && content) {
    trigger.addEventListener('click', () => {
      trigger.classList.toggle('collapsed');
      content.classList.toggle('collapsed');
    });
  }
  const addBtn = document.getElementById('editor-add-btn');
  if (addBtn) addBtn.addEventListener('click', addEditor);
  const emailInput = document.getElementById('editor-email-input');
  if (emailInput) emailInput.addEventListener('keydown', e => { if (e.key === 'Enter') addEditor(); });
  const archiveBtn = document.getElementById('archive-reset-btn');
  if (archiveBtn) archiveBtn.addEventListener('click', archiveAndReset);
  const notifyBtn = document.getElementById('notify-times-btn');
  if (notifyBtn) notifyBtn.addEventListener('click', notifyAssignedTimes);

  // Edit-entry modal
  const editModal = document.getElementById('edit-entry-modal');
  const editClose = document.getElementById('edit-entry-close');
  if (editClose) editClose.addEventListener('click', () => editModal.classList.remove('visible'));
  const editSave = document.getElementById('edit-entry-save');
  if (editSave) editSave.addEventListener('click', saveEditEntry);
  const editAllSel = document.getElementById('edit-entry-alliance');
  if (editAllSel) editAllSel.addEventListener('change', () => {
    document.getElementById('edit-entry-alliance-custom').style.display = editAllSel.value === 'OTHER' ? 'block' : 'none';
  });

  // Signing out is the shared menu's job now (it opens the same window sign-in uses,
  // so the shared login ends its session too - without that, sign out then sign in
  // puts you straight back in with no prompt and reads as a button that does nothing).
  const promptBtn = document.getElementById('signin-prompt-btn');
  if (promptBtn) promptBtn.addEventListener('click', () => signInHere('google'));
}

// -------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------- language
//
// The switcher is a plain <select> in the header listing each language in its
// OWN name — the one label a reader who cannot read this page is certain to
// recognize — and it writes the same localStorage key the submission portal
// reads, so the iframe the confirm prompt opens comes up in the same language.
//
// Everything with a data-i18n attribute is redrawn by KvkI18nDom itself. What
// this has to redraw is the half of the dashboard JS builds: the stats line,
// the heatmap and the Gantt, the follower panel, and the two labels whose text
// depends on state rather than on markup (the sign-in prompt and the sort
// selector's "Scheduled Time" option, which only exists in schedule mode).
function redrawAfterLanguageChange() {
  updateSortSelectorVisibility();
  updateSortDirectionButton();
  applyAuthUI();
  applyFiltersAndSort();
  updateLiveFollowerPanel();
}

// The country lookup runs after the page is already drawn: it is the one signal
// that needs the network, and it may only ever improve on what is on screen.
// See refineFromServer / countryOffer in i18n.js.
function setUpLanguageControls() {
  const select = document.getElementById('lang-select');
  const offerEl = document.getElementById('lang-offer');
  I18nDom.buildSwitcher(select, redrawAfterLanguageChange);

  function showOffer(code) {
    if (!offerEl) return;
    // Written in the OFFERED language, not the current one: a Portuguese
    // speaker looking at an English page cannot act on an English offer.
    const info = KvkI18n.languageInfo(code);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'lang-offer-btn';
    button.lang = code;
    button.dir = info.dir;
    button.textContent = I18nDom.tIn(code, 'lang.offer', { language: info.endonym });
    button.addEventListener('click', () => {
      I18nDom.setLanguage(code, { source: 'saved' });
      if (select) select.value = I18nDom.lang();
      offerEl.hidden = true;
      redrawAfterLanguageChange();
    });
    offerEl.textContent = '';
    offerEl.appendChild(button);
    offerEl.hidden = false;
  }

  I18nDom.refineFromServer(
    () => fetch(apiBase + '/api/locale').then(r => r.json()),
    showOffer
  ).then(switched => {
    if (switched) {
      if (select) select.value = I18nDom.lang();
      redrawAfterLanguageChange();
    }
  });
}

// -------------------------------------------------------------

function init() {
  loadSavedSettings();
  setupFilterEvents();
  setupTooltipEvents();
  setupConfirmContextMenu();
  setupAdminPanel();
  setUpLanguageControls();
  updateSortDirectionButton();

  // Nickname initialization & auto-persistence
  if (editorNicknameInput) {
    editorNicknameInput.value = localStorage.getItem('editor_nickname') || '';
    editorNicknameInput.addEventListener('input', () => {
      localStorage.setItem('editor_nickname', editorNicknameInput.value.trim());
    });
  }

  // Undo / Redo actions bindings
  if (undoBtn) undoBtn.addEventListener('click', handleUndo);
  if (redoBtn) redoBtn.addEventListener('click', handleRedo);

  // Alliance summaries exporter modal bindings
  if (exportAllianceBtn) exportAllianceBtn.addEventListener('click', openAllianceExportModal);
  if (closeExportModalBtn) {
    closeExportModalBtn.addEventListener('click', () => {
      exportModal.classList.remove('visible');
    });
  }
  const exportFormatIndividual = document.getElementById('export-format-individual');
  const exportFormatAlliance = document.getElementById('export-format-alliance');
  if (exportFormatIndividual && exportFormatAlliance) {
    exportFormatIndividual.addEventListener('click', () => {
      activeExportFormat = 'individual';
      exportFormatIndividual.classList.add('active');
      exportFormatAlliance.classList.remove('active');
      allExportTexts = generateAllianceSchedules(activeExportFormat);
      exportTextArea.value = allExportTexts[activeExportAlliance];
    });
    exportFormatAlliance.addEventListener('click', () => {
      activeExportFormat = 'alliance';
      exportFormatAlliance.classList.add('active');
      exportFormatIndividual.classList.remove('active');
      allExportTexts = generateAllianceSchedules(activeExportFormat);
      exportTextArea.value = allExportTexts[activeExportAlliance];
    });
  }
  if (copyExportTextBtn) {
    copyExportTextBtn.addEventListener('click', () => {
      exportTextArea.select();
      navigator.clipboard.writeText(exportTextArea.value);
      copyExportTextBtn.textContent = 'Copied!';
      setTimeout(() => {
        copyExportTextBtn.textContent = 'Copy to Clipboard';
      }, 2000);
    });
  }

  // Real-time timeline UTC indicator & countdown panel ticker
  updateUTCIndicator();
  updateLiveFollowerPanel();
  setInterval(() => {
    updateUTCIndicator();
    updateLiveFollowerPanel();
  }, 1000);
  
  loadLocalDefaultCSV();
}

// Viewing is open to everyone; editing is gated by Google sign-in (see fetchAuthState).
async function checkAuthenticationAndInit() {
  init();
  await fetchAuthState();
  // Deliberately after auth (it decides whether this visitor is an organizer,
  // and supplies the linked Player ID) and deliberately NOT inside the roster
  // load, so the prompt fires on every visit whatever the board is doing.
  maybePromptConfirm();
}

document.addEventListener('DOMContentLoaded', checkAuthenticationAndInit);
