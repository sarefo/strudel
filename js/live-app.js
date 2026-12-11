import {
  parseStrudelFile,
  estimateVoiceBars,
  compressMaskBars,
  upsertMaskInVoiceLine,
  getFocusedVoiceBlocks,
  applyFocusedBlocks,
  bakeVoiceOverridesToCode,
  reorderVoicesInCode,
} from './live-parser.js';
import {
  StrudelLiveEngine,
  SOUND_PRESETS,
} from './live-engine.js';
import {
  createStrudelEditor,
  setRepoSampleNames,
  setCatalogCompletions,
  loadStrudelDocs,
  isVimEnabled,
  setVimEnabled,
  setOnVimWrite,
  QUICK_SNIPPETS,
} from './live-editor.js';
import {
  createSampleBrowser,
  formatStrudelSnippet,
} from './live-browser.js';
import {
  hashString,
  saveDraft,
  loadDraft,
  clearDraft,
  hasDraft,
  formatRelativeTime,
  getGitHubConfig,
  saveGitHubConfig,
  clearGitHubToken,
  hasGitHubToken,
  verifyGitHubToken,
  fetchRemoteFileFromGitHub,
  pushFileToGitHub,
} from './live-sync.js';

// ---------- State ----------
const state = {
  files: [],
  currentFile: null,      // { title, path, ... }
  code: '',
  serverCode: '',         // last fetched / pushed repo version of current file
  serverHash: '',
  draftStale: false,
  codeHistory: [],        // undo stack
  parsed: null,
  selectedVoiceIdx: 0,
  activeTab: 'focused',   // 'focused' | 'full'
  horizonBars: 64,
  analysis: null,         // { bars, perVoice, songBars, hasNovelty, avgNovelty, longestFlat }
  voiceBars: new Map(),   // voiceName -> [{ count, level, changed }] (never wiped on redraw)
  voiceOrder: [],         // custom vertical display order of voice names
  focusedBlocks: [],
  focusedEditors: [],     // active CodeMirror editor handles in Focused tab
  fullEditor: null,       // active CodeMirror editor handle in Whole Song tab
  fileHandle: null,       // File System Access API handle when saved locally
  dirtyEval: false,
  dragLoop: null,         // { startBar, currentBar }
};

// ---------- DOM refs ----------
const el = {
  trackSelect: document.getElementById('trackSelect'),
  playBtn: document.getElementById('playBtn'),
  stopBtn: document.getElementById('stopBtn'),
  barCounter: document.getElementById('barCounter'),
  skipBackBtn: document.getElementById('skipBackBtn'),
  skipFwdBtn: document.getElementById('skipFwdBtn'),
  bpmInput: document.getElementById('bpmInput'),
  seedLockBtn: document.getElementById('seedLockBtn'),
  seedRollBtn: document.getElementById('seedRollBtn'),
  masterFilter: document.getElementById('masterFilter'),
  masterFilterVal: document.getElementById('masterFilterVal'),
  masterGain: document.getElementById('masterGain'),
  masterGainVal: document.getElementById('masterGainVal'),
  draftBadge: document.getElementById('draftBadge'),
  revertBtn: document.getElementById('revertBtn'),
  bakeAllBtn: document.getElementById('bakeAllBtn'),
  resetAllBtn: document.getElementById('resetAllBtn'),
  pushGithubBtn: document.getElementById('pushGithubBtn'),
  saveBtn: document.getElementById('saveBtn'),
  copyBtn: document.getElementById('copyBtn'),
  openStrudelBtn: document.getElementById('openStrudelBtn'),

  ghModalBackdrop: document.getElementById('ghModalBackdrop'),
  ghModalTitle: document.getElementById('ghModalTitle'),
  ghConnPill: document.getElementById('ghConnPill'),
  ghModalClose: document.getElementById('ghModalClose'),
  ghPushView: document.getElementById('ghPushView'),
  ghTargetPath: document.getElementById('ghTargetPath'),
  ghTargetRepo: document.getElementById('ghTargetRepo'),
  ghUnbakedBanner: document.getElementById('ghUnbakedBanner'),
  ghAutoBakeCheck: document.getElementById('ghAutoBakeCheck'),
  ghUnbakedSummary: document.getElementById('ghUnbakedSummary'),
  ghConflictBanner: document.getElementById('ghConflictBanner'),
  ghConflictText: document.getElementById('ghConflictText'),
  ghReloadRemoteBtn: document.getElementById('ghReloadRemoteBtn'),
  ghForcePushBtn: document.getElementById('ghForcePushBtn'),
  ghCommitMsg: document.getElementById('ghCommitMsg'),
  ghPushStatus: document.getElementById('ghPushStatus'),
  ghSwitchSetupBtn: document.getElementById('ghSwitchSetupBtn'),
  ghCancelPushBtn: document.getElementById('ghCancelPushBtn'),
  ghConfirmPushBtn: document.getElementById('ghConfirmPushBtn'),
  ghSetupView: document.getElementById('ghSetupView'),
  ghTokenInput: document.getElementById('ghTokenInput'),
  ghOwnerInput: document.getElementById('ghOwnerInput'),
  ghRepoInput: document.getElementById('ghRepoInput'),
  ghBranchInput: document.getElementById('ghBranchInput'),
  ghRememberCheck: document.getElementById('ghRememberCheck'),
  ghSetupStatus: document.getElementById('ghSetupStatus'),
  ghForgetTokenBtn: document.getElementById('ghForgetTokenBtn'),
  ghWebEditFallbackBtn: document.getElementById('ghWebEditFallbackBtn'),
  ghBackToPushBtn: document.getElementById('ghBackToPushBtn'),
  ghVerifySaveBtn: document.getElementById('ghVerifySaveBtn'),

  voiceCount: document.getElementById('voiceCount'),
  horizonSelect: document.getElementById('horizonSelect'),
  loopToggleBtn: document.getElementById('loopToggleBtn'),
  loopStartInput: document.getElementById('loopStartInput'),
  loopEndInput: document.getElementById('loopEndInput'),
  loopShiftBack: document.getElementById('loopShiftBack'),
  loopShiftFwd: document.getElementById('loopShiftFwd'),
  deepScanBtn: document.getElementById('deepScanBtn'),
  evolutionSummary: document.getElementById('evolutionSummary'),
  rulerWrap: document.getElementById('rulerWrap'),
  rulerCanvas: document.getElementById('rulerCanvas'),
  mixerResizer: document.getElementById('mixerResizer'),
  voiceList: document.getElementById('voiceList'),

  inspector: document.getElementById('inspector'),
  inspectorResizer: document.getElementById('inspectorResizer'),
  tabFocused: document.getElementById('tabFocused'),
  tabFull: document.getElementById('tabFull'),
  toggleBrowserBtn: document.getElementById('toggleBrowserBtn'),
  toggleInspectorBtn: document.getElementById('toggleInspectorBtn'),
  focusedExtras: document.getElementById('focusedExtras'),
  focusedDelay: document.getElementById('focusedDelay'),
  focusedDelayVal: document.getElementById('focusedDelayVal'),
  focusedTranspose: document.getElementById('focusedTranspose'),
  bakeVoiceBtn: document.getElementById('bakeVoiceBtn'),
  resetVoiceBtn: document.getElementById('resetVoiceBtn'),
  evalStatus: document.getElementById('evalStatus'),
  vimToggleBtn: document.getElementById('vimToggleBtn'),
  undoCodeBtn: document.getElementById('undoCodeBtn'),
  applyCodeBtn: document.getElementById('applyCodeBtn'),
  focusedEditorWrap: document.getElementById('focusedEditorWrap'),
  fullEditorWrap: document.getElementById('fullEditorWrap'),
  sampleBrowser: document.getElementById('sampleBrowser'),
  toast: document.getElementById('toast'),
};

// Map voiceName -> { row, led, canvas, ctx, controls... } for fast 60fps updates
const voiceRowRefs = new Map();

// ---------- Engine & Sample Browser ----------
const engine = new StrudelLiveEngine({
  onStatus: (msg, level) => setStatus(msg, level),
  onPlayState: (playing) => updatePlayButton(playing),
  onLoadingState: (loading) => updatePlayButton(engine.playing, loading),
});

const sampleBrowser = createSampleBrowser({
  container: el.sampleBrowser,
  engine,
  getSelectedVoice: () => state.parsed?.voices?.[state.selectedVoiceIdx] || null,
  onSwapLive: (voice, { sound, bank, n }) => {
    const ov = engine.getOverride(voice.name, voice.initiallyMuted, voice.initiallySoloed);
    ov.sound = sound || '';
    ov.bank = bank || '';
    ov.n = n ?? null;
    if (engine.booted) {
      const targetS = ov.sound || voice.hints?.sound || '';
      const targetBank = ov.bank === '__none__' ? '' : (ov.bank || voice.hints?.bank || '');
      if (targetS) {
        engine.preloadSoundSpec({ s: targetS, bank: targetBank, n: ov.n }).catch(() => {});
      }
    }
    renderVoiceList();
    drawAllTimelines();
    syncDraftAndGitHubUI();
    const snip = formatStrudelSnippet({ s: sound, bank: bank === '__none__' ? '' : bank, n });
    showToast(`Live swap ${voice.name} → ${snip}`);
  },
  onClearSwap: (voice) => {
    const ov = engine.getOverride(voice.name, voice.initiallyMuted, voice.initiallySoloed);
    ov.sound = '';
    ov.bank = '';
    ov.n = null;
    renderVoiceList();
    drawAllTimelines();
    syncDraftAndGitHubUI();
    showToast(`Cleared live sound swap on ${voice.name}`);
  },
  onBakeSelected: () => bakeVoices([state.selectedVoiceIdx]),
  onClose: () => {
    el.toggleBrowserBtn.classList.remove('active');
    requestAnimationFrame(() => drawAllTimelines());
  },
  onToast: (msg) => showToast(msg),
});

function ensureInspectorExpanded() {
  if (el.inspector.classList.contains('collapsed')) {
    el.inspector.classList.remove('collapsed');
    el.toggleInspectorBtn.textContent = '▾';
  }
  // Ensure enough height for comfortable sample browsing
  const curH = el.inspector.getBoundingClientRect().height;
  if (curH < 300) {
    el.inspector.style.height = '340px';
  }
}

function getFileSymbols() {
  const syms = new Set();
  for (const d of state.parsed?.defs || []) syms.add(d.name);
  for (const v of state.parsed?.voices || []) syms.add(v.name);
  return [...syms];
}

function getOrderStorageKey() {
  return state.currentFile ? `strudel-live-order:${state.currentFile.path}` : null;
}

function syncVoiceOrder(loadSaved = false) {
  const voices = state.parsed?.voices || [];
  const validNames = voices.map((v) => v.name);
  const validSet = new Set(validNames);

  let order = state.voiceOrder.filter((n) => validSet.has(n));
  if (loadSaved) {
    const key = getOrderStorageKey();
    if (key) {
      try {
        const saved = JSON.parse(localStorage.getItem(key) || 'null');
        if (Array.isArray(saved)) {
          order = saved.filter((n) => validSet.has(n));
        }
      } catch { /* ignore */ }
    }
  }
  for (const name of validNames) {
    if (!order.includes(name)) order.push(name);
  }
  state.voiceOrder = order;
}

function saveVoiceOrder() {
  const key = getOrderStorageKey();
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(state.voiceOrder));
  } catch { /* ignore */ }
}

function clearSavedVoiceOrder() {
  const key = getOrderStorageKey();
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch { /* ignore */ }
}

/**
 * Return parsed voices in the user's custom vertical order,
 * each paired with its original index in `state.parsed.voices`.
 */
function getOrderedVoices() {
  const voices = state.parsed?.voices || [];
  if (!voices.length) return [];
  syncVoiceOrder(false);
  const byName = new Map(voices.map((v, idx) => [v.name, { voice: v, origIdx: idx }]));
  return state.voiceOrder.map((n) => byName.get(n)).filter(Boolean);
}

function setFullEditorCode(code) {
  if (!state.fullEditor) {
    state.fullEditor = createStrudelEditor(el.fullEditorWrap, {
      value: code,
      startLine: 1,
      getFileSymbols,
      onChange: (next) => {
        pushUndo(state.code);
        state.code = next;
        state.dirtyEval = true;
        scheduleDraftSave();
        setStatus('Modified — press Ctrl+Enter to hot-swap', 'busy');
      },
      onApply: () => evaluateCurrentCode({ autostart: false, preserveOverrides: true }),
      onScrubApply: () => evaluateCurrentCode({ autostart: false, preserveOverrides: true }),
    });
  } else {
    state.fullEditor.setValue(code);
  }
}

async function loadRepoSamplesForAutocomplete() {
  try {
    const res = await fetch('strudel.json', { cache: 'no-store' });
    const json = await res.json();
    const names = Object.keys(json).filter((k) => !k.startsWith('_'));
    setRepoSampleNames(names);
  } catch { /* fallback defaults already loaded */ }
}

function getVoiceColor(voiceName) {
  const n = String(voiceName || '').toLowerCase();
  if (/kick|bd|snare|sd|hat|hh|oh|clap|cp|crash|impact|metal|riser|perc|drum|rhythm/.test(n)) {
    return { fill: 'rgba(251, 191, 36, 0.72)', dim: 'rgba(251, 191, 36, 0.36)', top: '#fcd34d' }; // amber (drums)
  }
  if (/vox|voc|blind|speech|numbers|russian|brazil|zaz|swing|botanik|sklaven/.test(n)) {
    return { fill: 'rgba(167, 139, 250, 0.75)', dim: 'rgba(167, 139, 250, 0.38)', top: '#c4b5fd' }; // violet (vocals/samples)
  }
  if (/bass|sub|drone|grit|pad|crackle/.test(n)) {
    return { fill: 'rgba(52, 211, 153, 0.68)', dim: 'rgba(52, 211, 153, 0.34)', top: '#6ee7b7' }; // emerald (bass/beds)
  }
  return { fill: 'rgba(56, 189, 248, 0.74)', dim: 'rgba(56, 189, 248, 0.36)', top: '#7dd3fc' }; // cyan (synths/leads)
}

function populateEstimatedTimelines() {
  state.voiceBars.clear();
  const voices = state.parsed?.voices || [];
  const bars = state.horizonBars;
  for (const v of voices) {
    state.voiceBars.set(v.name, estimateVoiceBars(v, bars));
  }
  state.analysis = null;
  updateEvolutionSummary();
}

// ---------- Log frequency helpers ----------
const LPF_MIN = 120;
const LPF_MAX = 18000;
const HPF_MIN = 30;
const HPF_MAX = 6000;

function sliderToFreq(t, min, max) {
  return Math.round(min * Math.pow(max / min, t));
}
function freqToSlider(hz, min, max) {
  const clamped = Math.max(min, Math.min(max, hz));
  return Math.log(clamped / min) / Math.log(max / min);
}
function formatHz(hz) {
  if (hz >= 1000) return `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)}k`;
  return `${Math.round(hz)}`;
}

// ---------- Toast & Status ----------
let toastTimer = null;
function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2600);
}

function setStatus(msg, level = '') {
  el.evalStatus.textContent = msg;
  el.evalStatus.className = `status-pill ${level}`.trim();
  el.evalStatus.title = msg;
}

function updatePlayButton(playing, loading = false) {
  if (playing) {
    el.playBtn.textContent = '⏸ Pause';
    el.playBtn.classList.add('playing');
    el.playBtn.classList.remove('loading');
  } else if (loading) {
    el.playBtn.textContent = '⏳ Loading…';
    el.playBtn.classList.remove('playing');
    el.playBtn.classList.add('loading');
  } else {
    el.playBtn.textContent = '▶ Play';
    el.playBtn.classList.remove('playing', 'loading');
  }
}

// ---------- Track Loading ----------
async function loadTrackList() {
  try {
    const res = await fetch('data/files.json', { cache: 'no-store' });
    state.files = await res.json();
    el.trackSelect.innerHTML = '';

    const groups = [
      { stage: 'building', label: 'Building' },
      { stage: 'published', label: 'Published' },
      { stage: 'test', label: 'Test' },
    ];
    for (const g of groups) {
      const items = state.files
        .filter((f) => f.stage === g.stage)
        .sort((a, b) => new Date(b.modified) - new Date(a.modified));
      if (!items.length) continue;
      const optgroup = document.createElement('optgroup');
      optgroup.label = g.label;
      for (const f of items) {
        const opt = document.createElement('option');
        opt.value = f.path;
        const baseLabel = f.version ? `${f.title} (${f.version})` : f.title;
        opt.dataset.baseLabel = baseLabel;
        opt.textContent = hasDraft(f.path) ? `● ${baseLabel}` : baseLabel;
        optgroup.appendChild(opt);
      }
      el.trackSelect.appendChild(optgroup);
    }

    // Check ?file=... query param or default to the most recently modified building track
    const params = new URLSearchParams(window.location.search);
    const requested = params.get('file');
    let initial = requested
      ? state.files.find((f) => f.path === requested || f.filename === requested)
      : null;
    if (!initial) {
      const sorted = [...state.files].sort((a, b) => new Date(b.modified) - new Date(a.modified));
      initial = sorted[0];
    }
    if (initial) {
      el.trackSelect.value = initial.path;
      await loadTrack(initial);
    }
  } catch (err) {
    setStatus(`Failed to load files.json: ${err.message}`, 'error');
  }
}

async function loadTrack(fileObj) {
  if (!fileObj) return;
  if (engine.playing || engine.starting) engine.stop();

  state.currentFile = fileObj;
  state.fileHandle = null;
  state.codeHistory = [];
  updateUndoBtn();

  // Update URL query param cleanly without reload
  const url = new URL(window.location.href);
  url.searchParams.set('file', fileObj.path);
  window.history.replaceState({}, '', url);

  try {
    setStatus(`Loading ${fileObj.path}…`, 'busy');
    let fetchedCode = null;
    const isLocalHost = ['localhost', '127.0.0.1', ''].includes(window.location.hostname);
    if (!isLocalHost && hasGitHubToken()) {
      // On github.io with a connected token, fetch straight from GitHub API to avoid ~45s Pages deploy lag
      try {
        const cfg = getGitHubConfig();
        const remote = await fetchRemoteFileFromGitHub({
          ...cfg,
          path: `files/${fileObj.path}`,
        });
        if (remote.ok && remote.exists && typeof remote.content === 'string') {
          fetchedCode = remote.content;
        }
      } catch { /* fall back to static fetch below */ }
    }
    if (fetchedCode === null) {
      const res = await fetch(`files/${fileObj.path}`, { cache: 'no-store' });
      fetchedCode = await res.text();
    }

    state.serverCode = fetchedCode;
    state.serverHash = hashString(fetchedCode);
    const draft = loadDraft(fileObj.path, fetchedCode);
    if (draft) {
      state.code = draft.code;
      state.draftStale = draft.stale;
    } else {
      state.code = fetchedCode;
      state.draftStale = false;
    }
    state.parsed = parseStrudelFile(state.code);
    syncDraftAndGitHubUI();

    // Sync tempo & horizon defaults
    const bpm = Math.round(state.parsed.tempo.bpm || 120);
    el.bpmInput.value = bpm;
    engine.bpmLockedByUser = false;
    engine.cpm = state.parsed.tempo.cpm || bpm / 4;

    state.horizonBars = state.parsed.suggestedBars || 64;
    engine.horizonBars = state.horizonBars;
    el.horizonSelect.value = String(state.horizonBars);
    engine.setLoop(false, 0, Math.min(16, state.horizonBars));
    syncLoopUI();

    engine.overrides.clear();
    for (const v of state.parsed.voices) {
      engine.getOverride(v.name, v.initiallyMuted, v.initiallySoloed);
    }

    state.selectedVoiceIdx = 0;
    state.voiceOrder = [];
    syncVoiceOrder(true);
    setFullEditorCode(state.code);
    populateEstimatedTimelines();

    renderVoiceList();
    renderFocusedEditor();
    drawAllTimelines();

    setStatus(`Loaded ${state.parsed.voices.length} track(s) — press ▶ Play`, '');
    if (draft) {
      showToast(
        draft.stale
          ? `Restored local draft (${formatRelativeTime(draft.savedAt)}) — repo file changed since draft`
          : `Restored local draft (${formatRelativeTime(draft.savedAt)})`,
      );
    }

    // If engine is already booted, pre-compile & analyze right away!
    if (engine.booted) {
      await evaluateCurrentCode({ autostart: false, preserveOverrides: false });
    }
  } catch (err) {
    setStatus(`Could not load track: ${err.message}`, 'error');
  }
}

// ---------- Code Evaluation & Analysis ----------
async function evaluateCurrentCode({ autostart = false, preserveOverrides = true } = {}) {
  const prevSelectedName = state.parsed?.voices?.[state.selectedVoiceIdx]?.name || null;
  state.parsed = parseStrudelFile(state.code);
  if (prevSelectedName) {
    const nextIdx = state.parsed.voices.findIndex((v) => v.name === prevSelectedName);
    if (nextIdx !== -1) state.selectedVoiceIdx = nextIdx;
  }
  setStatus('Evaluating…', 'busy');

  const res = await engine.evaluateCode(state.code, state.parsed, {
    autostart,
    preserveOverrides,
    horizonBars: state.horizonBars,
  });

  if (!res.ok) {
    const loc = res.loc ? ` (line ${res.loc.line}:${res.loc.column})` : '';
    setStatus(`Error${loc}: ${res.error}`, 'error');
    showToast(`Eval error — old groove still playing`);
    return false;
  }

  state.dirtyEval = false;
  if (!engine.bpmLockedByUser) {
    el.bpmInput.value = Math.round(res.cpm * 4);
  }
  updateSeedUI();

  // Re-render mixer strips (preserving user overrides & custom track order) & focused inspector
  syncVoiceOrder(false);
  if (state.selectedVoiceIdx >= state.parsed.voices.length) {
    state.selectedVoiceIdx = Math.max(0, state.parsed.voices.length - 1);
  }
  setFullEditorCode(state.code);
  renderVoiceList();
  renderFocusedEditor();

  const sampleNote = res.preloadedCount > 0 ? ` • ${res.preloadedCount} samples ready` : '';
  setStatus(`✓ ${res.voices.length} tracks • ${res.elapsedMs}ms${sampleNote}`, 'ok');

  // Instant (<50ms) compiled arrangement overview — zero audio hiccups!
  runFastArrangementAnalysis();
  return true;
}

function runFastArrangementAnalysis() {
  if (!engine.voices.length) return;
  const parsedVoices = state.parsed?.voices || [];
  const res = engine.analyzeArrangementFast(state.horizonBars, (idx, _v, bars) => {
    const pv = parsedVoices[idx];
    return pv ? estimateVoiceBars(pv, bars) : null;
  });
  state.analysis = res;
  state.voiceBars = new Map(res.perVoice);
  updateEvolutionSummary();
  drawAllTimelines();
}

async function runDeepNoveltyScan() {
  if (!engine.voices.length) {
    const ok = await evaluateCurrentCode({ autostart: false, preserveOverrides: true });
    if (!ok) return;
  }
  el.deepScanBtn.disabled = true;
  el.evolutionSummary.textContent = `Scanning novelty across ${state.horizonBars} bars…`;
  try {
    const result = await engine.analyzeArrangementDeep(
      state.horizonBars,
      ({ voiceName, data, done, total }) => {
        state.voiceBars.set(voiceName, data);
        drawVoiceTimeline(voiceName, data);
        drawRuler();
        el.evolutionSummary.textContent = `Scanning novelty: ${done}/${total} tracks…`;
      },
      state.voiceBars,
    );
    if (!result) return;
    state.analysis = result;
    state.voiceBars = new Map(result.perVoice);
    updateEvolutionSummary();
    drawAllTimelines();
    showToast('Novelty scan complete');
  } finally {
    el.deepScanBtn.disabled = false;
  }
}

function updateEvolutionSummary() {
  if (!state.analysis || !state.analysis.hasNovelty) {
    const count = state.parsed?.voices?.length || 0;
    el.evolutionSummary.textContent = `${count} tracks across ${state.horizonBars} bars • Click bar to jump, drag ruler to loop`;
    return;
  }
  const pct = Math.round(state.analysis.avgNovelty * 100);
  const flat = state.analysis.longestFlat;
  const flatText =
    flat.length >= 2
      ? `<span class="warn">Longest static stretch: ${flat.length} bars @ bar ${flat.startBar}</span>`
      : `<strong>Continuously evolving</strong>`;
  el.evolutionSummary.innerHTML = `Evolution (${state.horizonBars}b): <strong>${pct}%</strong> changing • ${flatText}`;
}

// ---------- Voice List Rendering ----------
function buildSoundOptionsHtml(ov, codeHint, codeBank) {
  const selectedVal = ov?.sound || '';
  const hasCustomSwap =
    Boolean(ov?.bank && ov.bank !== '__none__') ||
    ov?.n != null ||
    (selectedVal && !SOUND_PRESETS.some((g) => g.items.some((it) => it.value === selectedVal)));

  let html = '';
  if (hasCustomSwap) {
    const bankShort = ov.bank && ov.bank !== '__none__' ? `${ov.bank}:` : '';
    const nPart = ov.n != null && ov.n > 0 ? `:${ov.n}` : '';
    const customLabel = `★ ${bankShort}${selectedVal || codeHint || 'auto'}${nPart}`;
    html += `<optgroup label="Live Browser Swap"><option value="__custom__" selected>${customLabel}</option></optgroup>`;
  }

  for (const grp of SOUND_PRESETS) {
    html += `<optgroup label="${grp.group}">`;
    for (const item of grp.items) {
      let label = item.label;
      if (item.value === '' && codeHint) {
        const b = codeBank ? `${codeBank.replace(/^Roland/, '')}:` : '';
        label = `Auto (${(b + codeHint).slice(0, 13)})`;
      }
      const sel = !hasCustomSwap && item.value === selectedVal ? ' selected' : '';
      html += `<option value="${item.value}"${sel}>${label}</option>`;
    }
    html += `</optgroup>`;
  }
  return html;
}

let draggedVoiceName = null;

function renderVoiceList() {
  const ordered = getOrderedVoices();
  el.voiceCount.textContent = String(ordered.length);
  el.voiceList.innerHTML = '';
  voiceRowRefs.clear();

  if (!ordered.length) {
    el.voiceList.innerHTML = '<div class="empty-state">No tracks detected in this file.</div>';
    return;
  }

  ordered.forEach(({ voice: v, origIdx: idx }) => {
    const liveVoice = engine.voices[idx];
    const ov = engine.getOverride(v.name, v.initiallyMuted, v.initiallySoloed);
    const hasMask = Boolean(liveVoice?.hasMask || v.hasMask);

    const row = document.createElement('div');
    row.className = 'voice-row';
    row.dataset.voiceName = v.name;
    if (idx === state.selectedVoiceIdx) row.classList.add('selected');
    if (ov.muted) row.classList.add('is-muted');

    // Drag-to-reorder drop targets on each row
    row.addEventListener('dragover', (e) => {
      if (!draggedVoiceName || draggedVoiceName === v.name) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = row.getBoundingClientRect();
      const above = e.clientY < rect.top + rect.height / 2;
      row.classList.toggle('drop-above', above);
      row.classList.toggle('drop-below', !above);
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('drop-above', 'drop-below');
    });
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drop-above', 'drop-below');
      if (!draggedVoiceName || draggedVoiceName === v.name) return;
      const rect = row.getBoundingClientRect();
      const above = e.clientY < rect.top + rect.height / 2;
      const fromIdx = state.voiceOrder.indexOf(draggedVoiceName);
      if (fromIdx === -1) return;
      state.voiceOrder.splice(fromIdx, 1);
      let toIdx = state.voiceOrder.indexOf(v.name);
      if (toIdx === -1) toIdx = state.voiceOrder.length;
      else if (!above) toIdx += 1;
      state.voiceOrder.splice(toIdx, 0, draggedVoiceName);
      saveVoiceOrder();
      renderVoiceList();
      drawAllTimelines();
      syncDraftAndGitHubUI();
    });

    // Left mixer strip
    const strip = document.createElement('div');
    strip.className = 'voice-strip';

    const led = document.createElement('span');
    led.className = 'activity-led';

    // Draggable handle wrapping grip + track name (clicking selects, dragging reorders)
    const dragHandle = document.createElement('div');
    dragHandle.className = 'voice-drag-handle';
    dragHandle.draggable = true;
    dragHandle.title = `${v.name} (line ${v.startLine}) — click to edit code • drag to reorder track`;

    dragHandle.addEventListener('dragstart', (e) => {
      draggedVoiceName = v.name;
      row.classList.add('dragging-row');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', v.name);
    });
    dragHandle.addEventListener('dragend', () => {
      draggedVoiceName = null;
      row.classList.remove('dragging-row');
      el.voiceList.querySelectorAll('.drop-above, .drop-below').forEach((n) => {
        n.classList.remove('drop-above', 'drop-below');
      });
    });

    const grip = document.createElement('span');
    grip.className = 'drag-grip';
    grip.textContent = '⋮⋮';

    const nameBtn = document.createElement('button');
    nameBtn.className = 'voice-name-btn';
    nameBtn.textContent = v.name;
    nameBtn.addEventListener('click', () => selectVoice(idx));

    dragHandle.append(grip, nameBtn);

    // M / S / ∞ toggles
    const toggles = document.createElement('div');
    toggles.className = 'voice-toggles';

    const muteBtn = document.createElement('button');
    muteBtn.className = `vbtn mute${ov.muted ? ' active' : ''}`;
    muteBtn.textContent = 'M';
    muteBtn.title = 'Mute voice';
    muteBtn.addEventListener('click', () => {
      ov.muted = !ov.muted;
      muteBtn.classList.toggle('active', ov.muted);
      row.classList.toggle('is-muted', ov.muted);
      syncDraftAndGitHubUI();
    });

    const soloBtn = document.createElement('button');
    soloBtn.className = `vbtn solo${ov.solo ? ' active' : ''}`;
    soloBtn.textContent = 'S';
    soloBtn.title = 'Solo voice (click again to unsolo)';
    soloBtn.addEventListener('click', () => {
      ov.solo = !ov.solo;
      soloBtn.classList.toggle('active', ov.solo);
    });

    const forceBtn = document.createElement('button');
    forceBtn.className = `vbtn force${ov.forceOn ? ' active' : ''}`;
    forceBtn.textContent = '∞';
    forceBtn.disabled = !hasMask;
    forceBtn.title = hasMask
      ? 'Bypass arrangement .mask() — hear this voice right now regardless of bar'
      : 'No top-level .mask() on this voice';
    forceBtn.addEventListener('click', () => {
      ov.forceOn = !ov.forceOn;
      forceBtn.classList.toggle('active', ov.forceOn);
    });

    toggles.append(muteBtn, soloBtn, forceBtn);

    // Gain trim knob
    const gainCell = makeKnobCell({
      label: 'VOL',
      min: 0,
      max: 2,
      step: 0.02,
      value: ov.gainMul,
      display: `${Math.round(ov.gainMul * 100)}%`,
      modified: Math.abs(ov.gainMul - 1) > 0.01,
      title: 'Relative volume trim (100% = code volume; Bake writes it into code & resets trim to 100%; double-click to reset)',
      onInput: (val, setDisp, setMod) => {
        ov.gainMul = val;
        setDisp(`${Math.round(val * 100)}%`);
        setMod(Math.abs(val - 1) > 0.01);
        syncDraftAndGitHubUI();
      },
      onReset: (setVal, setDisp, setMod) => {
        ov.gainMul = 1.0;
        setVal(1.0);
        setDisp('100%');
        setMod(false);
        syncDraftAndGitHubUI();
      },
    });

    // LPF knob (log scale, AUTO default)
    const lpfInit = ov.lpf != null ? freqToSlider(ov.lpf, LPF_MIN, LPF_MAX) : 1;
    const lpfCell = makeKnobCell({
      label: 'LPF',
      min: 0,
      max: 1,
      step: 0.01,
      value: lpfInit,
      display: ov.lpf != null ? formatHz(ov.lpf) : 'AUTO',
      modified: ov.lpf != null,
      title: 'Low-pass filter override (double-click for AUTO)',
      onInput: (val, setDisp, setMod) => {
        const hz = sliderToFreq(val, LPF_MIN, LPF_MAX);
        ov.lpf = hz;
        setDisp(formatHz(hz));
        setMod(true);
        syncDraftAndGitHubUI();
      },
      onReset: (setVal, setDisp, setMod) => {
        ov.lpf = null;
        setVal(1);
        setDisp('AUTO');
        setMod(false);
        syncDraftAndGitHubUI();
      },
    });

    // HPF knob (log scale, AUTO default)
    const hpfInit = ov.hpf != null ? freqToSlider(ov.hpf, HPF_MIN, HPF_MAX) : 0;
    const hpfCell = makeKnobCell({
      label: 'HPF',
      min: 0,
      max: 1,
      step: 0.01,
      value: hpfInit,
      display: ov.hpf != null ? formatHz(ov.hpf) : 'AUTO',
      modified: ov.hpf != null,
      title: 'High-pass filter override (double-click for AUTO)',
      onInput: (val, setDisp, setMod) => {
        const hz = sliderToFreq(val, HPF_MIN, HPF_MAX);
        ov.hpf = hz;
        setDisp(formatHz(hz));
        setMod(true);
        syncDraftAndGitHubUI();
      },
      onReset: (setVal, setDisp, setMod) => {
        ov.hpf = null;
        setVal(0);
        setDisp('AUTO');
        setMod(false);
        syncDraftAndGitHubUI();
      },
    });

    // Room (reverb) knob
    const roomCell = makeKnobCell({
      label: 'REV',
      min: 0,
      max: 1,
      step: 0.02,
      value: ov.room != null ? ov.room : (v.hints?.room ?? 0.25),
      display: ov.room != null ? `${Math.round(ov.room * 100)}%` : 'AUTO',
      modified: ov.room != null,
      title: 'Reverb room override (double-click for AUTO)',
      onInput: (val, setDisp, setMod) => {
        ov.room = val;
        setDisp(`${Math.round(val * 100)}%`);
        setMod(true);
        syncDraftAndGitHubUI();
      },
      onReset: (setVal, setDisp, setMod) => {
        ov.room = null;
        setVal(v.hints?.room ?? 0.25);
        setDisp('AUTO');
        setMod(false);
        syncDraftAndGitHubUI();
      },
    });

    // Sound quick-swap selector + Samples & Banks browse trigger
    const hasSoundSwap = Boolean(ov.sound || (ov.bank && ov.bank !== '__none__') || ov.n != null);
    const soundSel = document.createElement('select');
    soundSel.className = `sound-select${hasSoundSwap ? ' modified' : ''}`;
    soundSel.title = 'Audition another synth/sample live on this voice';
    soundSel.innerHTML = buildSoundOptionsHtml(ov, v.hints?.sound, v.hints?.bank);
    soundSel.addEventListener('change', () => {
      if (soundSel.value === '__custom__') return;
      ov.sound = soundSel.value;
      ov.bank = '';
      ov.n = null;
      if (engine.booted && ov.sound) {
        engine.preloadSoundSpec({ s: ov.sound }).catch(() => {});
      }
      soundSel.classList.toggle('modified', Boolean(ov.sound));
      sampleBrowser.refreshVoiceContext();
      syncDraftAndGitHubUI();
    });

    const browseBtn = document.createElement('button');
    browseBtn.className = `vbtn browse${hasSoundSwap ? ' active' : ''}`;
    browseBtn.textContent = '🔊';
    browseBtn.title = `Browse & audition drum banks / samples for ${v.name}`;
    browseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      selectVoice(idx);
      ensureInspectorExpanded();
      el.toggleBrowserBtn.classList.add('active');
      sampleBrowser.openForVoice(v);
      requestAnimationFrame(() => drawAllTimelines());
    });

    strip.append(led, dragHandle, toggles, gainCell, lpfCell, hpfCell, roomCell, soundSel, browseBtn);

    // Right arrangement timeline canvas
    const tlWrap = document.createElement('div');
    tlWrap.className = 'voice-timeline-wrap';
    const canvas = document.createElement('canvas');
    canvas.className = 'voice-canvas';
    tlWrap.appendChild(canvas);

    tlWrap.addEventListener('click', (e) => {
      selectVoice(idx);
      const rect = tlWrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(0.999, (e.clientX - rect.left) / rect.width));
      const bar = Math.floor(ratio * state.horizonBars);
      engine.jumpToBar(bar);
      syncLoopUI();
      drawAllTimelines();
    });

    row.append(strip, tlWrap);
    el.voiceList.appendChild(row);
    voiceRowRefs.set(v.name, { row, led, canvas, tlWrap });
  });

  requestAnimationFrame(() => drawAllTimelines());
}

function makeKnobCell({ label, min, max, step, value, display, modified, title, onInput, onReset }) {
  const cell = document.createElement('div');
  cell.className = `knob-cell${modified ? ' modified' : ''}`;
  cell.title = title;

  const top = document.createElement('div');
  top.className = 'knob-top';
  const lbl = document.createElement('span');
  lbl.textContent = label;
  const valSpan = document.createElement('span');
  valSpan.className = 'knob-val';
  valSpan.textContent = display;
  top.append(lbl, valSpan);

  const input = document.createElement('input');
  input.type = 'range';
  input.min = min;
  input.max = max;
  input.step = step;
  input.value = value;

  const setDisp = (txt) => { valSpan.textContent = txt; };
  const setMod = (m) => { cell.classList.toggle('modified', m); };
  const setVal = (v) => { input.value = v; };

  input.addEventListener('input', () => onInput(parseFloat(input.value), setDisp, setMod));
  input.addEventListener('dblclick', () => onReset(setVal, setDisp, setMod));
  top.addEventListener('dblclick', () => onReset(setVal, setDisp, setMod));

  cell.append(top, input);
  return cell;
}

// ---------- Focused Code Inspector (Side-by-Side CodeMirror + Mask Painter) ----------
function destroyFocusedEditors() {
  for (const ed of state.focusedEditors) {
    ed.handle?.destroy();
  }
  state.focusedEditors = [];
}

function selectVoice(idx) {
  state.selectedVoiceIdx = idx;
  const voices = state.parsed?.voices || [];
  voices.forEach((v, i) => {
    const ref = voiceRowRefs.get(v.name);
    if (ref) ref.row.classList.toggle('selected', i === idx);
  });
  renderFocusedEditor();
  sampleBrowser.refreshVoiceContext();
}

function buildMaskPainterWidget(voice, voiceBlockIdx) {
  const wrap = document.createElement('div');
  wrap.className = 'mask-painter';

  // Use 16 steps for 16-bar songs, 32 for 32-bar, or 32 2-bar blocks / 64 bars (up to 64 cells)
  const bars = Math.min(64, state.horizonBars);
  const barData = state.voiceBars.get(voice.name) || estimateVoiceBars(voice, bars);
  const flags = Array.from({ length: bars }, (_, b) => Boolean(barData[b]?.count > 0));

  const head = document.createElement('div');
  head.className = 'mask-painter-head';
  head.innerHTML = `<span><strong>Arrangement Mask</strong> (${bars} bars — click/drag to paint on/off)</span>`;

  const actions = document.createElement('div');
  actions.className = 'mask-painter-actions';

  const commitPaintedMask = () => {
    const maskStr = compressMaskBars(flags);
    const edEntry = state.focusedEditors.find((e) => e.blockIdx === voiceBlockIdx);
    if (!edEntry) return;
    const currentLine = edEntry.handle.getValue();
    const updatedLine = upsertMaskInVoiceLine(currentLine, maskStr);
    if (updatedLine !== currentLine) {
      edEntry.handle.setValue(updatedLine);
      syncCodeFromFocusedEditors();
      evaluateCurrentCode({ autostart: false, preserveOverrides: true });
    }
  };

  const makeActionBtn = (txt, fn) => {
    const b = document.createElement('button');
    b.className = 'snippet-chip';
    b.textContent = txt;
    b.addEventListener('click', fn);
    return b;
  };

  const paintCells = [];
  const refreshCells = () => {
    paintCells.forEach((c, i) => c.classList.toggle('on', flags[i]));
  };

  actions.append(
    makeActionBtn('All On', () => { flags.fill(true); refreshCells(); commitPaintedMask(); }),
    makeActionBtn('All Off', () => { flags.fill(false); refreshCells(); commitPaintedMask(); }),
    makeActionBtn('Invert', () => { for (let i = 0; i < flags.length; i++) flags[i] = !flags[i]; refreshCells(); commitPaintedMask(); }),
  );
  head.appendChild(actions);

  const grid = document.createElement('div');
  grid.className = 'mask-grid';
  grid.style.gridTemplateColumns = `repeat(${bars}, 1fr)`;

  let paintingVal = null;
  let dirtyPaint = false;

  for (let b = 0; b < bars; b++) {
    const cell = document.createElement('div');
    cell.className = `mask-cell${flags[b] ? ' on' : ''}${b > 0 && b % 8 === 0 ? ' group-start' : ''}`;
    cell.title = `Bar ${b}`;

    cell.addEventListener('mousedown', (e) => {
      e.preventDefault();
      paintingVal = !flags[b];
      flags[b] = paintingVal;
      cell.classList.toggle('on', paintingVal);
      dirtyPaint = true;
    });
    cell.addEventListener('mouseenter', () => {
      if (paintingVal === null) return;
      if (flags[b] !== paintingVal) {
        flags[b] = paintingVal;
        cell.classList.toggle('on', paintingVal);
        dirtyPaint = true;
      }
    });

    paintCells.push(cell);
    grid.appendChild(cell);
  }

  const onUp = () => {
    if (paintingVal !== null) {
      paintingVal = null;
      if (dirtyPaint) {
        dirtyPaint = false;
        commitPaintedMask();
      }
    }
  };
  window.addEventListener('mouseup', onUp);
  // Track cleanup when inspector re-renders
  wrap._cleanup = () => window.removeEventListener('mouseup', onUp);

  const ticks = document.createElement('div');
  ticks.className = 'mask-ticks';
  const step = bars <= 16 ? 4 : bars <= 32 ? 8 : 8;
  for (let b = 0; b < bars; b += step) {
    const sp = document.createElement('span');
    sp.textContent = String(b);
    ticks.appendChild(sp);
  }
  const endSp = document.createElement('span');
  endSp.textContent = String(bars);
  ticks.appendChild(endSp);

  wrap.append(head, grid, ticks);
  return wrap;
}

function renderFocusedEditor() {
  // Clean up any previous editors, mask listeners, and detail split listeners
  el.focusedEditorWrap.querySelectorAll('.mask-painter, .detail-resizer').forEach((n) => n._cleanup?.());
  destroyFocusedEditors();

  const voices = state.parsed?.voices || [];
  const voice = voices[state.selectedVoiceIdx];
  const totalLines = state.code ? state.code.split('\n').length : 0;
  el.tabFocused.textContent = voice ? `Selected Track: ${voice.name}` : 'Selected Track';
  el.tabFull.textContent = `Whole Song (${totalLines} lines)`;

  if (!voice) {
    el.focusedEditorWrap.innerHTML = '<div class="empty-state">Click any track above to edit its code, or switch to "Whole Song".</div>';
    return;
  }

  // Sync extra per-voice controls in header (Delay, Transpose)
  const ov = engine.getOverride(voice.name, voice.initiallyMuted, voice.initiallySoloed);
  el.focusedDelay.value = ov.delay != null ? ov.delay : (voice.hints?.delay ?? 0);
  el.focusedDelayVal.textContent = ov.delay != null ? `${Math.round(ov.delay * 100)}%` : 'AUTO';
  el.focusedTranspose.value = String(ov.transpose || 0);

  // Build focused editable code blocks
  state.focusedBlocks = getFocusedVoiceBlocks(state.code, state.parsed, state.selectedVoiceIdx);
  el.focusedEditorWrap.innerHTML = '';

  const defBlocks = state.focusedBlocks
    .map((blk, blockIdx) => ({ blk, blockIdx }))
    .filter((x) => x.blk.role === 'def');
  const voiceBlocks = state.focusedBlocks
    .map((blk, blockIdx) => ({ blk, blockIdx }))
    .filter((x) => x.blk.role === 'voice');

  const createBlockCard = ({ blk, blockIdx }, showSnippets = false) => {
    const card = document.createElement('div');
    card.className = 'code-block-card';

    const roleTitle =
      blk.role === 'def'
        ? `Sound & Pattern (${blk.label})`
        : voice.isArrangeVoice
          ? blk.label
          : voice.isSinglePattern
            ? 'Main Pattern'
            : `Arrangement / Output (${voice.label}:)`;

    const meta = document.createElement('div');
    meta.className = 'code-block-meta';
    meta.innerHTML = `<span class="block-role">${roleTitle}</span><span>lines ${blk.startLine}–${blk.endLine}</span>`;
    card.appendChild(meta);

    let editorHandle = null;

    if (showSnippets) {
      const bar = document.createElement('div');
      bar.className = 'snippet-bar';
      for (const snip of QUICK_SNIPPETS) {
        const chip = document.createElement('button');
        chip.className = 'snippet-chip';
        chip.textContent = snip.label;
        chip.title = snip.title;
        chip.addEventListener('click', () => {
          editorHandle?.insertSnippet(snip.code);
        });
        bar.appendChild(chip);
      }
      const cheat = document.createElement('span');
      cheat.className = 'cheat-pill';
      cheat.textContent = '? mini-notation';
      cheat.title = '~ rest  |  *4 repeat  |  /2 slow  |  <a b> alternate bars  |  [a|b] random pool  |  @4 hold 4 bars  |  ?0.4 probability  |  (3,8) euclidean';
      bar.appendChild(cheat);
      card.appendChild(bar);
    }

    const host = document.createElement('div');
    host.className = 'editor-host';
    card.appendChild(host);

    editorHandle = createStrudelEditor(host, {
      value: blk.text,
      startLine: blk.startLine,
      getFileSymbols,
      onChange: () => syncCodeFromFocusedEditors(),
      onApply: () => evaluateCurrentCode({ autostart: false, preserveOverrides: true }),
      onScrubApply: () => evaluateCurrentCode({ autostart: false, preserveOverrides: true }),
    });
    state.focusedEditors.push({ blockIdx, handle: editorHandle });

    return card;
  };

  if (defBlocks.length > 0 && voiceBlocks.length > 0) {
    // Side-by-side layout: Left = Sound & Pattern definitions | Resizer | Right = Mask Painter + Arrangement ($:)
    const leftPane = document.createElement('div');
    leftPane.className = 'detail-pane detail-pane-left';
    defBlocks.forEach((item, i) => {
      leftPane.appendChild(createBlockCard(item, i === defBlocks.length - 1));
    });

    const resizer = document.createElement('div');
    resizer.className = 'detail-resizer';
    resizer.title = 'Drag to resize left/right code panes (double-click to reset)';
    attachDetailSplitResizer(resizer, el.focusedEditorWrap);

    const rightPane = document.createElement('div');
    rightPane.className = 'detail-pane detail-pane-right';
    if (!voice.isSinglePattern && !voice.isArrangeVoice) {
      rightPane.appendChild(buildMaskPainterWidget(voice, voiceBlocks[0].blockIdx));
    }
    voiceBlocks.forEach((item) => {
      rightPane.appendChild(createBlockCard(item, false));
    });

    el.focusedEditorWrap.append(leftPane, resizer, rightPane);
  } else {
    // Inline voice (no separate let/const definition): Left = Code with snippets | Right = Mask Painter (if multi-voice)
    const soloItem = voiceBlocks[0] || defBlocks[0];
    if (!voice.isSinglePattern && soloItem) {
      const leftPane = document.createElement('div');
      leftPane.className = 'detail-pane detail-pane-left';
      leftPane.appendChild(createBlockCard(soloItem, true));

      const resizer = document.createElement('div');
      resizer.className = 'detail-resizer';
      resizer.title = 'Drag to resize left/right panes (double-click to reset)';
      attachDetailSplitResizer(resizer, el.focusedEditorWrap);

      const rightPane = document.createElement('div');
      rightPane.className = 'detail-pane detail-pane-right';
      rightPane.appendChild(buildMaskPainterWidget(voice, soloItem.blockIdx));

      el.focusedEditorWrap.append(leftPane, resizer, rightPane);
    } else if (soloItem) {
      const soloPane = document.createElement('div');
      soloPane.className = 'detail-pane detail-pane-solo';
      soloPane.appendChild(createBlockCard(soloItem, true));
      el.focusedEditorWrap.appendChild(soloPane);
    }
  }
}

function attachDetailSplitResizer(resizer, container) {
  const applyPct = (pct) => {
    const clamped = Math.max(28, Math.min(78, pct));
    document.documentElement.style.setProperty('--detail-split', `${clamped.toFixed(1)}%`);
    try { localStorage.setItem('strudel-live-detail-split', String(clamped.toFixed(1))); } catch {}
  };
  try {
    const saved = parseFloat(localStorage.getItem('strudel-live-detail-split') || '');
    if (Number.isFinite(saved) && saved >= 28 && saved <= 78) {
      document.documentElement.style.setProperty('--detail-split', `${saved}%`);
    }
  } catch {}

  let dragging = false;
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'ew-resize';
  });
  resizer.addEventListener('dblclick', () => applyPct(62));
  const onMove = (e) => {
    if (!dragging) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    applyPct(pct);
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove('dragging');
    document.body.style.cursor = '';
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  resizer._cleanup = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
}

function syncCodeFromFocusedEditors() {
  if (state.focusedEditors.length !== state.focusedBlocks.length) return;
  const newTexts = new Array(state.focusedBlocks.length);
  for (const ed of state.focusedEditors) {
    newTexts[ed.blockIdx] = ed.handle.getValue();
  }
  const nextCode = applyFocusedBlocks(state.code, state.focusedBlocks, newTexts);
  if (nextCode !== state.code) {
    pushUndo(state.code);
    state.code = nextCode;
    setFullEditorCode(state.code);
    state.parsed = parseStrudelFile(state.code);
    // Refresh block offsets after splice without losing cursor
    state.focusedBlocks = getFocusedVoiceBlocks(state.code, state.parsed, state.selectedVoiceIdx);
    state.dirtyEval = true;
    scheduleDraftSave();
    setStatus('Modified — press Ctrl+Enter to hot-swap', 'busy');
  }
}

function pushUndo(prevCode) {
  if (state.codeHistory.length && state.codeHistory[state.codeHistory.length - 1] === prevCode) return;
  state.codeHistory.push(prevCode);
  if (state.codeHistory.length > 40) state.codeHistory.shift();
  updateUndoBtn();
}

function updateUndoBtn() {
  el.undoCodeBtn.disabled = state.codeHistory.length === 0;
}

// ---------- Arrangement & Ruler Canvas Drawing ----------
function setupHiDPICanvas(canvas, parent) {
  const rect = parent.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(100, Math.floor(rect.width));
  const h = Math.max(24, Math.floor(rect.height));
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function drawRuler() {
  const { ctx, w, h } = setupHiDPICanvas(el.rulerCanvas, el.rulerWrap);
  const bars = state.horizonBars;
  const barW = w / bars;

  ctx.fillStyle = '#0e131d';
  ctx.fillRect(0, 0, w, h);

  // Multi-track stacked miniature overview of ALL tracks in the top 36px of the ruler!
  // Follows the user's custom vertical drag order.
  const orderedVoices = getOrderedVoices();
  const mapTop = 4;
  const mapH = Math.max(16, h - 22);
  if (orderedVoices.length > 0) {
    const laneH = Math.max(1.5, Math.min(4, mapH / orderedVoices.length));
    for (let vi = 0; vi < orderedVoices.length; vi++) {
      const v = orderedVoices[vi].voice;
      const ov = engine.getOverride(v.name, v.initiallyMuted, v.initiallySoloed);
      const data = state.voiceBars.get(v.name);
      if (!data) continue;
      const color = getVoiceColor(v.name);
      const y = mapTop + vi * laneH;
      ctx.globalAlpha = ov.muted ? 0.2 : 0.9;
      for (let b = 0; b < bars && b < data.length; b++) {
        const cell = data[b];
        if (!cell || cell.count === 0) continue;
        ctx.fillStyle = cell.changed === false ? color.dim : color.fill;
        ctx.fillRect(b * barW + 0.3, y, Math.max(1, barW - 0.6), Math.max(1, laneH - 0.5));
      }
    }
    ctx.globalAlpha = 1;
  }

  // Loop range highlight (or active drag range)
  const loopActive = engine.clock.loopEnabled || state.dragLoop;
  if (loopActive) {
    const ls = state.dragLoop
      ? Math.min(state.dragLoop.startBar, state.dragLoop.currentBar)
      : engine.clock.loopStart;
    const le = state.dragLoop
      ? Math.max(state.dragLoop.startBar, state.dragLoop.currentBar) + 1
      : engine.clock.loopEnd;
    const x0 = (ls / bars) * w;
    const x1 = (Math.min(bars, le) / bars) * w;
    ctx.fillStyle = 'rgba(251, 191, 36, 0.2)';
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
    ctx.fillStyle = '#fbbf24';
    ctx.fillRect(x0, h - 3, Math.max(2, x1 - x0), 3);
  }

  // Bar ticks & labels
  const labelEvery = bars <= 16 ? 1 : bars <= 32 ? 2 : bars <= 64 ? 4 : 8;
  ctx.font = '10px "JetBrains Mono", Consolas, monospace';
  ctx.textBaseline = 'bottom';
  for (let b = 0; b < bars; b++) {
    const x = Math.floor(b * barW) + 0.5;
    const isMajor = b % 8 === 0;
    const isMid = b % 4 === 0;
    ctx.strokeStyle = isMajor ? 'rgba(139, 155, 180, 0.38)' : isMid ? 'rgba(139, 155, 180, 0.14)' : 'rgba(139, 155, 180, 0.05)';
    ctx.beginPath();
    ctx.moveTo(x, isMajor ? 0 : h - 16);
    ctx.lineTo(x, h);
    ctx.stroke();

    if (b % labelEvery === 0) {
      ctx.fillStyle = isMajor ? '#d8e3f4' : '#7385a3';
      ctx.fillText(String(b), x + 3, h - 3);
    }
  }

  // Playhead line
  drawPlayheadOnCanvas(ctx, w, h, bars);
}

function drawVoiceTimeline(voiceName, barData) {
  const ref = voiceRowRefs.get(voiceName);
  if (!ref) return;
  const { ctx, w, h } = setupHiDPICanvas(ref.canvas, ref.tlWrap);
  const bars = state.horizonBars;
  const barW = w / bars;

  ctx.clearRect(0, 0, w, h);

  // Subtle 8-bar background grid lines
  for (let b = 0; b < bars; b += 8) {
    const x = Math.floor(b * barW) + 0.5;
    ctx.strokeStyle = 'rgba(139, 155, 180, 0.14)';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }

  // Loop tint
  if (engine.clock.loopEnabled) {
    const x0 = (engine.clock.loopStart / bars) * w;
    const x1 = (Math.min(bars, engine.clock.loopEnd) / bars) * w;
    ctx.fillStyle = 'rgba(251, 191, 36, 0.1)';
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
  }

  // Voice density & novelty bars (read from persistent state.voiceBars — never wiped!)
  const data = barData || state.voiceBars.get(voiceName);
  const color = getVoiceColor(voiceName);
  if (data) {
    const maxCount = Math.max(4, ...data.map((d) => d?.count || 0));
    const padY = 5;
    const maxH = Math.max(6, h - padY * 2);

    for (let b = 0; b < bars && b < data.length; b++) {
      const cell = data[b];
      if (!cell || cell.count === 0) continue;
      const frac =
        cell.changed === null && typeof cell.level === 'number'
          ? Math.max(0.25, cell.level * 0.78)
          : Math.min(1, Math.sqrt(cell.count / maxCount));
      const bh = Math.max(5, Math.round(frac * maxH));
      const x = b * barW + 0.8;
      const bw = Math.max(1.5, barW - 1.6);
      const y = h - padY - bh;

      if (cell.changed === false) {
        // Deep-scanned repeating bar (identical to previous bar)
        ctx.fillStyle = color.dim;
        ctx.fillRect(x, y, bw, bh);
      } else {
        // Active or evolving bar
        ctx.fillStyle = color.fill;
        ctx.fillRect(x, y, bw, bh);
        if (cell.changed === true) {
          ctx.fillStyle = color.top;
          ctx.fillRect(x, y, bw, 2);
        }
      }
    }
  }

  drawPlayheadOnCanvas(ctx, w, h, bars);
}

function drawPlayheadOnCanvas(ctx, w, h, bars) {
  const songCycle = engine.getSongCycle();
  const wrapped = ((songCycle % bars) + bars) % bars;
  const px = (wrapped / bars) * w;
  ctx.fillStyle = '#38bdf8';
  ctx.fillRect(px - 1, 0, 2, h);
}

function drawAllTimelines() {
  drawRuler();
  const voices = state.parsed?.voices || [];
  for (const v of voices) {
    drawVoiceTimeline(v.name);
  }
}

// ---------- 60fps Lightweight Animation Loop (Playhead + Activity LEDs) ----------
let lastDrawTs = 0;
function animFrame(ts) {
  const songCycle = engine.getSongCycle();
  const barIdx = Math.floor(songCycle);
  const beat = Math.floor((songCycle - barIdx) * 4) + 1;
  el.barCounter.textContent = `${String(barIdx).padStart(2, '0')}.${beat}`;

  // Update activity LEDs
  const now = performance.now();
  for (const [name, ref] of voiceRowRefs.entries()) {
    const last = engine.lastHit.get(name) || 0;
    ref.led.classList.toggle('lit', engine.playing && now - last < 130);
  }

  // Redraw playhead at ~24fps while playing (zero layout thrash, super light CPU)
  if (engine.playing && ts - lastDrawTs > 42) {
    lastDrawTs = ts;
    drawAllTimelines();
  }

  requestAnimationFrame(animFrame);
}

// ---------- Loop & Seed UI Sync ----------
function syncLoopUI() {
  el.loopToggleBtn.classList.toggle('active', engine.clock.loopEnabled);
  el.loopStartInput.value = engine.clock.loopStart;
  el.loopEndInput.value = engine.clock.loopEnd;
}

function updateSeedUI() {
  el.seedLockBtn.classList.toggle('active', engine.seedLocked);
  el.seedLockBtn.textContent = engine.seedLocked
    ? `🔒 #${engine.currentSeed}`
    : '🔓 Free';
}

// ---------- Bake, Save, Copy, Open in strudel.cc ----------
function bakeVoices(indices, { includeOrder = false, silent = false } = {}) {
  if (!state.parsed) return { baked: false, changes: [] };
  const selectedName = state.parsed.voices[state.selectedVoiceIdx]?.name || null;
  let nextCode = state.code;
  const allChanges = [];

  // Re-parse after each voice bake so offsets stay exact!
  for (const idx of indices) {
    const parsedNow = parseStrudelFile(nextCode);
    const v = parsedNow.voices[idx];
    if (!v) continue;
    const ov = engine.getOverride(v.name, v.initiallyMuted, v.initiallySoloed);
    const { code: baked, changes } = bakeVoiceOverridesToCode(nextCode, parsedNow, idx, ov);
    if (changes.length) {
      nextCode = baked;
      allChanges.push(`${v.name}: ${changes.join(', ')}`);
      // Reset live overrides for this voice now that they live in code!
      engine.resetVoiceOverride(v.name, {
        initiallyMuted: ov.muted,
        initiallySoloed: ov.solo,
      });
    }
  }

  // Optionally bake custom `$:` track order into the file as well
  let orderBaked = false;
  if (includeOrder && state.voiceOrder.length > 1) {
    const parsedForOrder = parseStrudelFile(nextCode);
    const { code: reordered, changed } = reorderVoicesInCode(nextCode, parsedForOrder, state.voiceOrder);
    if (changed) {
      nextCode = reordered;
      orderBaked = true;
      allChanges.push('track order');
    }
  }

  if (!allChanges.length) {
    if (!silent) showToast('No live tweaks to bake');
    return { baked: false, changes: [] };
  }

  pushUndo(state.code);
  state.code = nextCode;
  state.parsed = parseStrudelFile(state.code);
  if (selectedName) {
    const newIdx = state.parsed.voices.findIndex((v) => v.name === selectedName);
    if (newIdx !== -1) state.selectedVoiceIdx = newIdx;
  }
  if (orderBaked) {
    state.voiceOrder = state.parsed.voices.map((v) => v.name);
    clearSavedVoiceOrder();
  }
  setFullEditorCode(state.code);
  scheduleDraftSave(true);
  evaluateCurrentCode({ autostart: false, preserveOverrides: true });
  if (!silent) {
    const pushHint = hasGitHubToken() ? ' — click ↑ Push to save to GitHub' : '';
    showToast(`Baked into code (trim reset to 100%): ${allChanges.slice(0, 3).join(' • ')}${allChanges.length > 3 ? '…' : ''}${pushHint}`);
  }
  return { baked: true, changes: allChanges };
}

// ---------- Local Drafts & Direct GitHub Push (Options 1 + 3) ----------

let draftSaveTimer = null;

function isCodeDirtyFromRepo() {
  return Boolean(state.currentFile && state.serverCode !== '' && state.code !== state.serverCode);
}

function hasCustomTrackOrder() {
  if (!state.parsed?.isMultiVoice || state.parsed.isArrangeMultiVoice) return false;
  const voices = state.parsed.voices || [];
  if (voices.length < 2 || !state.voiceOrder.length) return false;
  const fileNames = voices.map((v) => v.name);
  const effective = state.voiceOrder.filter((n) => fileNames.includes(n));
  for (const n of fileNames) {
    if (!effective.includes(n)) effective.push(n);
  }
  return effective.some((n, i) => n !== fileNames[i]);
}

function summarizeUnbakedChanges() {
  const voices = state.parsed?.voices || [];
  const items = [];
  const mutedNames = [];

  for (const v of voices) {
    const ov = engine.overrides.get(v.name);
    if (!ov) continue;
    const parts = [];
    if (Math.abs((ov.gainMul ?? 1) - 1) > 0.01) parts.push(`VOL ${Math.round(ov.gainMul * 100)}%`);
    if (ov.lpf != null) parts.push(`LPF ${formatHz(ov.lpf)}`);
    if (ov.hpf != null) parts.push(`HPF ${formatHz(ov.hpf)}`);
    if (ov.room != null) parts.push(`REV ${Math.round(ov.room * 100)}%`);
    if (ov.delay != null) parts.push(`DEL ${Math.round(ov.delay * 100)}%`);
    if (ov.sound || (ov.bank && ov.bank !== '') || ov.n != null) parts.push('sound');
    if (ov.transpose && ov.transpose !== 0) parts.push(`${ov.transpose > 0 ? '+' : ''}${ov.transpose}st`);
    if (!v.isSinglePattern && !v.isArrangeVoice && Boolean(ov.muted) !== Boolean(v.initiallyMuted)) {
      parts.push(ov.muted ? 'muted' : 'unmuted');
      if (ov.muted) mutedNames.push(v.name);
    }
    if (parts.length) {
      items.push(`${v.name} (${parts.join(', ')})`);
    }
  }

  const hasOrder = hasCustomTrackOrder();
  if (hasOrder) items.push('track order');

  return {
    items,
    mutedNames,
    hasOrder,
    hasAny: items.length > 0,
  };
}

function hasUnbakedLiveTweaks() {
  return summarizeUnbakedChanges().hasAny;
}

function refreshTrackSelectDraftMarkers() {
  for (const opt of el.trackSelect.querySelectorAll('option')) {
    const base = opt.dataset.baseLabel;
    if (!base) continue;
    const isCurDirty = state.currentFile?.path === opt.value && isCodeDirtyFromRepo();
    opt.textContent = (isCurDirty || hasDraft(opt.value)) ? `● ${base}` : base;
  }
}

function syncDraftAndGitHubUI() {
  const dirty = isCodeDirtyFromRepo();
  const unbaked = hasUnbakedLiveTweaks();
  const hasPushableChanges = dirty || unbaked;
  const connected = hasGitHubToken();

  el.draftBadge.classList.toggle('hidden', !dirty);
  el.draftBadge.classList.toggle('stale', dirty && state.draftStale);
  el.draftBadge.textContent = state.draftStale ? '● Draft (repo updated)' : '● Draft';
  el.revertBtn.classList.toggle('hidden', !dirty);

  el.pushGithubBtn.classList.toggle('connected', connected);
  el.pushGithubBtn.classList.toggle('has-draft', connected && hasPushableChanges);
  el.pushGithubBtn.textContent = connected ? (hasPushableChanges ? '↑ Push ●' : '↑ Push') : '↑ GitHub';
  el.pushGithubBtn.title = connected
    ? 'Auto-bake live tweaks & push directly to GitHub (Ctrl+S)'
    : 'Connect your Fine-Grained GitHub token to push edits directly from this browser';

  refreshTrackSelectDraftMarkers();
}

function scheduleDraftSave(immediate = false) {
  const commit = () => {
    if (state.currentFile) {
      saveDraft(state.currentFile.path, state.code, state.serverCode);
    }
    if (state.code === state.serverCode) {
      state.draftStale = false;
    }
    syncDraftAndGitHubUI();
  };
  clearTimeout(draftSaveTimer);
  if (immediate) {
    commit();
  } else {
    syncDraftAndGitHubUI();
    draftSaveTimer = setTimeout(commit, 250);
  }
}

function revertDraftToServer() {
  if (!state.currentFile || !isCodeDirtyFromRepo()) return;
  if (!window.confirm(`Discard local draft for ${state.currentFile.filename || state.currentFile.path} and revert to the saved version?`)) {
    return;
  }
  pushUndo(state.code);
  clearDraft(state.currentFile.path);
  state.code = state.serverCode;
  state.draftStale = false;
  setFullEditorCode(state.code);
  syncDraftAndGitHubUI();
  evaluateCurrentCode({ autostart: false, preserveOverrides: true });
  showToast('Reverted to saved version (Undo available)');
}

let pendingConflictRemote = null;

function setModalStatus(node, msg, level = '') {
  if (!msg) {
    node.classList.add('hidden');
    node.textContent = '';
    return;
  }
  node.className = `gh-status-msg ${level}`.trim();
  node.innerHTML = msg;
  node.classList.remove('hidden');
}

function showGitHubModalView(mode) {
  const cfg = getGitHubConfig();
  const connected = Boolean(cfg.token);

  el.ghConnPill.textContent = connected
    ? `Connected (${cfg.storageMode === 'session' ? 'this tab' : 'browser'})`
    : 'Not connected';
  el.ghConnPill.className = `status-pill ${connected ? 'ok' : ''}`.trim();

  if (mode === 'push' && connected) {
    el.ghModalTitle.textContent = 'Push to GitHub';
    el.ghPushView.classList.remove('hidden');
    el.ghSetupView.classList.add('hidden');

    const filePath = state.currentFile ? `files/${state.currentFile.path}` : 'files/pattern.strudel';
    const fname = state.currentFile?.filename || state.currentFile?.path || 'pattern.strudel';
    el.ghTargetPath.textContent = filePath;
    el.ghTargetRepo.textContent = `${cfg.owner}/${cfg.repo}@${cfg.branch}`;
    el.ghCommitMsg.value = `Update ${fname} from Live Studio`;
    const summary = summarizeUnbakedChanges();
    el.ghUnbakedBanner.classList.toggle('hidden', !summary.hasAny);
    if (summary.hasAny) {
      el.ghAutoBakeCheck.checked = true;
      const preview = summary.items.slice(0, 5).join(' • ') + (summary.items.length > 5 ? ` (+${summary.items.length - 5} more)` : '');
      el.ghUnbakedSummary.textContent = `Will bake: ${preview}`;
      if (summary.mutedNames.length) {
        const warn = document.createElement('div');
        warn.className = 'gh-unbaked-mute-warn';
        warn.textContent = `Heads-up: includes muted track(s) (${summary.mutedNames.join(', ')}) as _$:`;
        el.ghUnbakedSummary.appendChild(warn);
      }
    } else {
      el.ghUnbakedSummary.textContent = '';
    }
    el.ghConflictBanner.classList.add('hidden');
    pendingConflictRemote = null;
    setModalStatus(el.ghPushStatus, '');

    requestAnimationFrame(() => {
      el.ghCommitMsg.focus();
      el.ghCommitMsg.select();
    });
  } else {
    el.ghModalTitle.textContent = 'GitHub Sync Setup';
    el.ghSetupView.classList.remove('hidden');
    el.ghPushView.classList.add('hidden');

    el.ghTokenInput.value = '';
    el.ghTokenInput.placeholder = connected ? '•••••••• (already connected — paste new token to replace)' : 'github_pat_…';
    el.ghOwnerInput.value = cfg.owner;
    el.ghRepoInput.value = cfg.repo;
    el.ghBranchInput.value = cfg.branch;
    el.ghRememberCheck.checked = cfg.storageMode !== 'session';
    el.ghForgetTokenBtn.classList.toggle('hidden', !connected);
    el.ghBackToPushBtn.classList.toggle('hidden', !connected);
    setModalStatus(el.ghSetupStatus, '');

    requestAnimationFrame(() => el.ghTokenInput.focus());
  }
}

function openGitHubModal(forceSetup = false) {
  el.ghModalBackdrop.classList.remove('hidden');
  showGitHubModalView(!forceSetup && hasGitHubToken() ? 'push' : 'setup');
}

function closeGitHubModal() {
  el.ghModalBackdrop.classList.add('hidden');
  pendingConflictRemote = null;
}

async function executeGitHubPush({ force = false } = {}) {
  if (!state.currentFile) return;
  const cfg = getGitHubConfig();
  if (!cfg.token) {
    showGitHubModalView('setup');
    return;
  }

  const filePath = `files/${state.currentFile.path}`;
  const msg = el.ghCommitMsg.value.trim() || `Update ${state.currentFile.filename || state.currentFile.path}`;

  // Auto-bake live mixer tweaks & custom track order before committing (when enabled)
  if (!el.ghUnbakedBanner.classList.contains('hidden') && el.ghAutoBakeCheck.checked) {
    const count = state.parsed?.voices?.length || 0;
    bakeVoices([...Array(count).keys()], { includeOrder: true, silent: true });
    el.ghUnbakedBanner.classList.add('hidden');
  }

  el.ghConfirmPushBtn.disabled = true;
  el.ghForcePushBtn.disabled = true;
  el.ghConflictBanner.classList.add('hidden');
  setModalStatus(el.ghPushStatus, `Committing ${filePath} to ${cfg.owner}/${cfg.repo}@${cfg.branch}…`);

  try {
    const res = await pushFileToGitHub({
      ...cfg,
      path: filePath,
      content: state.code,
      message: msg,
      expectedRemoteHash: state.serverHash || null,
      force,
    });

    if (res.ok) {
      state.serverCode = state.code;
      state.serverHash = hashString(state.code);
      state.draftStale = false;
      clearDraft(state.currentFile.path);
      syncDraftAndGitHubUI();

      if (res.unchanged) {
        setModalStatus(el.ghPushStatus, 'Already identical to GitHub — no commit needed.', 'ok');
        showToast('Already up to date on GitHub');
      } else {
        const linkHtml = res.commitUrl
          ? ` (<a href="${res.commitUrl}" target="_blank" rel="noopener">${res.shortSha} ↗</a>)`
          : res.shortSha ? ` (${res.shortSha})` : '';
        setModalStatus(el.ghPushStatus, `✓ Pushed to ${cfg.branch}${linkHtml} — GitHub Pages updates in ~30–60s.`, 'ok');
        showToast(`Pushed ${state.currentFile.filename || state.currentFile.path} (${res.shortSha || 'ok'})`);
        setTimeout(() => {
          if (!el.ghModalBackdrop.classList.contains('hidden')) closeGitHubModal();
        }, 1200);
      }
      return;
    }

    if (res.conflict) {
      pendingConflictRemote = res.remoteContent ?? null;
      el.ghConflictText.textContent = res.error || 'This file was modified on GitHub since you loaded it.';
      el.ghConflictBanner.classList.remove('hidden');
      setModalStatus(el.ghPushStatus, '');
      return;
    }

    setModalStatus(el.ghPushStatus, res.error || 'Push failed.', 'error');
  } catch (err) {
    setModalStatus(el.ghPushStatus, `Network error: ${err.message || err}`, 'error');
  } finally {
    el.ghConfirmPushBtn.disabled = false;
    el.ghForcePushBtn.disabled = false;
  }
}

async function saveCodeToFile() {
  const filename = state.currentFile?.filename || 'pattern.strudel';
  // Use File System Access API when available in Chrome/Edge (works on GitHub Pages too!)
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      if (!state.fileHandle) {
        state.fileHandle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'Strudel File', accept: { 'text/plain': ['.strudel'] } }],
        });
      }
      const writable = await state.fileHandle.createWritable();
      await writable.write(state.code);
      await writable.close();
      showToast(`Saved ${state.fileHandle.name}`);
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  // Fallback: standard browser download
  const blob = new Blob([state.code], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  showToast(`Downloaded ${filename}`);
}

function openInStrudelCC() {
  const encoded = btoa(unescape(encodeURIComponent(state.code)));
  window.open(`https://strudel.cc/#${encoded}`, '_blank', 'noopener');
}

// ---------- Wire Up Events ----------
function bindEvents() {
  el.trackSelect.addEventListener('change', () => {
    const f = state.files.find((x) => x.path === el.trackSelect.value);
    if (f) loadTrack(f);
  });

  el.playBtn.addEventListener('click', async () => {
    if (engine.playing) {
      engine.pause();
    } else if (engine.starting) {
      // Already booting / preloading samples; ignore duplicate Play click (Stop cancels)
      return;
    } else {
      if (!engine.voices.length || state.dirtyEval) {
        await evaluateCurrentCode({ autostart: true, preserveOverrides: true });
      } else {
        await engine.start({ horizonBars: state.horizonBars });
      }
    }
  });

  el.stopBtn.addEventListener('click', () => {
    engine.stop();
    drawAllTimelines();
  });

  el.skipBackBtn.addEventListener('click', () => {
    engine.jumpToBar(Math.max(0, Math.floor(engine.getSongCycle()) - 8));
    drawAllTimelines();
  });

  el.skipFwdBtn.addEventListener('click', () => {
    engine.jumpToBar(Math.floor(engine.getSongCycle()) + 8);
    drawAllTimelines();
  });

  el.bpmInput.addEventListener('change', () => {
    const bpm = parseFloat(el.bpmInput.value);
    if (Number.isFinite(bpm) && bpm >= 20) {
      engine.setCpm(bpm / 4, true);
    }
  });

  el.seedLockBtn.addEventListener('click', () => {
    engine.seedLocked = !engine.seedLocked;
    updateSeedUI();
  });

  el.seedRollBtn.addEventListener('click', () => {
    engine.seedLocked = true;
    engine.rollSeed();
    updateSeedUI();
    evaluateCurrentCode({ autostart: false, preserveOverrides: true });
    showToast(`Rolled seed #${engine.currentSeed}`);
  });

  // Master DJ Filter
  el.masterFilter.addEventListener('input', () => {
    const v = parseFloat(el.masterFilter.value);
    engine.master.djFilter = v;
    if (Math.abs(v) < 0.03) {
      el.masterFilterVal.textContent = 'OFF';
    } else if (v < 0) {
      const hz = Math.round(120 * Math.pow(18000 / 120, 1 + v));
      el.masterFilterVal.textContent = `LP ${formatHz(hz)}`;
    } else {
      const hz = Math.round(40 * Math.pow(6500 / 40, v));
      el.masterFilterVal.textContent = `HP ${formatHz(hz)}`;
    }
  });
  el.masterFilter.addEventListener('dblclick', () => {
    el.masterFilter.value = 0;
    engine.master.djFilter = 0;
    el.masterFilterVal.textContent = 'OFF';
  });

  // Master Gain
  el.masterGain.addEventListener('input', () => {
    const v = parseFloat(el.masterGain.value);
    engine.master.gainMul = v;
    el.masterGainVal.textContent = `${Math.round(v * 100)}%`;
  });
  el.masterGain.addEventListener('dblclick', () => {
    el.masterGain.value = 1;
    engine.master.gainMul = 1;
    el.masterGainVal.textContent = '100%';
  });

  // Top action buttons
  el.bakeAllBtn.addEventListener('click', () => {
    const count = state.parsed?.voices?.length || 0;
    bakeVoices([...Array(count).keys()], { includeOrder: true });
  });

  el.resetAllBtn.addEventListener('click', () => {
    engine.resetAllOverrides();
    el.masterFilter.value = 0;
    el.masterFilterVal.textContent = 'OFF';
    el.masterGain.value = 1;
    el.masterGainVal.textContent = '100%';
    renderVoiceList();
    renderFocusedEditor();
    syncDraftAndGitHubUI();
    showToast('Reset all live overrides');
  });

  el.revertBtn.addEventListener('click', revertDraftToServer);

  el.pushGithubBtn.addEventListener('click', () => openGitHubModal(false));
  el.ghModalClose.addEventListener('click', closeGitHubModal);
  el.ghCancelPushBtn.addEventListener('click', closeGitHubModal);
  el.ghModalBackdrop.addEventListener('click', (e) => {
    if (e.target === el.ghModalBackdrop) closeGitHubModal();
  });

  el.ghSwitchSetupBtn.addEventListener('click', () => showGitHubModalView('setup'));
  el.ghBackToPushBtn.addEventListener('click', () => showGitHubModalView('push'));

  el.ghConfirmPushBtn.addEventListener('click', () => executeGitHubPush({ force: false }));
  el.ghForcePushBtn.addEventListener('click', () => executeGitHubPush({ force: true }));
  el.ghCommitMsg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      executeGitHubPush({ force: false });
    }
  });

  el.ghReloadRemoteBtn.addEventListener('click', () => {
    if (typeof pendingConflictRemote === 'string' && state.currentFile) {
      pushUndo(state.code);
      state.serverCode = pendingConflictRemote;
      state.serverHash = hashString(pendingConflictRemote);
      state.code = pendingConflictRemote;
      state.draftStale = false;
      clearDraft(state.currentFile.path);
      setFullEditorCode(state.code);
      syncDraftAndGitHubUI();
      evaluateCurrentCode({ autostart: false, preserveOverrides: true });
      closeGitHubModal();
      showToast('Loaded latest version from GitHub (previous draft in Undo)');
    }
  });

  el.ghVerifySaveBtn.addEventListener('click', async () => {
    const existing = getGitHubConfig();
    const token = el.ghTokenInput.value.trim() || existing.token;
    const owner = el.ghOwnerInput.value.trim() || 'sarefo';
    const repo = el.ghRepoInput.value.trim() || 'strudel';
    const branch = el.ghBranchInput.value.trim() || 'main';
    const remember = el.ghRememberCheck.checked;

    if (!token) {
      setModalStatus(el.ghSetupStatus, 'Please paste your Fine-Grained Personal Access Token.', 'error');
      return;
    }

    el.ghVerifySaveBtn.disabled = true;
    setModalStatus(el.ghSetupStatus, `Verifying write access to ${owner}/${repo}…`);
    try {
      const check = await verifyGitHubToken({ token, owner, repo });
      if (!check.ok) {
        setModalStatus(el.ghSetupStatus, check.error, 'error');
        return;
      }
      saveGitHubConfig({ token, owner, repo, branch, remember });
      syncDraftAndGitHubUI();
      showToast(`Connected to ${owner}/${repo} as @${check.login}`);
      showGitHubModalView('push');
    } catch (err) {
      setModalStatus(el.ghSetupStatus, `Verification failed: ${err.message || err}`, 'error');
    } finally {
      el.ghVerifySaveBtn.disabled = false;
    }
  });

  el.ghForgetTokenBtn.addEventListener('click', () => {
    clearGitHubToken();
    syncDraftAndGitHubUI();
    showGitHubModalView('setup');
    showToast('GitHub token forgotten from this browser');
  });

  el.ghWebEditFallbackBtn.addEventListener('click', async () => {
    const cfg = getGitHubConfig();
    const path = state.currentFile ? `files/${state.currentFile.path}` : '';
    try {
      await navigator.clipboard.writeText(state.code);
      showToast('Copied code — paste into GitHub editor and commit');
    } catch { /* ignore */ }
    if (path) {
      window.open(`https://github.com/${cfg.owner}/${cfg.repo}/edit/${cfg.branch}/${path}`, '_blank', 'noopener');
    }
  });

  el.saveBtn.addEventListener('click', saveCodeToFile);
  el.copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.code);
      showToast('Copied .strudel code to clipboard');
    } catch {
      showToast('Clipboard blocked — use Save instead');
    }
  });
  el.openStrudelBtn.addEventListener('click', openInStrudelCC);

  // Horizon & Loop controls
  el.horizonSelect.addEventListener('change', () => {
    state.horizonBars = parseInt(el.horizonSelect.value, 10) || 64;
    engine.horizonBars = state.horizonBars;
    if (engine.voices.length) runFastArrangementAnalysis();
    else {
      populateEstimatedTimelines();
      drawAllTimelines();
    }
  });

  el.deepScanBtn.addEventListener('click', () => runDeepNoveltyScan());

  const applyLoopInputs = (enabled) => {
    const s = Math.max(0, parseInt(el.loopStartInput.value, 10) || 0);
    const e = Math.max(s + 1, parseInt(el.loopEndInput.value, 10) || s + 8);
    engine.setLoop(enabled, s, e);
    syncLoopUI();
    drawAllTimelines();
  };

  el.loopToggleBtn.addEventListener('click', () => applyLoopInputs(!engine.clock.loopEnabled));
  el.loopStartInput.addEventListener('change', () => applyLoopInputs(engine.clock.loopEnabled));
  el.loopEndInput.addEventListener('change', () => applyLoopInputs(engine.clock.loopEnabled));

  el.loopShiftBack.addEventListener('click', () => {
    const len = Math.max(1, engine.clock.loopEnd - engine.clock.loopStart);
    const s = Math.max(0, engine.clock.loopStart - len);
    engine.setLoop(true, s, s + len);
    syncLoopUI();
    drawAllTimelines();
  });

  el.loopShiftFwd.addEventListener('click', () => {
    const len = Math.max(1, engine.clock.loopEnd - engine.clock.loopStart);
    const s = engine.clock.loopStart + len;
    engine.setLoop(true, s, s + len);
    syncLoopUI();
    drawAllTimelines();
  });

  // Interactive Ruler: click to jump, drag to set loop range
  const clientXToBar = (clientX) => {
    const rect = el.rulerWrap.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(0.999, (clientX - rect.left) / rect.width));
    return Math.floor(ratio * state.horizonBars);
  };

  el.rulerWrap.addEventListener('mousedown', (e) => {
    const bar = clientXToBar(e.clientX);
    state.dragLoop = { startBar: bar, currentBar: bar, moved: false };
    drawRuler();
  });

  window.addEventListener('mousemove', (e) => {
    if (!state.dragLoop) return;
    const bar = clientXToBar(e.clientX);
    if (bar !== state.dragLoop.currentBar) {
      state.dragLoop.currentBar = bar;
      state.dragLoop.moved = true;
      drawRuler();
    }
  });

  window.addEventListener('mouseup', () => {
    if (!state.dragLoop) return;
    const d = state.dragLoop;
    state.dragLoop = null;
    if (d.moved && d.startBar !== d.currentBar) {
      const s = Math.min(d.startBar, d.currentBar);
      const e = Math.max(d.startBar, d.currentBar) + 1;
      engine.setLoop(true, s, e);
      syncLoopUI();
    } else {
      engine.jumpToBar(d.startBar);
      syncLoopUI();
    }
    drawAllTimelines();
  });

  // Inspector tabs & collapse
  el.tabFocused.addEventListener('click', () => {
    state.activeTab = 'focused';
    el.tabFocused.classList.add('active');
    el.tabFull.classList.remove('active');
    el.focusedEditorWrap.classList.remove('hidden');
    el.fullEditorWrap.classList.add('hidden');
    el.focusedExtras.classList.remove('hidden');
    renderFocusedEditor();
  });

  el.tabFull.addEventListener('click', () => {
    state.activeTab = 'full';
    el.tabFull.classList.add('active');
    el.tabFocused.classList.remove('active');
    el.fullEditorWrap.classList.remove('hidden');
    el.focusedEditorWrap.classList.add('hidden');
    setFullEditorCode(state.code);
  });

  el.toggleBrowserBtn.addEventListener('click', () => {
    const nextOpen = !sampleBrowser.isOpen();
    if (nextOpen) {
      ensureInspectorExpanded();
      const v = state.parsed?.voices?.[state.selectedVoiceIdx];
      el.toggleBrowserBtn.classList.add('active');
      if (v) sampleBrowser.openForVoice(v);
      else sampleBrowser.setOpen(true);
    } else {
      el.toggleBrowserBtn.classList.remove('active');
      sampleBrowser.setOpen(false);
    }
    requestAnimationFrame(() => drawAllTimelines());
  });

  el.toggleInspectorBtn.addEventListener('click', () => {
    const collapsed = el.inspector.classList.toggle('collapsed');
    el.toggleInspectorBtn.textContent = collapsed ? '▴' : '▾';
    requestAnimationFrame(() => drawAllTimelines());
  });

  // Vertical mixer / timeline split resize drag
  const setMixerWidth = (px) => {
    const maxW = Math.max(360, Math.min(860, window.innerWidth - 200));
    const clamped = Math.max(320, Math.min(maxW, Math.round(px)));
    document.documentElement.style.setProperty('--mixer-width', `${clamped}px`);
    try { localStorage.setItem('strudel-live-mixer-width', String(clamped)); } catch {}
    drawAllTimelines();
  };
  try {
    const savedW = parseInt(localStorage.getItem('strudel-live-mixer-width') || '', 10);
    if (Number.isFinite(savedW) && savedW >= 320) {
      document.documentElement.style.setProperty('--mixer-width', `${savedW}px`);
    }
  } catch {}

  let resizingMixer = false;
  el.mixerResizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    resizingMixer = true;
    el.mixerResizer.classList.add('dragging');
    document.body.style.cursor = 'ew-resize';
  });
  el.mixerResizer.addEventListener('dblclick', () => setMixerWidth(530));
  window.addEventListener('mousemove', (e) => {
    if (!resizingMixer) return;
    setMixerWidth(e.clientX);
  });
  window.addEventListener('mouseup', () => {
    if (resizingMixer) {
      resizingMixer = false;
      el.mixerResizer.classList.remove('dragging');
      document.body.style.cursor = '';
    }
  });

  // Inspector vertical resize drag
  let resizing = false;
  el.inspectorResizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    resizing = true;
    el.inspector.classList.remove('collapsed');
    el.toggleInspectorBtn.textContent = '▾';
  });
  window.addEventListener('mousemove', (e) => {
    if (!resizing) return;
    const nextH = Math.max(120, Math.min(window.innerHeight * 0.72, window.innerHeight - e.clientY));
    el.inspector.style.height = `${nextH}px`;
  });
  window.addEventListener('mouseup', () => {
    if (resizing) {
      resizing = false;
      drawAllTimelines();
    }
  });

  // Focused extra controls (Delay, Transpose, Bake Voice, Reset Voice)
  el.focusedDelay.addEventListener('input', () => {
    const v = state.parsed?.voices?.[state.selectedVoiceIdx];
    if (!v) return;
    const val = parseFloat(el.focusedDelay.value);
    engine.getOverride(v.name).delay = val;
    el.focusedDelayVal.textContent = `${Math.round(val * 100)}%`;
    syncDraftAndGitHubUI();
  });
  el.focusedDelay.addEventListener('dblclick', () => {
    const v = state.parsed?.voices?.[state.selectedVoiceIdx];
    if (!v) return;
    engine.getOverride(v.name).delay = null;
    el.focusedDelay.value = v.hints?.delay ?? 0;
    el.focusedDelayVal.textContent = 'AUTO';
    syncDraftAndGitHubUI();
  });

  el.focusedTranspose.addEventListener('change', () => {
    const v = state.parsed?.voices?.[state.selectedVoiceIdx];
    if (!v) return;
    engine.getOverride(v.name).transpose = parseInt(el.focusedTranspose.value, 10) || 0;
    syncDraftAndGitHubUI();
  });

  el.bakeVoiceBtn.addEventListener('click', () => {
    bakeVoices([state.selectedVoiceIdx]);
  });

  el.resetVoiceBtn.addEventListener('click', () => {
    const v = state.parsed?.voices?.[state.selectedVoiceIdx];
    if (!v) return;
    engine.resetVoiceOverride(v.name, v);
    renderVoiceList();
    renderFocusedEditor();
    syncDraftAndGitHubUI();
    showToast(`Reset ${v.name}`);
  });

  el.applyCodeBtn.addEventListener('click', () => {
    evaluateCurrentCode({ autostart: false, preserveOverrides: true });
  });

  // Vim mode toggle (shared across all open CodeMirror editors, persisted in localStorage)
  const syncVimBtn = () => {
    const on = isVimEnabled();
    el.vimToggleBtn.classList.toggle('active', on);
    el.vimToggleBtn.textContent = on ? 'VIM ✓' : 'VIM';
  };
  syncVimBtn();
  setOnVimWrite(() => {
    evaluateCurrentCode({ autostart: false, preserveOverrides: true });
    showToast('Vim :w — hot-swapped live');
  });
  el.vimToggleBtn.addEventListener('click', async () => {
    el.vimToggleBtn.disabled = true;
    try {
      const next = await setVimEnabled(!isVimEnabled());
      syncVimBtn();
      showToast(next ? 'Vim mode ON (:w hot-swaps live)' : 'Vim mode OFF');
    } finally {
      el.vimToggleBtn.disabled = false;
    }
  });

  el.undoCodeBtn.addEventListener('click', () => {
    if (!state.codeHistory.length) return;
    state.code = state.codeHistory.pop();
    updateUndoBtn();
    setFullEditorCode(state.code);
    scheduleDraftSave(true);
    evaluateCurrentCode({ autostart: false, preserveOverrides: true });
    showToast('Undid last code change');
  });

  // Global keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.ghModalBackdrop.classList.contains('hidden')) {
      e.preventDefault();
      closeGitHubModal();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (hasGitHubToken()) openGitHubModal(false);
      else saveCodeToFile();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      evaluateCurrentCode({ autostart: false, preserveOverrides: true });
      return;
    }
    const active = document.activeElement;
    const tag = active?.tagName;
    const isEditing =
      tag === 'TEXTAREA' ||
      tag === 'INPUT' ||
      tag === 'SELECT' ||
      active?.isContentEditable ||
      Boolean(active?.closest?.('.cm-editor')) ||
      Boolean(active?.closest?.('.sample-browser'));
    if (e.code === 'Space' && !isEditing) {
      e.preventDefault();
      el.playBtn.click();
    }
  });

  window.addEventListener('resize', () => drawAllTimelines());
}

// ---------- Boot ----------
updateSeedUI();
syncDraftAndGitHubUI();
bindEvents();
loadStrudelDocs();
loadRepoSamplesForAutocomplete();
engine.loadSampleCatalog().then((cat) => setCatalogCompletions(cat)).catch(() => {});
loadTrackList();
requestAnimationFrame(animFrame);
