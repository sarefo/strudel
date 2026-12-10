import {
  parseStrudelFile,
  estimateVoiceBars,
  getFocusedVoiceBlocks,
  applyFocusedBlocks,
  bakeVoiceOverridesToCode,
} from './live-parser.js';
import {
  StrudelLiveEngine,
  SOUND_PRESETS,
} from './live-engine.js';

// ---------- State ----------
const state = {
  files: [],
  currentFile: null,      // { title, path, ... }
  code: '',
  codeHistory: [],        // undo stack
  parsed: null,
  selectedVoiceIdx: 0,
  activeTab: 'focused',   // 'focused' | 'full'
  horizonBars: 64,
  analysis: null,         // { bars, perVoice, songBars, hasNovelty, avgNovelty, longestFlat }
  voiceBars: new Map(),   // voiceName -> [{ count, level, changed }] (never wiped on redraw)
  focusedBlocks: [],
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
  bakeAllBtn: document.getElementById('bakeAllBtn'),
  resetAllBtn: document.getElementById('resetAllBtn'),
  saveBtn: document.getElementById('saveBtn'),
  copyBtn: document.getElementById('copyBtn'),
  openStrudelBtn: document.getElementById('openStrudelBtn'),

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
  toggleInspectorBtn: document.getElementById('toggleInspectorBtn'),
  focusedExtras: document.getElementById('focusedExtras'),
  focusedDelay: document.getElementById('focusedDelay'),
  focusedDelayVal: document.getElementById('focusedDelayVal'),
  focusedTranspose: document.getElementById('focusedTranspose'),
  bakeVoiceBtn: document.getElementById('bakeVoiceBtn'),
  resetVoiceBtn: document.getElementById('resetVoiceBtn'),
  evalStatus: document.getElementById('evalStatus'),
  undoCodeBtn: document.getElementById('undoCodeBtn'),
  applyCodeBtn: document.getElementById('applyCodeBtn'),
  focusedEditorWrap: document.getElementById('focusedEditorWrap'),
  fullEditorWrap: document.getElementById('fullEditorWrap'),
  fullCodeEditor: document.getElementById('fullCodeEditor'),
  toast: document.getElementById('toast'),
};

// Map voiceName -> { row, led, canvas, ctx, controls... } for fast 60fps updates
const voiceRowRefs = new Map();

// ---------- Engine ----------
const engine = new StrudelLiveEngine({
  onStatus: (msg, level) => setStatus(msg, level),
  onPlayState: (playing) => updatePlayButton(playing),
});

function getVoiceColor(voiceName) {
  const n = String(voiceName || '').toLowerCase();
  if (/kick|bd|snare|sd|hat|hh|oh|clap|cp|crash|metal|riser|perc|drum/.test(n)) {
    return { fill: 'rgba(251, 191, 36, 0.72)', dim: 'rgba(251, 191, 36, 0.36)', top: '#fcd34d' }; // amber (drums)
  }
  if (/vox|voc|blind|speech|russian|brazil|zaz|swing|botanik|sklaven/.test(n)) {
    return { fill: 'rgba(167, 139, 250, 0.75)', dim: 'rgba(167, 139, 250, 0.38)', top: '#c4b5fd' }; // violet (vocals/samples)
  }
  if (/bass|sub|drone|grit|pad/.test(n)) {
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

function updatePlayButton(playing) {
  if (playing) {
    el.playBtn.textContent = '⏸ Pause';
    el.playBtn.classList.add('playing');
  } else {
    el.playBtn.textContent = '▶ Play';
    el.playBtn.classList.remove('playing');
  }
}

// ---------- Track Loading ----------
async function loadTrackList() {
  try {
    const res = await fetch('data/files.json');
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
        opt.textContent = f.version ? `${f.title} (${f.version})` : f.title;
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
  const wasPlaying = engine.playing;
  if (wasPlaying) engine.stop();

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
    const res = await fetch(`files/${fileObj.path}`);
    state.code = await res.text();
    state.parsed = parseStrudelFile(state.code);

    // Sync tempo & horizon defaults
    const bpm = Math.round(state.parsed.tempo.bpm || 120);
    el.bpmInput.value = bpm;
    engine.bpmLockedByUser = false;
    engine.cpm = state.parsed.tempo.cpm || bpm / 4;

    state.horizonBars = state.parsed.suggestedBars || 64;
    el.horizonSelect.value = String(state.horizonBars);
    engine.setLoop(false, 0, Math.min(16, state.horizonBars));
    syncLoopUI();

    engine.overrides.clear();
    for (const v of state.parsed.voices) {
      engine.getOverride(v.name, v.initiallyMuted, v.initiallySoloed);
    }

    state.selectedVoiceIdx = 0;
    el.fullCodeEditor.value = state.code;
    populateEstimatedTimelines();

    renderVoiceList();
    renderFocusedEditor();
    drawAllTimelines();

    setStatus(`Loaded ${state.parsed.voices.length} track(s) — press ▶ Play`, '');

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
  state.parsed = parseStrudelFile(state.code);
  setStatus('Evaluating…', 'busy');

  const res = await engine.evaluateCode(state.code, state.parsed, {
    autostart,
    preserveOverrides,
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

  // Re-render mixer strips (preserving user overrides) & focused inspector
  if (state.selectedVoiceIdx >= state.parsed.voices.length) {
    state.selectedVoiceIdx = Math.max(0, state.parsed.voices.length - 1);
  }
  renderVoiceList();
  renderFocusedEditor();

  setStatus(`✓ ${res.voices.length} tracks • ${res.elapsedMs}ms`, 'ok');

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
function buildSoundOptionsHtml(selectedVal, codeHint) {
  let html = '';
  for (const grp of SOUND_PRESETS) {
    html += `<optgroup label="${grp.group}">`;
    for (const item of grp.items) {
      const label = item.value === '' && codeHint ? `Auto (${codeHint.slice(0, 10)})` : item.label;
      const sel = item.value === selectedVal ? ' selected' : '';
      html += `<option value="${item.value}"${sel}>${label}</option>`;
    }
    html += `</optgroup>`;
  }
  return html;
}

function renderVoiceList() {
  const voices = state.parsed?.voices || [];
  el.voiceCount.textContent = String(voices.length);
  el.voiceList.innerHTML = '';
  voiceRowRefs.clear();

  if (!voices.length) {
    el.voiceList.innerHTML = '<div class="empty-state">No voices detected in this file.</div>';
    return;
  }

  voices.forEach((v, idx) => {
    const liveVoice = engine.voices[idx];
    const ov = engine.getOverride(v.name, v.initiallyMuted, v.initiallySoloed);
    const hasMask = Boolean(liveVoice?.hasMask || v.hasMask);

    const row = document.createElement('div');
    row.className = 'voice-row';
    if (idx === state.selectedVoiceIdx) row.classList.add('selected');
    if (ov.muted) row.classList.add('is-muted');

    // Left mixer strip
    const strip = document.createElement('div');
    strip.className = 'voice-strip';

    const led = document.createElement('span');
    led.className = 'activity-led';

    const nameBtn = document.createElement('button');
    nameBtn.className = 'voice-name-btn';
    nameBtn.textContent = v.name;
    nameBtn.title = `${v.name} (line ${v.startLine}) — click to inspect & edit code`;
    nameBtn.addEventListener('click', () => selectVoice(idx));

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
      title: 'Gain multiplier (double-click to reset to 100%)',
      onInput: (val, setDisp, setMod) => {
        ov.gainMul = val;
        setDisp(`${Math.round(val * 100)}%`);
        setMod(Math.abs(val - 1) > 0.01);
      },
      onReset: (setVal, setDisp, setMod) => {
        ov.gainMul = 1.0;
        setVal(1.0);
        setDisp('100%');
        setMod(false);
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
      },
      onReset: (setVal, setDisp, setMod) => {
        ov.lpf = null;
        setVal(1);
        setDisp('AUTO');
        setMod(false);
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
      },
      onReset: (setVal, setDisp, setMod) => {
        ov.hpf = null;
        setVal(0);
        setDisp('AUTO');
        setMod(false);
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
      },
      onReset: (setVal, setDisp, setMod) => {
        ov.room = null;
        setVal(v.hints?.room ?? 0.25);
        setDisp('AUTO');
        setMod(false);
      },
    });

    // Sound quick-swap selector
    const soundSel = document.createElement('select');
    soundSel.className = `sound-select${ov.sound ? ' modified' : ''}`;
    soundSel.title = 'Audition another synth/sample live on this voice';
    soundSel.innerHTML = buildSoundOptionsHtml(ov.sound, v.hints?.sound);
    soundSel.addEventListener('change', () => {
      ov.sound = soundSel.value;
      soundSel.classList.toggle('modified', Boolean(ov.sound));
    });

    strip.append(led, nameBtn, toggles, gainCell, lpfCell, hpfCell, roomCell, soundSel);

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

// ---------- Focused Code Inspector ----------
function selectVoice(idx) {
  state.selectedVoiceIdx = idx;
  const voices = state.parsed?.voices || [];
  voices.forEach((v, i) => {
    const ref = voiceRowRefs.get(v.name);
    if (ref) ref.row.classList.toggle('selected', i === idx);
  });
  renderFocusedEditor();
}

function renderFocusedEditor() {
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

  state.focusedBlocks.forEach((blk) => {
    const card = document.createElement('div');
    card.className = `code-block-card${blk.role === 'voice' ? ' voice-line-card' : ''}`;

    const roleTitle =
      blk.role === 'def'
        ? `Sound & Pattern Definition (${blk.label})`
        : voice.isSinglePattern
          ? 'Main Pattern'
          : `Arrangement / Output Line (${voice.label}:) — controls when "${voice.name}" plays`;

    const meta = document.createElement('div');
    meta.className = 'code-block-meta';
    meta.innerHTML = `<span class="block-role">${roleTitle}</span><span>lines ${blk.startLine}–${blk.endLine}</span>`;

    const ta = document.createElement('textarea');
    ta.className = 'code-textarea';
    ta.spellcheck = false;
    ta.value = blk.text;
    const lineCount = blk.text.split('\n').length;
    if (blk.role === 'voice') {
      ta.rows = Math.min(6, Math.max(2, lineCount));
    }

    ta.addEventListener('input', () => {
      syncCodeFromFocusedEditors();
    });
    attachEditorShortcuts(ta);
    attachAltNumberScrub(ta, () => syncCodeFromFocusedEditors());

    card.append(meta, ta);
    el.focusedEditorWrap.appendChild(card);
  });
}

function syncCodeFromFocusedEditors() {
  const areas = [...el.focusedEditorWrap.querySelectorAll('textarea')];
  if (areas.length !== state.focusedBlocks.length) return;
  const newTexts = areas.map((a) => a.value);
  const nextCode = applyFocusedBlocks(state.code, state.focusedBlocks, newTexts);
  if (nextCode !== state.code) {
    pushUndo(state.code);
    state.code = nextCode;
    el.fullCodeEditor.value = state.code;
    state.parsed = parseStrudelFile(state.code);
    // Refresh block offsets after splice without losing cursor
    state.focusedBlocks = getFocusedVoiceBlocks(state.code, state.parsed, state.selectedVoiceIdx);
    state.dirtyEval = true;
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

function attachEditorShortcuts(ta) {
  ta.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      evaluateCurrentCode({ autostart: false, preserveOverrides: true });
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = ta.selectionStart;
      const end = ta.selectionEnd;
      ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(end);
      ta.selectionStart = ta.selectionEnd = s + 2;
      ta.dispatchEvent(new Event('input'));
    }
  });
}

/**
 * Alt + Horizontal Drag on any numeric literal inside a textarea
 * smoothly scrubs its value and triggers debounced live hot-swap!
 */
function attachAltNumberScrub(ta, onSync) {
  let scrub = null;
  let evalTimer = null;

  ta.addEventListener('mousedown', (e) => {
    if (!e.altKey) return;
    // Allow selectionStart to settle after click
    setTimeout(() => {
      const pos = ta.selectionStart;
      const txt = ta.value;
      // Find numeric token around cursor
      let start = pos;
      let end = pos;
      const isNumChar = (c) => /[\d.\-]/.test(c);
      while (start > 0 && isNumChar(txt[start - 1])) start--;
      while (end < txt.length && isNumChar(txt[end])) end++;
      const token = txt.slice(start, end);
      if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(token)) return;

      const baseVal = parseFloat(token);
      const hasDot = token.includes('.');
      const decimals = hasDot ? Math.min(3, token.split('.')[1].length) : 0;
      const step = hasDot ? Math.pow(10, -decimals) : (Math.abs(baseVal) >= 200 ? 10 : 1);

      scrub = {
        start,
        end,
        baseVal,
        step,
        decimals,
        startX: e.clientX,
      };
      ta.classList.add('scrubbing');
    }, 0);
  });

  window.addEventListener('mousemove', (e) => {
    if (!scrub) return;
    const dx = e.clientX - scrub.startX;
    const deltaSteps = Math.round(dx / 4);
    const nextVal = scrub.baseVal + deltaSteps * scrub.step;
    const formatted = scrub.decimals > 0 ? nextVal.toFixed(scrub.decimals) : String(Math.round(nextVal));
    ta.value = ta.value.slice(0, scrub.start) + formatted + ta.value.slice(scrub.end);
    scrub.end = scrub.start + formatted.length;
    ta.setSelectionRange(scrub.start, scrub.end);
    onSync();

    clearTimeout(evalTimer);
    evalTimer = setTimeout(() => {
      evaluateCurrentCode({ autostart: false, preserveOverrides: true });
    }, 120);
  });

  window.addEventListener('mouseup', () => {
    if (!scrub) return;
    scrub = null;
    ta.classList.remove('scrubbing');
  });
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
  const voices = state.parsed?.voices || [];
  const mapTop = 4;
  const mapH = Math.max(16, h - 22);
  if (voices.length > 0) {
    const laneH = Math.max(1.5, Math.min(4, mapH / voices.length));
    for (let vi = 0; vi < voices.length; vi++) {
      const v = voices[vi];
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
function bakeVoices(indices) {
  if (!state.parsed) return;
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

  if (!allChanges.length) {
    showToast('No live tweaks to bake');
    return;
  }

  pushUndo(state.code);
  state.code = nextCode;
  el.fullCodeEditor.value = state.code;
  evaluateCurrentCode({ autostart: false, preserveOverrides: true });
  showToast(`Baked: ${allChanges.slice(0, 3).join(' • ')}${allChanges.length > 3 ? '…' : ''}`);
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
    } else {
      if (!engine.voices.length || state.dirtyEval) {
        await evaluateCurrentCode({ autostart: true, preserveOverrides: true });
      } else {
        await engine.start();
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
    bakeVoices([...Array(count).keys()]);
  });

  el.resetAllBtn.addEventListener('click', () => {
    engine.resetAllOverrides();
    el.masterFilter.value = 0;
    el.masterFilterVal.textContent = 'OFF';
    el.masterGain.value = 1;
    el.masterGainVal.textContent = '100%';
    renderVoiceList();
    renderFocusedEditor();
    showToast('Reset all live overrides');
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
    el.fullCodeEditor.value = state.code;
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
  });
  el.focusedDelay.addEventListener('dblclick', () => {
    const v = state.parsed?.voices?.[state.selectedVoiceIdx];
    if (!v) return;
    engine.getOverride(v.name).delay = null;
    el.focusedDelay.value = v.hints?.delay ?? 0;
    el.focusedDelayVal.textContent = 'AUTO';
  });

  el.focusedTranspose.addEventListener('change', () => {
    const v = state.parsed?.voices?.[state.selectedVoiceIdx];
    if (!v) return;
    engine.getOverride(v.name).transpose = parseInt(el.focusedTranspose.value, 10) || 0;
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
    showToast(`Reset ${v.name}`);
  });

  // Full file editor
  el.fullCodeEditor.addEventListener('input', () => {
    pushUndo(state.code);
    state.code = el.fullCodeEditor.value;
    state.dirtyEval = true;
    setStatus('Modified — press Ctrl+Enter to hot-swap', 'busy');
  });
  attachEditorShortcuts(el.fullCodeEditor);
  attachAltNumberScrub(el.fullCodeEditor, () => {
    state.code = el.fullCodeEditor.value;
    state.dirtyEval = true;
  });

  el.applyCodeBtn.addEventListener('click', () => {
    evaluateCurrentCode({ autostart: false, preserveOverrides: true });
  });

  el.undoCodeBtn.addEventListener('click', () => {
    if (!state.codeHistory.length) return;
    state.code = state.codeHistory.pop();
    updateUndoBtn();
    el.fullCodeEditor.value = state.code;
    evaluateCurrentCode({ autostart: false, preserveOverrides: true });
    showToast('Undid last code change');
  });

  // Global keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      evaluateCurrentCode({ autostart: false, preserveOverrides: true });
      return;
    }
    const tag = document.activeElement?.tagName;
    if (e.code === 'Space' && tag !== 'TEXTAREA' && tag !== 'INPUT' && tag !== 'SELECT') {
      e.preventDefault();
      el.playBtn.click();
    }
  });

  window.addEventListener('resize', () => drawAllTimelines());
}

// ---------- Boot ----------
updateSeedUI();
bindEvents();
loadTrackList();
requestAnimationFrame(animFrame);
