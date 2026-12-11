/**
 * Glitch-free live performance & sound-design engine for Strudel.
 *
 * Key design choices:
 * - One persistent MasterPattern is scheduled on Strudel's Cyclist scheduler.
 * - Live tweaks (Mute, Solo, Bypass Mask, Gain trim, LPF, HPF, Room, Delay,
 *   Sound swap, Transpose, Master DJ filter) mutate an in-memory state object
 *   and apply on-the-fly during pattern query — ZERO re-eval, ZERO audio hiccups.
 * - Bar Jump & Loop Range are handled via sample-accurate virtual cycle mapping
 *   (splitting spans across loop boundaries) — ZERO scheduler restarts.
 * - Safe Eval: syntax/runtime errors keep the previous pattern playing uninterrupted.
 * - Seed Lock: freezes Math.random() deterministically during eval when enabled.
 */

// ---------- Pure helpers (exported for Node unit tests too) ----------

export function q64(x) {
  return Math.round(x * 64) / 64;
}

const NOTE_TO_SEMI = {
  c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5,
  'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11,
};
const SEMI_TO_NOTE = ['c', 'c#', 'd', 'eb', 'e', 'f', 'f#', 'g', 'ab', 'a', 'bb', 'b'];

export function transposeNoteValue(noteVal, semitones) {
  if (!semitones) return noteVal;
  if (typeof noteVal === 'number' && Number.isFinite(noteVal)) {
    return noteVal + semitones;
  }
  if (typeof noteVal === 'string') {
    const m = noteVal.trim().match(/^([a-gA-G][#b]?)(-?\d+)$/);
    if (!m) return noteVal;
    const pc = NOTE_TO_SEMI[m[1].toLowerCase()];
    if (pc === undefined) return noteVal;
    const oct = parseInt(m[2], 10);
    const midi = (oct + 1) * 12 + pc + semitones;
    const clamped = Math.max(0, Math.min(127, Math.round(midi)));
    const newOct = Math.floor(clamped / 12) - 1;
    const newPc = ((clamped % 12) + 12) % 12;
    return `${SEMI_TO_NOTE[newPc]}${newOct}`;
  }
  return noteVal;
}

/**
 * Deterministic PRNG (Mulberry32) used when Seed Lock is enabled.
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Map a scheduler query TimeSpan into one or more song-time TimeSpans,
 * supporting both instant Bar Jump (cycleOffset) and seamless Loop [loopStart, loopEnd).
 *
 * Uses span.constructor (TimeSpan) and span.begin.constructor (Fraction) directly
 * so it doesn't depend on global imports.
 */
export function mapQuerySpan(span, clock) {
  const TimeSpanCtor = span.constructor;
  const zeroF = span.begin.sub(span.begin);
  const toFrac = (x) => zeroF.add(Math.round(x * 64), 64);

  if (!clock.loopEnabled || clock.loopEnd <= clock.loopStart) {
    const shift = q64(clock.cycleOffset || 0);
    if (shift === 0) {
      return [{ mappedSpan: span, unshift: 0 }];
    }
    const shiftF = toFrac(shift);
    return [{
      mappedSpan: span.withTime((t) => t.add(shiftF)),
      unshift: shiftF,
    }];
  }

  const L0 = clock.loopStart;
  const L1 = clock.loopEnd;
  const len = L1 - L0;
  const anchor = q64(clock.loopAnchor || 0);

  const bNum = Number(span.begin.valueOf());
  const eNum = Number(span.end.valueOf());
  if (eNum <= bNum) {
    const k = Math.floor((bNum - anchor) / len);
    const shiftF = toFrac(L0 - (anchor + k * len));
    return [{ mappedSpan: span.withTime((t) => t.add(shiftF)), unshift: shiftF }];
  }

  const segments = [];
  let curB = span.begin;
  let k = Math.floor((bNum - anchor) / len);
  let safety = 0;

  while (curB.lt(span.end) && safety++ < 16) {
    const iterStart = anchor + k * len;
    const iterEnd = anchor + (k + 1) * len;
    const iterEndF = toFrac(iterEnd);
    const segEnd = span.end.lte(iterEndF) ? span.end : iterEndF;

    if (segEnd.gt(curB)) {
      const shiftF = toFrac(L0 - iterStart);
      const segSpan = new TimeSpanCtor(curB.add(shiftF), segEnd.add(shiftF));
      segments.push({ mappedSpan: segSpan, unshift: shiftF });
    }
    curB = segEnd;
    k++;
  }

  return segments;
}

/**
 * Compute current virtual song cycle from raw scheduler cycle and clock state.
 */
export function rawToSongCycle(rawCycle, clock) {
  if (!clock.loopEnabled || clock.loopEnd <= clock.loopStart) {
    return Math.max(0, rawCycle + (clock.cycleOffset || 0));
  }
  const len = clock.loopEnd - clock.loopStart;
  const rel = rawCycle - (clock.loopAnchor || 0);
  const mod = ((rel % len) + len) % len;
  return clock.loopStart + mod;
}

/**
 * Default per-voice live override state.
 */
export function createVoiceOverride(initiallyMuted = false, initiallySoloed = false) {
  return {
    muted: Boolean(initiallyMuted),
    solo: Boolean(initiallySoloed),
    forceOn: false,     // bypass top-level .mask(...)
    gainMul: 1.0,       // multiplier (0..2)
    lpf: null,          // null = AUTO (code), number = Hz override
    hpf: null,          // null = AUTO (code), number = Hz override
    room: null,         // null = AUTO (code), number = 0..1 override
    delay: null,        // null = AUTO (code), number = 0..1 override
    sound: '',          // '' = AUTO (code), string = sound override
    bank: '',           // '' = AUTO (code), '__none__' = clear bank, string = bank override
    n: null,            // null = AUTO (code), number = sample index override
    transpose: 0,       // semitones (-24..+24)
  };
}

/**
 * Apply live per-voice and master overrides to a hap's value object (non-mutating).
 */
export function applyLiveOverridesToValue(rawVal, voiceOv, master) {
  if (!rawVal || typeof rawVal !== 'object') return rawVal;
  const v = { ...rawVal };

  // Gain multiplier (preserves internal accents/patterns)
  const totalGainMul = (voiceOv.gainMul ?? 1) * (master.gainMul ?? 1);
  if (Math.abs(totalGainMul - 1) > 0.002) {
    const baseGain = typeof v.gain === 'number' ? v.gain : 0.8;
    v.gain = Math.max(0, baseGain * totalGainMul);
  }

  // Per-voice LPF / HPF overrides (Strudel/superdough uses `cutoff` and `hcutoff`!)
  if (voiceOv.lpf != null) {
    v.cutoff = voiceOv.lpf;
    delete v.lpf;
  }
  if (voiceOv.hpf != null) {
    v.hcutoff = voiceOv.hpf;
    delete v.hpf;
  }

  // Master bipolar DJ filter (-1 = full LPF down to 120Hz, 0 = off, +1 = full HPF up to 6.5kHz)
  const dj = master.djFilter || 0;
  if (dj < -0.02) {
    // Exponential sweep from 18000Hz down to 120Hz
    const t = 1 + dj; // 1 -> 0
    const cut = Math.round(120 * Math.pow(18000 / 120, t));
    v.cutoff = typeof v.cutoff === 'number' ? Math.min(v.cutoff, cut) : cut;
    delete v.lpf;
  } else if (dj > 0.02) {
    // Exponential sweep from 40Hz up to 6500Hz
    const cut = Math.round(40 * Math.pow(6500 / 40, dj));
    v.hcutoff = typeof v.hcutoff === 'number' ? Math.max(v.hcutoff, cut) : cut;
    delete v.hpf;
  }

  // Room & Delay
  if (voiceOv.room != null) {
    v.room = voiceOv.room;
  }
  if (voiceOv.delay != null) {
    v.delay = voiceOv.delay;
  }

  // Sound / Bank / Sample-index swap
  if (voiceOv.sound) {
    const prevS = v.s;
    v.s = voiceOv.sound;
    delete v.sound;
    // If swapping to a pure synth or GM instrument, drop bank/sample-index/slices that might break it
    const isSynthOrGM =
      /^(sine|triangle|sawtooth|square|supersaw|pulse|pink|white|brown|crackle|piano|gm_|zzfx)/.test(voiceOv.sound);
    if (isSynthOrGM && prevS !== voiceOv.sound) {
      delete v.bank;
      if (voiceOv.n == null) delete v.n;
      delete v.begin;
      delete v.end;
    }
  }

  if (voiceOv.bank === '__none__') {
    delete v.bank;
  } else if (voiceOv.bank) {
    v.bank = voiceOv.bank;
  }

  if (voiceOv.n != null && Number.isFinite(Number(voiceOv.n))) {
    v.n = Number(voiceOv.n);
    // Drop vocal slice begin/end if user explicitly swapped to a different sound/index
    if (voiceOv.sound) {
      delete v.begin;
      delete v.end;
    }
  }

  // Transpose
  if (voiceOv.transpose) {
    if (v.note !== undefined) {
      v.note = transposeNoteValue(v.note, voiceOv.transpose);
    }
  }

  return v;
}

/**
 * Analyze a single compiled voice pattern across [0, bars) cycles.
 * Returns per-bar density & novelty fingerprint for the arrangement overview.
 */
export function analyzeVoicePattern(pattern, bars) {
  const barData = new Array(bars);
  let prevSig = '';
  for (let b = 0; b < bars; b++) {
    let haps = [];
    try {
      haps = pattern.queryArc(b, b + 1).filter((h) => h.whole && h.hasOnset());
    } catch {
      haps = [];
    }
    const count = haps.length;
    if (count === 0) {
      barData[b] = { count: 0, sig: '', changed: false };
      prevSig = '';
      continue;
    }
    // Compact musical signature (onset grid + sound + note + coarse filter)
    const parts = [];
    const limit = Math.min(count, 32);
    for (let i = 0; i < limit; i++) {
      const h = haps[i];
      const pos = Math.round((Number(h.whole.begin.valueOf()) - b) * 16);
      const val = h.value || {};
      const s = val.s ?? val.sound ?? '';
      const n = val.note ?? val.n ?? '';
      const lpfVal = val.cutoff ?? val.lpf;
      const hpfVal = val.hcutoff ?? val.hpf;
      const lpf = typeof lpfVal === 'number' ? Math.round(lpfVal / 150) : '';
      const hpf = typeof hpfVal === 'number' ? Math.round(hpfVal / 80) : '';
      parts.push(`${pos}:${s}:${n}:${lpf}:${hpf}`);
    }
    const sig = parts.join('|');
    const changed = b === 0 ? true : sig !== prevSig;
    barData[b] = { count, sig, changed };
    prevSig = sig;
  }
  return barData;
}

// ---------- Sample & Bank Catalog Helpers (pure, testable in Node) ----------

export const DOUGH_SAMPLES_BASE = 'https://raw.githubusercontent.com/felixroos/dough-samples/main/';
export const FULL_DIRT_SAMPLES_URL = 'https://raw.githubusercontent.com/tidalcycles/Dirt-Samples/master/strudel.json';

export const DRUM_TYPE_ORDER = [
  'bd', 'sd', 'cp', 'hh', 'oh', 'cr', 'rd', 'rim', 'cb', 'lt', 'mt', 'ht', 'perc', 'misc', 'sh', 'tb', 'cl', 'ag', 'fx',
];

export const DRUM_TYPE_LABELS = {
  bd: 'Kick',
  sd: 'Snare',
  cp: 'Clap',
  hh: 'Closed Hat',
  oh: 'Open Hat',
  cr: 'Crash',
  rd: 'Ride',
  rim: 'Rimshot',
  cb: 'Cowbell',
  lt: 'Low Tom',
  mt: 'Mid Tom',
  ht: 'High Tom',
  perc: 'Perc',
  misc: 'Misc',
  sh: 'Shaker',
  tb: 'Tambourine',
  cl: 'Clave',
  ag: 'Agogo',
  fx: 'FX',
};

export const BUILTIN_SYNTHS = [
  { name: 'supersaw', label: 'SuperSaw', kind: 'synth' },
  { name: 'sawtooth', label: 'Sawtooth', kind: 'synth' },
  { name: 'square', label: 'Square', kind: 'synth' },
  { name: 'triangle', label: 'Triangle', kind: 'synth' },
  { name: 'sine', label: 'Sine', kind: 'synth' },
  { name: 'pulse', label: 'Pulse', kind: 'synth' },
  { name: 'piano', label: 'Piano', kind: 'synth' },
  { name: 'white', label: 'White Noise', kind: 'noise' },
  { name: 'pink', label: 'Pink Noise', kind: 'noise' },
  { name: 'brown', label: 'Brown Noise', kind: 'noise' },
  { name: 'crackle', label: 'Crackle', kind: 'noise' },
];

export const DEFAULT_GM_SOUNDS = [
  'gm_synth_bass_1', 'gm_synth_bass_2', 'gm_acoustic_bass', 'gm_electric_bass_finger', 'gm_slap_bass_1',
  'gm_lead_1_square', 'gm_lead_2_sawtooth', 'gm_lead_3_calliope', 'gm_lead_6_voice', 'gm_lead_7_fifths', 'gm_lead_8_bass_lead',
  'gm_synth_brass_1', 'gm_synth_brass_2', 'gm_brass_section', 'gm_trumpet', 'gm_french_horn',
  'gm_synth_strings_1', 'gm_synth_strings_2', 'gm_string_ensemble_1', 'gm_violin', 'gm_cello', 'gm_pizzicato_strings',
  'gm_pad_poly', 'gm_pad_sweep', 'gm_pad_warm', 'gm_pad_new_age', 'gm_pad_choir', 'gm_pad_metallic', 'gm_pad_bowed',
  'gm_choir_aahs', 'gm_voice_oohs', 'gm_synth_choir', 'gm_orchestra_hit',
  'gm_drawbar_organ', 'gm_percussive_organ', 'gm_rock_organ', 'gm_church_organ',
  'gm_electric_piano_1', 'gm_electric_piano_2', 'gm_harpsichord', 'gm_clavinet',
  'gm_marimba', 'gm_vibraphone', 'gm_tubular_bells', 'gm_celesta', 'gm_dulcimer', 'gm_timpani',
  'gm_fx_atmosphere', 'gm_fx_sci_fi', 'gm_fx_goblins', 'gm_fx_echoes', 'gm_fx_brightness',
];

function extractFileList(val) {
  if (Array.isArray(val)) return val.map((x) => String(x));
  if (typeof val === 'string') return [val];
  if (val && typeof val === 'object') {
    return Object.entries(val).map(([k, v]) => `${k}: ${Array.isArray(v) ? v[0] : v}`);
  }
  return [];
}

/**
 * Normalize raw Strudel sample manifests into an indexed catalog for the Samples & Banks browser.
 */
export function parseSampleCatalogFromManifests({
  drumMachines = null,
  dirtSamples = null,
  repoSamples = null,
  vcsl = null,
  soundMapKeys = [],
} = {}) {
  const bankMap = new Map();     // bankName -> { name, sounds: Map<type, { type, count, files }> }
  const typeMap = new Map();     // type -> { type, label, banks: [{ bank, count, files }] }

  if (drumMachines && typeof drumMachines === 'object') {
    for (const [key, val] of Object.entries(drumMachines)) {
      if (key.startsWith('_')) continue;
      const idx = key.lastIndexOf('_');
      if (idx <= 0 || idx === key.length - 1) continue;
      const bank = key.slice(0, idx);
      const type = key.slice(idx + 1).toLowerCase();
      const files = extractFileList(val);
      const count = Math.max(1, files.length);

      if (!bankMap.has(bank)) {
        bankMap.set(bank, { name: bank, sounds: {} });
      }
      bankMap.get(bank).sounds[type] = { type, count, files };

      if (!typeMap.has(type)) {
        typeMap.set(type, { type, label: DRUM_TYPE_LABELS[type] || type.toUpperCase(), banks: [] });
      }
      typeMap.get(type).banks.push({ bank, count, files });
    }
  }

  const drumBanks = [...bankMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  const drumTypes = [...typeMap.values()]
    .map((entry) => ({
      ...entry,
      banks: entry.banks.sort((a, b) => a.bank.localeCompare(b.bank)),
    }))
    .sort((a, b) => {
      const ia = DRUM_TYPE_ORDER.indexOf(a.type);
      const ib = DRUM_TYPE_ORDER.indexOf(b.type);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.type.localeCompare(b.type);
    });

  const dirtList = [];
  if (dirtSamples && typeof dirtSamples === 'object') {
    for (const [name, val] of Object.entries(dirtSamples)) {
      if (name.startsWith('_')) continue;
      const files = extractFileList(val);
      dirtList.push({ name, count: Math.max(1, files.length), files, source: 'dirt' });
    }
  }
  if (vcsl && typeof vcsl === 'object') {
    for (const [name, val] of Object.entries(vcsl)) {
      if (name.startsWith('_')) continue;
      if (dirtList.some((d) => d.name === name)) continue;
      const files = extractFileList(val);
      dirtList.push({ name, count: Math.max(1, files.length), files, source: 'vcsl' });
    }
  }
  dirtList.sort((a, b) => a.name.localeCompare(b.name));

  const repoList = [];
  if (repoSamples && typeof repoSamples === 'object') {
    for (const [name, val] of Object.entries(repoSamples)) {
      if (name.startsWith('_')) continue;
      const files = extractFileList(val);
      repoList.push({ name, count: Math.max(1, files.length), files, source: 'repo' });
    }
  }
  repoList.sort((a, b) => a.name.localeCompare(b.name));

  const gmSet = new Set(DEFAULT_GM_SOUNDS);
  for (const k of soundMapKeys || []) {
    if (typeof k === 'string' && k.startsWith('gm_')) gmSet.add(k);
  }
  const gmSounds = [...gmSet].sort();

  return {
    drumBanks,
    drumTypes,
    dirtSamples: dirtList,
    repoSamples: repoList,
    synths: BUILTIN_SYNTHS,
    gmSounds,
  };
}

// ---------- Sample Preloading Helpers (pure, testable in Node) ----------

const PURE_SYNTH_RE =
  /^(?:sine|triangle|sawtooth|saw|square|supersaw|pulse|sbd|pink|white|brown|crackle|zzfx)$/i;

export function normalizeSampleUrl(url) {
  return typeof url === 'string' ? url.replace('#', '%23') : '';
}

function parseNoteToMidiFallback(noteVal) {
  if (typeof noteVal === 'number' && Number.isFinite(noteVal)) return noteVal;
  if (typeof noteVal !== 'string') return 36;
  const m = noteVal.trim().match(/^([a-gA-G][#b]?)(-?\d+)$/);
  if (!m) return 36;
  const pc = NOTE_TO_SEMI[m[1].toLowerCase()];
  if (pc === undefined) return 36;
  return (parseInt(m[2], 10) + 1) * 12 + pc;
}

/**
 * Resolve the exact sample URL & index for a hap value against a superdough sample entry.
 * Mirrors superdough's `getSampleInfo` / `Rv()` behavior, delegating to `getSampleInfoFn` when available.
 */
export function resolveHapSampleInfo(val, soundKey, samplesData, getSampleInfoFn = null) {
  if (!samplesData) return null;
  const lookupVal = { ...val, s: soundKey };
  if (typeof getSampleInfoFn === 'function') {
    try {
      const info = getSampleInfoFn(lookupVal, samplesData);
      if (info && typeof info.url === 'string' && info.url) {
        return {
          url: info.url,
          normalizedUrl: normalizeSampleUrl(info.url),
          index: Number.isFinite(info.index) ? info.index : 0,
          label: info.label || `${soundKey}:${info.index ?? 0}`,
          soundKey,
        };
      }
    } catch {
      // Fall through to pure resolver
    }
  }

  const rawN = Number(val?.n ?? 0);
  const safeN = Number.isFinite(rawN) ? Math.round(rawN) : 0;

  if (Array.isArray(samplesData) && samplesData.length > 0) {
    const idx = ((safeN % samplesData.length) + samplesData.length) % samplesData.length;
    const url = samplesData[idx];
    if (typeof url !== 'string' || !url) return null;
    return {
      url,
      normalizedUrl: normalizeSampleUrl(url),
      index: idx,
      label: `${soundKey}:${idx}`,
      soundKey,
    };
  }

  if (typeof samplesData === 'object') {
    const keys = Object.keys(samplesData).filter((k) => !k.startsWith('_'));
    if (!keys.length) return null;
    const targetMidi = parseNoteToMidiFallback(val?.note);
    let bestKey = keys[0];
    let bestDist = Infinity;
    for (const k of keys) {
      const dist = Math.abs(parseNoteToMidiFallback(k) - targetMidi);
      if (dist < bestDist) {
        bestDist = dist;
        bestKey = k;
      }
    }
    const list = Array.isArray(samplesData[bestKey]) ? samplesData[bestKey] : [samplesData[bestKey]];
    if (!list.length) return null;
    const idx = ((safeN % list.length) + list.length) % list.length;
    const url = list[idx];
    if (typeof url !== 'string' || !url) return null;
    return {
      url,
      normalizedUrl: normalizeSampleUrl(url),
      index: idx,
      label: `${soundKey}:${idx}`,
      soundKey,
    };
  }

  return null;
}

/**
 * Collect sample URLs and soundfont specs referenced by a list of hap values.
 */
export function collectTargetsFromValues(
  values,
  { getSound, getSampleInfo = null, urlMap = new Map(), soundfontMap = new Map(), observedBySoundKey = new Map() } = {},
) {
  let hasNonSynth = false;
  let needsSoundfonts = false;

  const addSampleTarget = (info) => {
    if (!info || !info.normalizedUrl) return;
    if (!urlMap.has(info.normalizedUrl)) {
      urlMap.set(info.normalizedUrl, info);
    }
  };

  for (const val of values) {
    if (!val || typeof val !== 'object') continue;

    // Optional convolution reverb impulse response sample (.ir("..."))
    if (typeof val.ir === 'string' && val.ir) {
      const irSound = typeof getSound === 'function' ? getSound(val.ir) : null;
      const irSamples = irSound?.data?.samples;
      if (irSamples) {
        hasNonSynth = true;
        const irList = Array.isArray(irSamples) ? irSamples : Object.values(irSamples).flat();
        if (irList.length) {
          const rawI = Number(val.i ?? 0);
          const idx = Number.isFinite(rawI)
            ? ((Math.round(rawI) % irList.length) + irList.length) % irList.length
            : 0;
          const url = irList[idx];
          if (typeof url === 'string' && url) {
            addSampleTarget({
              url,
              normalizedUrl: normalizeSampleUrl(url),
              index: idx,
              label: `${val.ir}:${idx}`,
              soundKey: val.ir,
            });
          }
        }
      }
    }

    const rawS = val.s ?? val.sound;
    if (typeof rawS !== 'string') continue;
    const trimmed = rawS.trim();
    if (!trimmed || trimmed === '-' || trimmed === '~' || trimmed === '_') continue;

    const bank = typeof val.bank === 'string' && val.bank ? val.bank : '';
    const soundKey = bank ? `${bank}_${trimmed}` : trimmed;
    const sound = typeof getSound === 'function' ? getSound(soundKey) : null;

    if (!sound) {
      if (soundKey.toLowerCase().startsWith('gm_')) {
        hasNonSynth = true;
        needsSoundfonts = true;
      } else if (!PURE_SYNTH_RE.test(soundKey)) {
        hasNonSynth = true;
      }
      continue;
    }

    const data = sound.data || {};
    if (data.type === 'soundfont' || Array.isArray(data.fonts)) {
      hasNonSynth = true;
      const fonts = Array.isArray(data.fonts) ? data.fonts : [];
      if (fonts.length) {
        const rawN = Number(val.n ?? 0);
        const idx = Number.isFinite(rawN)
          ? ((Math.round(rawN) % fonts.length) + fonts.length) % fonts.length
          : 0;
        const font = fonts[idx];
        const noteKey = val.note !== undefined ? String(val.note) : 'c3';
        const sfId = `${font}@${noteKey}`;
        if (!soundfontMap.has(sfId)) {
          soundfontMap.set(sfId, { sfId, soundKey, font, val: { ...val, s: soundKey } });
        }
      }
      continue;
    }

    if (data.type === 'sample' || data.samples) {
      hasNonSynth = true;
      const info = resolveHapSampleInfo(val, soundKey, data.samples, getSampleInfo);
      if (info) {
        addSampleTarget(info);
        if (Array.isArray(data.samples)) {
          let obs = observedBySoundKey.get(soundKey);
          if (!obs) {
            obs = { samples: data.samples, indices: new Set() };
            observedBySoundKey.set(soundKey, obs);
          }
          obs.indices.add(info.index);
        }
      }
    }
  }

  return { hasNonSynth, needsSoundfonts };
}

/**
 * Expand small multi-take sample folders (<= 12 files, e.g. sklavenmacht, russian, numbers)
 * whenever the song uses 2+ distinct takes from that folder, so randomized or later-bar takes
 * are guaranteed ready before playback starts.
 */
export function expandMultiTakeFolders(urlMap, observedBySoundKey, maxFolderSize = 12) {
  for (const [soundKey, { samples, indices }] of observedBySoundKey.entries()) {
    if (!Array.isArray(samples)) continue;
    if (samples.length < 2 || samples.length > maxFolderSize) continue;
    if (indices.size < 2) continue;
    for (let i = 0; i < samples.length; i++) {
      const url = samples[i];
      if (typeof url !== 'string' || !url) continue;
      const normalizedUrl = normalizeSampleUrl(url);
      if (!urlMap.has(normalizedUrl)) {
        urlMap.set(normalizedUrl, {
          url,
          normalizedUrl,
          index: i,
          label: `${soundKey}:${i}`,
          soundKey,
        });
      }
    }
  }
}

/**
 * Fast Phase-1 probe of compiled voices to discover all samples needed at and across the song
 * BEFORE playback begins. Runs in ~20-60ms even on 16-voice arrangements.
 */
export function collectSampleTargetsFromVoices(
  voices,
  {
    getSound,
    getSampleInfo = null,
    getOverride = null,
    master = { gainMul: 1, djFilter: 0 },
    startBar = 0,
    horizonBars = 64,
  } = {},
) {
  const urlMap = new Map();
  const soundfontMap = new Map();
  const observedBySoundKey = new Map();
  const sampleVoiceNames = new Set();
  const emptyVoiceNames = new Set();
  let needsSoundfonts = false;

  const safeStart = Math.max(0, Math.floor(Number(startBar) || 0));
  const scanLimit = Math.max(64, Math.min(128, Math.ceil(Number(horizonBars) || 64)));
  const singleVoice = voices.length === 1;

  const queryOnsets = (pat, b0, b1) => {
    if (!pat || typeof pat.queryArc !== 'function') return [];
    try {
      return pat.queryArc(b0, b1).filter((h) => h.whole && h.hasOnset());
    } catch {
      return [];
    }
  };

  for (const v of voices) {
    const ov = typeof getOverride === 'function' ? getOverride(v.name) : null;
    const toValues = (haps) =>
      haps.map((h) => (ov ? applyLiveOverridesToValue(h.value, ov, master) : h.value));

    let haps = queryOnsets(v.pattern, safeStart, safeStart + 1);
    let foundInitial = haps.length > 0;
    let voiceNonSynth = false;

    if (foundInitial) {
      const res = collectTargetsFromValues(toValues(haps), {
        getSound,
        getSampleInfo,
        urlMap,
        soundfontMap,
        observedBySoundKey,
      });
      voiceNonSynth = voiceNonSynth || res.hasNonSynth;
      needsSoundfonts = needsSoundfonts || res.needsSoundfonts;

      // Probe 3 more bars for sample voices (catches multi-bar phrases & randomized take pools like vox)
      if (voiceNonSynth || singleVoice) {
        const more = queryOnsets(v.pattern, safeStart + 1, safeStart + 4);
        if (more.length) {
          const res2 = collectTargetsFromValues(toValues(more), {
            getSound,
            getSampleInfo,
            urlMap,
            soundfontMap,
            observedBySoundKey,
          });
          voiceNonSynth = voiceNonSynth || res2.hasNonSynth;
          needsSoundfonts = needsSoundfonts || res2.needsSoundfonts;
        }
      }

      // For a single non-decomposed arrange() voice, also probe sparse checkpoints across the song
      if (singleVoice) {
        for (let b = 8; b < scanLimit; b += 8) {
          const cp = queryOnsets(v.pattern, b, b + 1);
          if (cp.length) {
            const resCp = collectTargetsFromValues(toValues(cp), {
              getSound,
              getSampleInfo,
              urlMap,
              soundfontMap,
              observedBySoundKey,
            });
            voiceNonSynth = voiceNonSynth || resCp.hasNonSynth;
            needsSoundfonts = needsSoundfonts || resCp.needsSoundfonts;
          }
        }
      }
    } else {
      // Voice is silent at startBar (e.g. masked until bar 8/48, or .struct() at bar 32)
      let probeHaps = [];
      if (v.unmaskedPattern) {
        probeHaps = queryOnsets(v.unmaskedPattern, 0, 2);
      }
      if (!probeHaps.length) {
        const tStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
        for (let b = 0; b < scanLimit; b++) {
          if (b === safeStart) continue;
          const bh = queryOnsets(v.pattern, b, b + 1);
          if (bh.length) {
            probeHaps = bh;
            break;
          }
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (now - tStart > 25) break;
        }
      }
      if (probeHaps.length) {
        const res = collectTargetsFromValues(toValues(probeHaps), {
          getSound,
          getSampleInfo,
          urlMap,
          soundfontMap,
          observedBySoundKey,
        });
        voiceNonSynth = voiceNonSynth || res.hasNonSynth;
        needsSoundfonts = needsSoundfonts || res.needsSoundfonts;
      } else {
        emptyVoiceNames.add(v.name);
      }
    }

    // If an explicit live sound swap is set on this voice, ensure its target is included even if silent
    if (ov && (ov.sound || (ov.bank && ov.bank !== '__none__'))) {
      const synthVal = {};
      if (ov.sound) synthVal.s = ov.sound;
      if (ov.bank && ov.bank !== '__none__') synthVal.bank = ov.bank;
      if (ov.n != null) synthVal.n = ov.n;
      const resOv = collectTargetsFromValues([synthVal], {
        getSound,
        getSampleInfo,
        urlMap,
        soundfontMap,
        observedBySoundKey,
      });
      voiceNonSynth = voiceNonSynth || resOv.hasNonSynth;
      needsSoundfonts = needsSoundfonts || resOv.needsSoundfonts;
    }

    if (voiceNonSynth || singleVoice) {
      sampleVoiceNames.add(v.name);
    }
  }

  expandMultiTakeFolders(urlMap, observedBySoundKey, 12);

  return {
    urls: [...urlMap.values()],
    soundfonts: [...soundfontMap.values()],
    needsSoundfonts,
    sampleVoiceNames,
    emptyVoiceNames,
  };
}

// ---------- Browser Live Engine ----------

export const SOUND_PRESETS = [
  { group: 'Code Default', items: [{ value: '', label: 'Auto (from code)' }] },
  {
    group: 'Synths',
    items: [
      { value: 'supersaw', label: 'supersaw' },
      { value: 'sawtooth', label: 'sawtooth' },
      { value: 'square', label: 'square' },
      { value: 'triangle', label: 'triangle' },
      { value: 'sine', label: 'sine' },
      { value: 'piano', label: 'piano' },
    ],
  },
  {
    group: 'GM Instruments',
    items: [
      { value: 'gm_synth_bass_1', label: 'GM Synth Bass 1' },
      { value: 'gm_synth_bass_2', label: 'GM Synth Bass 2' },
      { value: 'gm_lead_1_square', label: 'GM Square Lead' },
      { value: 'gm_lead_2_sawtooth', label: 'GM Saw Lead' },
      { value: 'gm_synth_brass_1', label: 'GM Synth Brass' },
      { value: 'gm_synth_strings_1', label: 'GM Synth Strings' },
      { value: 'gm_pad_poly', label: 'GM Poly Pad' },
      { value: 'gm_pad_sweep', label: 'GM Sweep Pad' },
      { value: 'gm_drawbar_organ', label: 'GM Organ' },
      { value: 'gm_electric_piano_1', label: 'GM Electric Piano' },
      { value: 'gm_marimba', label: 'GM Marimba' },
      { value: 'gm_violin', label: 'GM Violin' },
    ],
  },
  {
    group: 'Drums & Noise',
    items: [
      { value: 'bd', label: 'bd (Kick)' },
      { value: 'sd', label: 'sd (Snare)' },
      { value: 'cp', label: 'cp (Clap)' },
      { value: 'hh', label: 'hh (Closed Hat)' },
      { value: 'oh', label: 'oh (Open Hat)' },
      { value: 'cr', label: 'cr (Crash)' },
      { value: 'rim', label: 'rim (Rimshot)' },
      { value: 'pink', label: 'pink (Noise)' },
      { value: 'white', label: 'white (Noise)' },
    ],
  },
  {
    group: 'Repo Samples',
    items: [
      { value: 'sklavenmacht', label: 'sklavenmacht' },
      { value: 'zaz', label: 'zaz' },
      { value: 'brazil', label: 'brazil' },
      { value: 'botanik', label: 'botanik' },
      { value: 'darkstar', label: 'darkstar' },
      { value: 'googoosh', label: 'googoosh' },
      { value: 'russian', label: 'russian' },
      { value: 'swing', label: 'swing' },
    ],
  },
];

export class StrudelLiveEngine {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.booted = false;
    this.booting = false;
    this.playing = false;

    this.repl = null;
    this.scheduler = null;
    this.transpiler = null;
    this.masterPattern = null;

    // Compiled live voices: [{ id, name, initiallyMuted, initiallySoloed, pattern, unmaskedPattern, hasMask }]
    this.voices = [];
    // Live override map keyed by voice name (persists across re-evals!)
    this.overrides = new Map();
    // Live hit timestamps keyed by voice name for 60fps LED activity
    this.lastHit = new Map();
    // Global master controls
    this.master = {
      gainMul: 1.0,
      djFilter: 0.0, // -1..+1
    };

    // Tempo tracking
    this.cpm = 32; // default 128 BPM / 4
    this.bpmLockedByUser = false;

    // Seed locking
    this.seedLocked = true;
    this.currentSeed = Math.floor(Math.random() * 99999) + 1;

    // Virtual song clock
    this.clock = {
      cycleOffset: 0,
      loopEnabled: false,
      loopStart: 0,
      loopEnd: 16,
      loopAnchor: 0,
    };

    // Arrangement analysis cancellation token
    this._analysisRunId = 0;

    // Active eval capture context (used by beforeEval/editPattern hook path too)
    this._captureState = null;

    // Sample & bank catalog cache + soundfont loader promise
    this._catalog = null;
    this._catalogPromise = null;
    this._soundfontsPromise = null;
    this._soundfontsMod = null;
    this._preloadedSoundfonts = new Set();
    this._loadedSampleUrls = new Set();

    // Playback startup & background preload cancellation tokens
    this.starting = false;
    this.horizonBars = 64;
    this._startToken = 0;
    this._preloadBgRunId = 0;
  }

  async boot() {
    if (this.booted) return;
    if (this.booting) {
      while (this.booting) await new Promise((r) => setTimeout(r, 40));
      return;
    }
    this.booting = true;
    this.callbacks.onStatus?.('Loading Strudel audio engine & samples…', 'busy');

    try {
      if (typeof window.initStrudel !== 'function') {
        throw new Error('Strudel web bundle (@strudel/web) failed to load from CDN.');
      }

      const prebake = async () => {
        const ds = DOUGH_SAMPLES_BASE;
        const strudelNs = window.strudel || {};
        const regSynths = window.registerSynthSounds || strudelNs.registerSynthSounds;
        const regSf = window.registerSoundfonts || strudelNs.registerSoundfonts;
        const loadSamples = window.samples || strudelNs.samples;
        const loadAliasBank = window.aliasBank || strudelNs.aliasBank;

        const tasks = [];
        if (typeof regSynths === 'function') {
          tasks.push(Promise.resolve(regSynths()).catch(() => {}));
        }
        if (typeof regSf === 'function') {
          this._soundfontsPromise = Promise.resolve(regSf()).catch(() => {});
          tasks.push(this._soundfontsPromise);
        } else {
          // Load GM soundfonts in background for gm_* tracks without blocking playback
          this._soundfontsPromise = import('https://esm.sh/@strudel/soundfonts@1.4.0')
            .then((mod) => {
              this._soundfontsMod = mod || null;
              return mod?.registerSoundfonts?.();
            })
            .catch(() => {});
        }
        if (typeof loadSamples === 'function') {
          tasks.push(
            loadSamples(`${ds}tidal-drum-machines.json`).catch(() => {}),
            loadSamples(`${ds}Dirt-Samples.json`).catch(() => {}),
            loadSamples(FULL_DIRT_SAMPLES_URL).catch(() => {}),
            loadSamples(`${ds}piano.json`).catch(() => {}),
            loadSamples(`${ds}vcsl.json`).catch(() => {}),
            loadSamples('./strudel.json').catch(() => {}),
          );
        }
        if (typeof loadAliasBank === 'function') {
          tasks.push(loadAliasBank(`${ds}tidal-drum-machines-alias.json`).catch(() => {}));
        }
        await Promise.allSettled(tasks);
      };

      // Create AudioContext upfront and pass it into initStrudel().
      // This works around an upstream @strudel/web@1.4.0 bug where webaudioRepl()
      // calls setAudioContext(getAudioContext()), closing its own freshly-created context.
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const audioContext = AudioCtx ? new AudioCtx() : undefined;
      this.audioContext = audioContext;

      // Pass hooks in case @strudel/web forwards repl options
      const initRes = await window.initStrudel({
        ...(audioContext ? { audioContext } : {}),
        prebake,
        beforeEval: () => this._installEvalHooks(),
        editPattern: (pat) => this._commitHookedEval(pat),
        onEvalError: (err) => {
          this._restoreEvalHooks();
          if (this._captureState) this._captureState.error = err;
        },
      });

      // Ensure AudioContext is running and AudioWorklets are initialized on first Play click
      // (initStrudel's initAudioOnFirstClick listens for a future mousedown, which misses the current click)
      if (audioContext && audioContext.state === 'suspended') {
        await audioContext.resume().catch(() => {});
      }
      const initAudioFn = window.initAudio || window.strudel?.initAudio;
      if (typeof initAudioFn === 'function') {
        await initAudioFn().catch((e) => console.warn('initAudio warning:', e));
      }

      const strudelNs = window.strudel || {};
      const replFn = window.repl || strudelNs.repl;
      const webaudioOut = window.webaudioOutput || strudelNs.webaudioOutput;
      const getAC = window.getAudioContext || strudelNs.getAudioContext;

      // Locate scheduler / repl
      if (initRes && initRes.scheduler) {
        this.repl = initRes;
        this.scheduler = initRes.scheduler;
      } else if (typeof replFn === 'function' && webaudioOut && getAC) {
        // Construct our own dedicated repl using Strudel's already-booted WebAudio output
        this.transpiler = await this._resolveTranspiler();
        this.repl = replFn({
          defaultOutput: webaudioOut,
          getTime: () => getAC().currentTime,
          transpiler: this.transpiler,
        });
        this.scheduler = this.repl.scheduler;
      }

      if (!this.transpiler) {
        this.transpiler = await this._resolveTranspiler();
      }

      // Ensure visualization methods & seed() exist on Pattern.prototype
      const PatternCtor = window.Pattern || strudelNs.Pattern;
      if (PatternCtor && PatternCtor.prototype) {
        if (typeof PatternCtor.prototype.seed !== 'function') {
          PatternCtor.prototype.seed = function (n) {
            const pat = this;
            return new PatternCtor((state) => {
              const { randSeed: _ignored, ...controls } = state.controls || {};
              return pat.query(state.setControls({ ...controls, randSeed: n }));
            }, pat._steps);
          };
        }
        for (const m of [
          'pianoroll', '_pianoroll', 'punchcard', '_punchcard',
          'scope', '_scope', 'spectrum', '_spectrum', 'spiral', '_spiral', 'markcss',
        ]) {
          if (!PatternCtor.prototype[m]) {
            PatternCtor.prototype[m] = function () { return this; };
          }
        }
        this._buildMasterPattern(PatternCtor);
      }

      this.booted = true;
      this.callbacks.onStatus?.('Engine ready', 'ok');
    } catch (err) {
      this.callbacks.onStatus?.(`Engine init failed: ${err.message}`, 'error');
      throw err;
    } finally {
      this.booting = false;
    }
  }

  async _resolveTranspiler() {
    if (typeof window.transpiler === 'function') return window.transpiler;
    if (window.strudel && typeof window.strudel.transpiler === 'function') {
      return window.strudel.transpiler;
    }
    try {
      const mod = await import('https://esm.sh/@strudel/transpiler@1.4.0');
      if (typeof mod.transpiler === 'function') return mod.transpiler;
    } catch (e) {
      console.warn('Could not load @strudel/transpiler from esm.sh:', e);
    }
    return null;
  }

  _buildMasterPattern(PatternCtor) {
    const engine = this;
    this.masterPattern = new PatternCtor((state) => {
      if (!engine.voices.length) return [];

      // Check if any voice is soloed
      let anySolo = false;
      for (const v of engine.voices) {
        const ov = engine.getOverride(v.name);
        if (ov.solo) {
          anySolo = true;
          break;
        }
      }

      const segments = mapQuerySpan(state.span, engine.clock);
      const out = [];
      const nowMs = performance.now();

      for (const v of engine.voices) {
        const ov = engine.getOverride(v.name);
        if (anySolo ? !ov.solo : ov.muted) continue;

        const pat = ov.forceOn && v.unmaskedPattern ? v.unmaskedPattern : v.pattern;
        if (!pat) continue;

        for (const seg of segments) {
          let haps;
          try {
            haps = pat.query(state.setSpan(seg.mappedSpan));
          } catch {
            continue;
          }
          for (let i = 0; i < haps.length; i++) {
            const h = haps[i];
            const shifted =
              seg.unshift === 0
                ? h
                : h.withSpan((sp) => sp.withTime((t) => t.sub(seg.unshift)));
            const modified = shifted.withValue((val) =>
              applyLiveOverridesToValue(val, ov, engine.master),
            );
            if (modified.hasOnset()) {
              engine.lastHit.set(v.name, nowMs);
            }
            out.push(modified);
          }
        }
      }

      return out;
    });
  }

  getOverride(voiceName, initMuted = false, initSolo = false) {
    if (!this.overrides.has(voiceName)) {
      this.overrides.set(voiceName, createVoiceOverride(initMuted, initSolo));
    }
    return this.overrides.get(voiceName);
  }

  resetVoiceOverride(voiceName, voiceInfo) {
    this.overrides.set(
      voiceName,
      createVoiceOverride(voiceInfo?.initiallyMuted || false, voiceInfo?.initiallySoloed || false),
    );
  }

  resetAllOverrides() {
    this.overrides.clear();
    for (const v of this.voices) {
      this.overrides.set(v.name, createVoiceOverride(v.initiallyMuted, v.initiallySoloed));
    }
    this.master.gainMul = 1.0;
    this.master.djFilter = 0.0;
  }

  // ---------- Safe Evaluation with Voice Capture ----------

  _installEvalHooks() {
    if (!this._captureState) return;
    const cap = this._captureState;
    const PatternCtor = window.Pattern || window.strudel?.Pattern;
    const proto = PatternCtor?.prototype;

    cap.saved = {
      p: proto?.p,
      mask: proto?.mask,
      propagated: {},
      random: Math.random,
      setcpm: window.setcpm,
      setCpm: window.setCpm,
      setcps: window.setcps,
      setCps: window.setCps,
      all: window.all,
      each: window.each,
      slider: window.slider,
      sliderWithID: window.sliderWithID,
      samples: window.samples,
      aliasBank: window.aliasBank,
    };

    // Deterministic Math.random when Seed Lock is ON
    if (this.seedLocked) {
      Math.random = mulberry32(this.currentSeed);
    }

    // Intercept mask() so we remember both the unmasked base pattern (for Bypass Mask ∞)
    // and the mask pattern itself (for instant <1ms 64-bar arrangement visualization!)
    if (proto && cap.saved.mask) {
      const origMask = cap.saved.mask;
      proto.mask = function (...args) {
        const res = origMask.apply(this, args);
        if (res && typeof res === 'object') {
          res.__unmasked = this;
          res.__maskArg = args[0];
        }
        return res;
      };
    }

    // Propagate __unmasked and __maskArg through common outer chain methods (.seed, .gain, .lpf, etc.)
    if (proto) {
      for (const m of ['seed', 'gain', 'postgain', 'lpf', 'hpf', 'room', 'delay', 'transpose', 'pan', 's', 'sound']) {
        if (typeof proto[m] === 'function') {
          const orig = proto[m];
          cap.saved.propagated[m] = orig;
          proto[m] = function (...args) {
            const res = orig.apply(this, args);
            if (res && typeof res === 'object') {
              if (this.__unmasked) {
                try {
                  res.__unmasked = orig.apply(this.__unmasked, args);
                } catch {
                  res.__unmasked = this.__unmasked;
                }
              }
              if (this.__maskArg !== undefined) {
                res.__maskArg = this.__maskArg;
              }
            }
            return res;
          };
        }
      }
    }

    // Capture EVERY labeled voice (including `_$:` muted ones!)
    if (proto) {
      proto.p = function (id) {
        const strId = String(id);
        const idx = cap.voices.length;
        const parsedHint = cap.parsedVoices[idx];
        const initiallyMuted = strId.startsWith('_') || strId.endsWith('_');
        const initiallySoloed = strId.length > 1 && strId.startsWith('S') && strId.includes('$');
        const name = parsedHint?.name || (strId.replace(/^_+/, '').replace(/_+$/, '') || `voice_${idx + 1}`);
        cap.voices.push({
          id: `${strId}#${idx}`,
          name,
          initiallyMuted,
          initiallySoloed,
          pattern: this,
          unmaskedPattern: this.__unmasked || null,
          maskPattern: this.__maskArg !== undefined ? this.__maskArg : null,
          hasMask: Boolean(this.__unmasked || parsedHint?.hasMask),
        });
        return this;
      };
    }

    // Capture declared tempo
    const recordCpm = (v) => {
      const num = Number(v?._Pattern ? v.__pure : v);
      if (Number.isFinite(num) && num > 0) cap.detectedCpm = num;
      return window.silence;
    };
    const recordCps = (v) => {
      const num = Number(v?._Pattern ? v.__pure : v);
      if (Number.isFinite(num) && num > 0) cap.detectedCpm = num * 60;
      return window.silence;
    };
    window.setcpm = recordCpm;
    window.setCpm = recordCpm;
    window.setcps = recordCps;
    window.setCps = recordCps;

    // Capture all() / each() transforms
    window.all = (fn) => {
      cap.allTransforms.push(fn);
      return window.silence;
    };
    window.each = (fn) => {
      cap.eachTransform = fn;
      return window.silence;
    };

    // Keep slider() functional without CodeMirror widgets
    const pureFn = window.pure || ((x) => x);
    window.slider = (v) => pureFn(Number(v));
    window.sliderWithID = (_id, v) => pureFn(Number(v));

    // Track song-declared samples(...) and aliasBank(...) promises so manifests finish
    // registering before we preload audio buffers and start playback.
    if (typeof cap.saved.samples === 'function') {
      const origSamples = cap.saved.samples;
      window.samples = (...args) => {
        if (args.length === 1 && typeof args[0] === 'string' && this._loadedSampleUrls.has(`samples:${args[0]}`)) {
          return Promise.resolve();
        }
        const p = Promise.resolve(origSamples(...args)).then((res) => {
          if (args.length === 1 && typeof args[0] === 'string') {
            this._loadedSampleUrls.add(`samples:${args[0]}`);
          }
          return res;
        });
        cap.samplePromises.push(p);
        return p;
      };
    }
    if (typeof cap.saved.aliasBank === 'function') {
      const origAlias = cap.saved.aliasBank;
      window.aliasBank = (...args) => {
        if (args.length === 1 && typeof args[0] === 'string' && this._loadedSampleUrls.has(`alias:${args[0]}`)) {
          return Promise.resolve();
        }
        const p = Promise.resolve(origAlias(...args)).then((res) => {
          if (args.length === 1 && typeof args[0] === 'string') {
            this._loadedSampleUrls.add(`alias:${args[0]}`);
          }
          return res;
        });
        cap.samplePromises.push(p);
        return p;
      };
    }
  }

  _restoreEvalHooks() {
    const cap = this._captureState;
    if (!cap || !cap.saved) return;
    const proto = (window.Pattern || window.strudel?.Pattern)?.prototype;
    const s = cap.saved;
    if (proto) {
      if (s.p) proto.p = s.p;
      if (s.mask) proto.mask = s.mask;
      if (s.propagated) {
        for (const [m, orig] of Object.entries(s.propagated)) {
          proto[m] = orig;
        }
      }
    }
    Math.random = s.random;
    if (s.setcpm) window.setcpm = s.setcpm;
    if (s.setCpm) window.setCpm = s.setCpm;
    if (s.setcps) window.setcps = s.setcps;
    if (s.setCps) window.setCps = s.setCps;
    if (s.all) window.all = s.all;
    if (s.each) window.each = s.each;
    if (s.slider) window.slider = s.slider;
    if (s.sliderWithID) window.sliderWithID = s.sliderWithID;
    if (s.samples) window.samples = s.samples;
    if (s.aliasBank) window.aliasBank = s.aliasBank;
    cap.saved = null;
  }

  _commitHookedEval(returnedPattern) {
    const cap = this._captureState;
    this._restoreEvalHooks();
    if (!cap) return this.masterPattern || returnedPattern;
    cap.hookCommitted = true;
    this._finalizeCapture(cap, returnedPattern);
    return this.masterPattern || returnedPattern;
  }

  _finalizeCapture(cap, returnedPattern) {
    let list = cap.voices;
    const isPattern = (p) => p && (p._Pattern || typeof p.query === 'function');

    // Decomposed `arrange([dur, stack(...)], ...)` multi-voice song (e.g. numbers_station, pelog_1)
    if (list.length === 0 && returnedPattern && returnedPattern.__arrangeLeaves) {
      const arrangeFn = window.arrange || window.strudel?.arrange;
      const silencePat = window.silence || window.strudel?.silence;
      const leaves = returnedPattern.__arrangeLeaves;
      const built = [];
      for (let idx = 0; idx < cap.parsedVoices.length; idx++) {
        const pv = cap.parsedVoices[idx];
        const leafPat = leaves[pv.name];
        if (!isPattern(leafPat)) continue;
        const arrangedPat =
          Array.isArray(pv.arrangeSchedule) &&
          pv.arrangeSchedule.length > 0 &&
          typeof arrangeFn === 'function' &&
          silencePat
            ? arrangeFn(...pv.arrangeSchedule.map((s) => [s.dur, s.active ? leafPat : silencePat]))
            : leafPat;
        built.push({
          id: `${pv.name}#${idx}`,
          name: pv.name,
          initiallyMuted: false,
          initiallySoloed: false,
          pattern: arrangedPat,
          unmaskedPattern: leafPat,
          maskPattern: pv.arrangeMaskStr || null,
          hasMask: Boolean(pv.hasMask),
        });
      }
      if (built.length > 0) list = built;
    }

    // Single-expression file without `$:` labels
    if (list.length === 0 && isPattern(returnedPattern)) {
      const hint = cap.parsedVoices[0];
      list = [{
        id: 'main#0',
        name: hint?.name || 'main',
        initiallyMuted: false,
        initiallySoloed: false,
        pattern: returnedPattern,
        unmaskedPattern: returnedPattern.__unmasked || null,
        hasMask: Boolean(returnedPattern.__unmasked || hint?.hasMask),
      }];
    }

    // Apply any each() / all() transforms to captured voices
    if (cap.eachTransform) {
      list = list.map((v) => ({
        ...v,
        pattern: cap.eachTransform(v.pattern),
        unmaskedPattern: v.unmaskedPattern ? cap.eachTransform(v.unmaskedPattern) : null,
      }));
    }
    if (cap.allTransforms.length) {
      list = list.map((v) => {
        let p = v.pattern;
        let u = v.unmaskedPattern;
        for (const fn of cap.allTransforms) {
          p = fn(p);
          if (u) u = fn(u);
        }
        return { ...v, pattern: p, unmaskedPattern: u };
      });
    }

    // Ensure unique names and preserve existing overrides across hot-reloads
    const used = new Map();
    for (const v of list) {
      const c = used.get(v.name) || 0;
      used.set(v.name, c + 1);
      if (c > 0) v.name = `${v.name}_${c + 1}`;
      // Initialize override only if not already set (or if preserveOverrides is false)
      if (!cap.preserveOverrides || !this.overrides.has(v.name)) {
        this.overrides.set(v.name, createVoiceOverride(v.initiallyMuted, v.initiallySoloed));
      }
    }

    this.voices = list;

    // Update tempo unless user manually overrode BPM
    if (cap.detectedCpm && (!this.bpmLockedByUser || !cap.preserveOverrides)) {
      this.cpm = cap.detectedCpm;
      this.bpmLockedByUser = false;
      this._applyCpsToScheduler(this.cpm / 60);
    }
  }

  /**
   * Evaluate .strudel code safely.
   * On error, previous voices keep playing without interruption.
   */
  async evaluateCode(code, parsed, { autostart = false, preserveOverrides = true, horizonBars = null } = {}) {
    const startGuardToken = autostart ? ++this._startToken : null;
    if (autostart) {
      this.starting = true;
      this.callbacks.onLoadingState?.(true);
    }

    try {
      await this.boot();
      const t0 = performance.now();
      if (horizonBars != null && Number.isFinite(Number(horizonBars))) {
        this.horizonBars = Math.max(1, Number(horizonBars));
      }

      const cap = {
        voices: [],
        parsedVoices: parsed?.voices || [],
        detectedCpm: null,
        allTransforms: [],
        eachTransform: null,
        samplePromises: [],
        preserveOverrides,
        saved: null,
        error: null,
        hookCommitted: false,
      };
      this._captureState = cap;

      try {
        let returnedPattern = null;

        if (this.transpiler) {
          // Direct, deterministic evaluation path (full control, never clobbers MasterPattern)
          const isArrangeMulti = Boolean(parsed?.isArrangeMultiVoice && parsed.voices?.length > 1);
          const transpiled = this.transpiler(code, {
            addReturn: !isArrangeMulti,
            emitMiniLocations: false,
            emitWidgets: false,
          });
          let evalBody = transpiled.output;
          if (isArrangeMulti) {
            const entries = parsed.voices
              .map((v) => `${JSON.stringify(v.name)}: (typeof ${v.name} !== "undefined" ? ${v.name} : null)`)
              .join(', ');
            evalBody = `${transpiled.output}\nreturn { __arrangeLeaves: { ${entries} } };`;
          }
          this._installEvalHooks();
          try {
            const fn = new Function(`"use strict"; return (async () => {\n${evalBody}\n})();`);
            returnedPattern = await fn();
          } finally {
            this._restoreEvalHooks();
          }
          if (cap.samplePromises.length) {
            await Promise.race([
              Promise.allSettled(cap.samplePromises),
              new Promise((r) => setTimeout(r, 8000)),
            ]);
          }
          this._finalizeCapture(cap, returnedPattern);
          await this._ensureMasterPatternScheduled(false);
        } else if (this.repl && typeof this.repl.evaluate === 'function') {
          // Fallback path via repl.evaluate + beforeEval/editPattern hooks
          await this.repl.evaluate(code, false);
          if (cap.error) throw cap.error;
          if (!cap.hookCommitted) {
            throw new Error('Could not intercept Strudel voices (transpiler unavailable).');
          }
          if (cap.samplePromises.length) {
            await Promise.race([
              Promise.allSettled(cap.samplePromises),
              new Promise((r) => setTimeout(r, 8000)),
            ]);
          }
        } else {
          throw new Error('No Strudel transpiler or REPL evaluator available.');
        }

        let preloadedCount = 0;
        if (autostart) {
          if (startGuardToken === this._startToken) {
            const startRes = await this.start({ horizonBars: this.horizonBars });
            preloadedCount = startRes?.preloadedCount || 0;
          }
        } else {
          // Kick off non-blocking sample preloading right away so samples are warm before Play or next bar
          this.preloadSongSamples({
            startBar: Math.floor(this.getSongCycle()),
            horizonBars: this.horizonBars,
            reportStatus: false,
            runBackgroundScan: true,
          }).catch(() => {});
        }

        const elapsedMs = Math.round(performance.now() - t0);
        return {
          ok: true,
          voices: this.voices,
          cpm: this.cpm,
          elapsedMs,
          preloadedCount,
        };
      } catch (err) {
        this._restoreEvalHooks();
        return {
          ok: false,
          error: String(err?.message || err),
          loc: err?.loc || null,
        };
      } finally {
        this._captureState = null;
      }
    } catch (err) {
      return {
        ok: false,
        error: String(err?.message || err),
        loc: err?.loc || null,
      };
    } finally {
      if (autostart && startGuardToken === this._startToken) {
        this.starting = false;
        this.callbacks.onLoadingState?.(false);
      }
    }
  }

  // ---------- Sample Preloading (eliminates missed first-play audio buffers) ----------

  _getAudioContextSafe() {
    const strudelNs = window.strudel || {};
    const getAC = window.getAudioContext || strudelNs.getAudioContext;
    return (typeof getAC === 'function' ? getAC() : null) || this.audioContext || null;
  }

  _getPreloadFns() {
    const strudelNs = window.strudel || {};
    return {
      getSound: window.getSound || strudelNs.getSound || null,
      getSampleInfo: window.getSampleInfo || strudelNs.getSampleInfo || null,
      getLoadedBuffer: window.getLoadedBuffer || strudelNs.getLoadedBuffer || null,
      loadBuffer: window.loadBuffer || strudelNs.loadBuffer || null,
    };
  }

  async _preloadSoundfontEntry(entry, ac) {
    if (!entry?.font) return;
    if (this._preloadedSoundfonts.has(entry.sfId)) return;
    try {
      if (this._soundfontsPromise) await this._soundfontsPromise;
      const mod = this._soundfontsMod;
      if (mod && typeof mod.getFontBufferSource === 'function' && ac) {
        await mod.getFontBufferSource(entry.font, entry.val || { note: 'c3' }, ac);
      } else if (mod && typeof mod.loadSoundfont === 'function') {
        await mod.loadSoundfont(entry.font);
      }
      this._preloadedSoundfonts.add(entry.sfId);
    } catch (err) {
      console.warn(`Soundfont preload warning (${entry.font}):`, err);
    }
  }

  /**
   * Preload all samples and soundfonts needed by the current song before they play.
   * Phase 1 (awaited): probes startBar..startBar+4, unmasked patterns, and first active bars of
   *   late-entering voices (e.g. bar-32 breakdown samples), then decodes all uncached buffers in parallel.
   * Phase 2 (background): gently scans remaining bars across horizonBars so late-bar variations
   *   are decoded well before playback reaches them.
   */
  async preloadSongSamples({
    startBar = 0,
    horizonBars = this.horizonBars,
    reportStatus = true,
    runBackgroundScan = true,
  } = {}) {
    if (!this.voices.length) return { loadedCount: 0, totalTargets: 0 };

    const { getSound, getSampleInfo, getLoadedBuffer, loadBuffer } = this._getPreloadFns();
    const ac = this._getAudioContextSafe();
    if (!getSound || !loadBuffer || !ac) return { loadedCount: 0, totalTargets: 0 };

    let collected = collectSampleTargetsFromVoices(this.voices, {
      getSound,
      getSampleInfo,
      getOverride: (name) => this.overrides.get(name) || null,
      master: this.master,
      startBar,
      horizonBars,
    });

    // If the song uses GM soundfonts and registration is still in flight, wait for it then re-collect
    if (collected.needsSoundfonts && this._soundfontsPromise) {
      if (reportStatus) {
        this.callbacks.onStatus?.('Loading GM soundfonts…', 'busy');
      }
      await this._soundfontsPromise;
      collected = collectSampleTargetsFromVoices(this.voices, {
        getSound,
        getSampleInfo,
        getOverride: (name) => this.overrides.get(name) || null,
        master: this.master,
        startBar,
        horizonBars,
      });
    }

    const uncachedUrls = collected.urls.filter(
      (item) => !(typeof getLoadedBuffer === 'function' && getLoadedBuffer(item.normalizedUrl)),
    );
    const uncachedSfs = collected.soundfonts.filter((sf) => !this._preloadedSoundfonts.has(sf.sfId));
    const totalToLoad = uncachedUrls.length + uncachedSfs.length;

    let loadedCount = 0;
    if (totalToLoad > 0) {
      if (reportStatus) {
        this.callbacks.onStatus?.(`Loading samples (0/${totalToLoad})…`, 'busy');
      }
      const onOneDone = () => {
        loadedCount++;
        if (reportStatus) {
          this.callbacks.onStatus?.(`Loading samples (${loadedCount}/${totalToLoad})…`, 'busy');
        }
      };

      const tasks = [
        ...uncachedUrls.map((item) =>
          Promise.resolve(loadBuffer(item.url, ac, item.label, item.index))
            .catch((err) => console.warn(`Sample preload warning (${item.label}):`, err))
            .finally(onOneDone),
        ),
        ...uncachedSfs.map((sf) => this._preloadSoundfontEntry(sf, ac).finally(onOneDone)),
      ];

      await Promise.race([
        Promise.allSettled(tasks),
        new Promise((r) => setTimeout(r, 12000)),
      ]);
    }

    if (runBackgroundScan) {
      const voicesToScan = new Set([...collected.sampleVoiceNames, ...collected.emptyVoiceNames]);
      this._preloadRemainingBarsInBackground(horizonBars, voicesToScan);
    }

    return { loadedCount, totalTargets: collected.urls.length + collected.soundfonts.length };
  }

  /**
   * Non-blocking background scan of remaining bars for sample-using voices so late-bar
   * variations / pitches / takes are decoded long before playback reaches them.
   */
  async _preloadRemainingBarsInBackground(horizonBars, voiceNamesToScan) {
    const bgRunId = ++this._preloadBgRunId;
    if (!this.voices.length || !voiceNamesToScan || voiceNamesToScan.size === 0) return;

    const { getSound, getSampleInfo, getLoadedBuffer, loadBuffer } = this._getPreloadFns();
    const ac = this._getAudioContextSafe();
    if (!getSound || !loadBuffer || !ac) return;

    const scanLimit = Math.max(64, Math.min(128, Math.ceil(Number(horizonBars) || 64)));
    const targetVoices = this.voices.filter((v) => voiceNamesToScan.has(v.name));
    if (!targetVoices.length) return;

    const seenUrls = new Set();
    const seenSfs = new Set();

    for (let b = 0; b < scanLimit; b++) {
      if (bgRunId !== this._preloadBgRunId) return;
      const t0 = performance.now();

      for (const v of targetVoices) {
        if (bgRunId !== this._preloadBgRunId) return;
        let haps = [];
        try {
          haps = v.pattern.queryArc(b, b + 1).filter((h) => h.whole && h.hasOnset());
        } catch {
          continue;
        }
        if (!haps.length) continue;

        const ov = this.overrides.get(v.name) || null;
        const values = haps.map((h) => (ov ? applyLiveOverridesToValue(h.value, ov, this.master) : h.value));
        const urlMap = new Map();
        const sfMap = new Map();
        collectTargetsFromValues(values, { getSound, getSampleInfo, urlMap, soundfontMap: sfMap });

        for (const item of urlMap.values()) {
          if (seenUrls.has(item.normalizedUrl)) continue;
          seenUrls.add(item.normalizedUrl);
          if (typeof getLoadedBuffer === 'function' && getLoadedBuffer(item.normalizedUrl)) continue;
          Promise.resolve(loadBuffer(item.url, ac, item.label, item.index)).catch(() => {});
        }
        for (const sf of sfMap.values()) {
          if (seenSfs.has(sf.sfId) || this._preloadedSoundfonts.has(sf.sfId)) continue;
          seenSfs.add(sf.sfId);
          this._preloadSoundfontEntry(sf, ac).catch(() => {});
        }
      }

      const elapsed = performance.now() - t0;
      if (elapsed > 6 || b % 2 === 1) {
        await new Promise((r) => setTimeout(r, elapsed > 16 ? 28 : 10));
      }
    }
  }

  /**
   * Immediately preload a single sound/bank/index spec (e.g. after a live mixer sound swap).
   */
  async preloadSoundSpec({ s, bank = '', n = null, note = null } = {}) {
    if (!s || !this.booted) return;
    const { getSound, getSampleInfo, getLoadedBuffer, loadBuffer } = this._getPreloadFns();
    const ac = this._getAudioContextSafe();
    if (!getSound || !loadBuffer || !ac) return;

    const val = { s };
    if (bank && bank !== '__none__') val.bank = bank;
    if (n != null && Number.isFinite(Number(n))) val.n = Number(n);
    if (note) val.note = note;

    if (String(s).toLowerCase().startsWith('gm_') && this._soundfontsPromise) {
      await this._soundfontsPromise;
    }

    const urlMap = new Map();
    const sfMap = new Map();
    collectTargetsFromValues([val], { getSound, getSampleInfo, urlMap, soundfontMap: sfMap });

    const tasks = [];
    for (const item of urlMap.values()) {
      if (typeof getLoadedBuffer === 'function' && getLoadedBuffer(item.normalizedUrl)) continue;
      tasks.push(Promise.resolve(loadBuffer(item.url, ac, item.label, item.index)).catch(() => {}));
    }
    for (const sf of sfMap.values()) {
      tasks.push(this._preloadSoundfontEntry(sf, ac));
    }
    if (tasks.length) {
      await Promise.allSettled(tasks);
    }
  }

  async _ensureMasterPatternScheduled(autostart) {
    if (!this.masterPattern) return;
    if (this.scheduler) {
      await this.scheduler.setPattern(this.masterPattern, false);
      this._applyCpsToScheduler(this.cpm / 60);
      if (autostart && !this.scheduler.started) {
        await this.start();
      }
    } else if (autostart && typeof this.masterPattern.play === 'function') {
      this.masterPattern.play();
      this.playing = true;
    }
  }

  _applyCpsToScheduler(cps) {
    if (!Number.isFinite(cps) || cps <= 0) return;
    if (this.scheduler && typeof this.scheduler.setCps === 'function') {
      this.scheduler.setCps(cps);
    } else if (typeof window.setcps === 'function') {
      window.setcps(cps);
    }
  }

  // ---------- Transport & Virtual Clock ----------

  async start({ horizonBars = this.horizonBars } = {}) {
    const token = ++this._startToken;
    this.starting = true;
    this.callbacks.onLoadingState?.(true);

    try {
      await this.boot();
      if (token !== this._startToken) return { started: false, preloadedCount: 0 };

      // Resume AudioContext immediately inside the user's Play gesture before awaiting network loads
      try {
        const ac = this._getAudioContextSafe();
        if (ac && ac.state === 'suspended') {
          await ac.resume();
        }
      } catch { /* ignore */ }

      // Ensure all needed samples are fetched & decoded BEFORE bar 0 (or current bar) is scheduled
      const preloadRes = await this.preloadSongSamples({
        startBar: Math.floor(this.getSongCycle()),
        horizonBars,
        reportStatus: true,
        runBackgroundScan: true,
      });
      if (token !== this._startToken) return { started: false, preloadedCount: preloadRes.loadedCount };

      if (this.scheduler) {
        if (!this.scheduler.pattern && this.masterPattern) {
          await this.scheduler.setPattern(this.masterPattern, false);
        }
        this._applyCpsToScheduler(this.cpm / 60);
        if (!this.scheduler.started) {
          await this.scheduler.start();
        }
        this.playing = true;
      } else if (this.masterPattern && typeof this.masterPattern.play === 'function') {
        this.masterPattern.play();
        this.playing = true;
      }

      if (preloadRes.loadedCount > 0) {
        this.callbacks.onStatus?.(`✓ ${preloadRes.loadedCount} samples loaded`, 'ok');
      }
      this.callbacks.onPlayState?.(true);
      return { started: true, preloadedCount: preloadRes.loadedCount };
    } finally {
      if (token === this._startToken) {
        this.starting = false;
        this.callbacks.onLoadingState?.(false);
      }
    }
  }

  stop() {
    this._startToken++;
    this.starting = false;
    this.callbacks.onLoadingState?.(false);
    if (this.scheduler) {
      this.scheduler.stop();
    } else if (typeof window.hush === 'function') {
      window.hush();
    }
    this.playing = false;
    // Reset raw anchor cleanly while preserving jump target at bar 0 or loopStart
    this.clock.cycleOffset = this.clock.loopEnabled ? this.clock.loopStart : 0;
    this.clock.loopAnchor = 0;
    this.callbacks.onPlayState?.(false);
  }

  pause() {
    this._startToken++;
    this.starting = false;
    this.callbacks.onLoadingState?.(false);
    const currentSong = this.getSongCycle();
    if (this.scheduler) {
      this.scheduler.pause();
    } else if (typeof window.hush === 'function') {
      window.hush();
    }
    this.playing = false;
    // Preserve current song bar position if resumed
    const rawNow = this.getRawCycle();
    this.clock.cycleOffset = q64(currentSong - rawNow);
    this.callbacks.onPlayState?.(false);
  }

  getRawCycle() {
    if (this.scheduler && this.scheduler.started) {
      return Math.max(0, Number(this.scheduler.now() || 0));
    }
    return 0;
  }

  getSongCycle() {
    if (!this.playing) {
      return this.clock.loopEnabled ? this.clock.loopStart : Math.max(0, this.clock.cycleOffset);
    }
    return rawToSongCycle(this.getRawCycle(), this.clock);
  }

  jumpToBar(targetBar) {
    const bar = Math.max(0, Number(targetBar) || 0);
    const rawNow = this.getRawCycle();
    if (this.clock.loopEnabled && this.clock.loopEnd > this.clock.loopStart) {
      if (bar >= this.clock.loopStart && bar < this.clock.loopEnd) {
        this.clock.loopAnchor = q64(rawNow - (bar - this.clock.loopStart));
      } else {
        // Jumping outside loop turns loop off so the user hears the bar they clicked
        this.clock.loopEnabled = false;
        this.clock.cycleOffset = q64(bar - rawNow);
      }
    } else {
      this.clock.cycleOffset = q64(bar - rawNow);
    }
  }

  setLoop(enabled, startBar, endBar) {
    const rawNow = this.getRawCycle();
    const songNow = this.getSongCycle();
    const s = Math.max(0, Math.floor(Number(startBar) || 0));
    const e = Math.max(s + 1, Math.floor(Number(endBar) || s + 8));

    this.clock.loopStart = s;
    this.clock.loopEnd = e;

    if (enabled) {
      this.clock.loopEnabled = true;
      if (songNow >= s && songNow < e) {
        // Seamless: stay in phase inside the loop
        this.clock.loopAnchor = q64(rawNow - (songNow - s));
      } else {
        // Jump cleanly to loop start
        this.clock.loopAnchor = q64(rawNow);
      }
    } else {
      this.clock.loopEnabled = false;
      this.clock.cycleOffset = q64(songNow - rawNow);
    }
  }

  setCpm(newCpm, fromUser = true) {
    const clamped = Math.max(4, Math.min(240, Number(newCpm) || 30));
    this.cpm = clamped;
    if (fromUser) this.bpmLockedByUser = true;
    this._applyCpsToScheduler(this.cpm / 60);
  }

  rollSeed() {
    this.currentSeed = Math.floor(Math.random() * 99999) + 1;
    return this.currentSeed;
  }

  // ---------- Instant & Deep Arrangement Analyzers ----------

  /**
   * Ultra-fast (<50ms total) arrangement activity map using each voice's compiled
   * mask pattern directly, avoiding heavy multi-second synth/LFO queries while playing.
   */
  analyzeArrangementFast(bars, fallbackEstimator) {
    const perVoice = new Map();
    const reifyFn = window.reify || window.strudel?.reify;
    const miniFn = window.mini || window.strudel?.mini;

    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      let barData = null;

      // 1. If the voice has a compiled `.mask(...)`, querying ONLY the mask takes <0.5ms!
      if (v.maskPattern != null) {
        try {
          const mp =
            typeof v.maskPattern?.queryArc === 'function'
              ? v.maskPattern
              : typeof v.maskPattern === 'string' && typeof miniFn === 'function'
                ? miniFn(v.maskPattern)
                : typeof reifyFn === 'function'
                  ? reifyFn(v.maskPattern)
                  : null;
          if (mp && typeof mp.queryArc === 'function') {
            barData = new Array(bars);
            for (let b = 0; b < bars; b++) {
              const hs = mp.queryArc(b, b + 1).filter((h) => h.whole);
              let activeDur = 0;
              for (const h of hs) {
                const val = h.value;
                const truthy = val !== 0 && val !== '0' && val !== false && val !== '~' && val != null;
                if (truthy) {
                  activeDur += Number(h.part.end.valueOf()) - Number(h.part.begin.valueOf());
                }
              }
              const level = Math.min(1, activeDur);
              barData[b] = { count: level > 0 ? Math.max(1, Math.round(level * 4)) : 0, level, changed: null };
            }
          }
        } catch {
          barData = null;
        }
      }

      // 2. Otherwise use the fast static estimator (which handles `.struct("<...>")` too!)
      if (!barData && typeof fallbackEstimator === 'function') {
        barData = fallbackEstimator(i, v, bars);
      }

      if (!barData) {
        barData = Array.from({ length: bars }, () => ({ count: 2, level: 0.7, changed: null }));
      }
      perVoice.set(v.name, barData);
    }

    return this._summarizeArrangement(bars, perVoice, false);
  }

  /**
   * Deep per-bar novelty & event-density scan.
   * Queries 1 bar at a time with yields so audio playback stays smooth.
   */
  async analyzeArrangementDeep(bars, onProgress, existingPerVoice = null) {
    const runId = ++this._analysisRunId;
    const voices = this.voices.slice();
    const perVoice = new Map();

    for (let vi = 0; vi < voices.length; vi++) {
      if (runId !== this._analysisRunId) return null;
      const v = voices[vi];
      const existing = existingPerVoice?.get(v.name);
      const barData = new Array(bars);
      let prevSig = '';

      for (let b = 0; b < bars; b++) {
        if (runId !== this._analysisRunId) return null;

        // Skip bars already known to be masked silent!
        if (existing && existing[b] && existing[b].count === 0 && v.maskPattern != null) {
          barData[b] = { count: 0, level: 0, sig: '', changed: false };
          prevSig = '';
          continue;
        }

        const t0 = performance.now();
        let haps = [];
        try {
          haps = v.pattern.queryArc(b, b + 1).filter((h) => h.whole && h.hasOnset());
        } catch {
          haps = [];
        }
        const count = haps.length;
        if (count === 0) {
          barData[b] = { count: 0, level: 0, sig: '', changed: false };
          prevSig = '';
        } else {
          const parts = [];
          const limit = Math.min(count, 24);
          for (let i = 0; i < limit; i++) {
            const h = haps[i];
            const pos = Math.round((Number(h.whole.begin.valueOf()) - b) * 16);
            const val = h.value || {};
            const s = val.s ?? val.sound ?? '';
            const n = val.note ?? val.n ?? '';
            const lpfVal = val.cutoff ?? val.lpf;
            const lpf = typeof lpfVal === 'number' ? Math.round(lpfVal / 150) : '';
            parts.push(`${pos}:${s}:${n}:${lpf}`);
          }
          const sig = parts.join('|');
          const changed = b === 0 ? true : sig !== prevSig;
          barData[b] = { count, level: Math.min(1, Math.sqrt(count / 8)), sig, changed };
          prevSig = sig;
        }

        // Yield frequently so the audio clock never starves
        const elapsed = performance.now() - t0;
        if (elapsed > 10 || b % 8 === 7) {
          await new Promise((r) => setTimeout(r, elapsed > 25 ? 36 : 12));
        }
      }

      if (runId !== this._analysisRunId) return null;
      perVoice.set(v.name, barData);
      onProgress?.({ voiceName: v.name, data: barData, done: vi + 1, total: voices.length });
    }

    if (runId !== this._analysisRunId) return null;
    return this._summarizeArrangement(bars, perVoice, true);
  }

  _summarizeArrangement(bars, perVoice, hasNovelty) {
    const voices = this.voices;
    const songBars = new Array(bars);
    let longestFlat = { length: 0, startBar: 0 };
    let curFlatLen = 0;
    let curFlatStart = 0;
    let totalNovelty = 0;
    let activeBarCount = 0;

    for (let b = 0; b < bars; b++) {
      let activeVoices = 0;
      let changedVoices = 0;
      let totalEvents = 0;

      for (const v of voices) {
        const ov = this.getOverride(v.name);
        if (ov.muted) continue;
        const cell = perVoice.get(v.name)?.[b];
        if (cell && cell.count > 0) {
          activeVoices++;
          totalEvents += cell.count;
          if (cell.changed) changedVoices++;
        }
      }

      const novelty = activeVoices > 0 ? changedVoices / activeVoices : 0;
      if (activeVoices > 0) {
        totalNovelty += novelty;
        activeBarCount++;
      }

      if (hasNovelty && b > 0 && activeVoices > 0 && changedVoices === 0) {
        if (curFlatLen === 0) curFlatStart = b;
        curFlatLen++;
        if (curFlatLen > longestFlat.length) {
          longestFlat = { length: curFlatLen, startBar: curFlatStart };
        }
      } else {
        curFlatLen = 0;
      }

      songBars[b] = { activeVoices, changedVoices, totalEvents, novelty };
    }

    return {
      bars,
      perVoice,
      songBars,
      hasNovelty,
      avgNovelty: activeBarCount > 0 ? totalNovelty / activeBarCount : 0,
      longestFlat,
    };
  }

  // ---------- Sample Catalog & Instant One-Shot Auditioning ----------

  /**
   * Fetch and index all available drum machine banks, Dirt-Samples, VCSL, repo samples,
   * synths, and GM soundfonts. Cached across calls.
   */
  async loadSampleCatalog(force = false) {
    if (this._catalog && !force) return this._catalog;
    if (this._catalogPromise && !force) return this._catalogPromise;

    const fetchJson = async (url) => {
      try {
        const res = await fetch(url);
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    };

    this._catalogPromise = (async () => {
      const [drumMachines, fullDirt, coreDirt, repoSamples, vcsl] = await Promise.all([
        fetchJson(`${DOUGH_SAMPLES_BASE}tidal-drum-machines.json`),
        fetchJson(FULL_DIRT_SAMPLES_URL),
        fetchJson(`${DOUGH_SAMPLES_BASE}Dirt-Samples.json`),
        fetchJson('./strudel.json'),
        fetchJson(`${DOUGH_SAMPLES_BASE}vcsl.json`),
      ]);
      const dirtSamples = { ...(coreDirt || {}), ...(fullDirt || {}) };

      let soundMapKeys = [];
      try {
        const sm = window.soundMap || window.strudel?.soundMap;
        const mapVal = typeof sm?.get === 'function' ? sm.get() : sm;
        if (mapVal && typeof mapVal === 'object') {
          soundMapKeys = Object.keys(mapVal);
        }
      } catch { /* ignore */ }

      this._catalog = parseSampleCatalogFromManifests({
        drumMachines,
        dirtSamples,
        repoSamples,
        vcsl,
        soundMapKeys,
      });
      return this._catalog;
    })();

    return this._catalogPromise;
  }

  /**
   * Extract representative FX parameters from a voice (compiled pattern if available,
   * otherwise static hints) so samples can be auditioned through the voice's FX chain.
   */
  getVoiceFxSnapshot(voiceName, parsedVoiceHints = null) {
    const FX_KEYS = [
      'speed', 'cutoff', 'lpf', 'resonance', 'lpq', 'hcutoff', 'hpf', 'hresonance', 'hpq',
      'bandf', 'bpf', 'bandq', 'bpq', 'shape', 'distort', 'crush', 'coarse',
      'room', 'size', 'delay', 'delaytime', 'delayfeedback',
      'attack', 'decay', 'sustain', 'release', 'gain', 'postgain', 'pan', 'fm', 'fmh',
    ];
    const fx = {};

    const liveVoice = this.voices.find((v) => v.name === voiceName);
    if (liveVoice) {
      const pat = liveVoice.unmaskedPattern || liveVoice.pattern;
      if (pat && typeof pat.queryArc === 'function') {
        // Search up to 64 bars (quick steps) for a representative onset hap
        let found = null;
        for (let b = 0; b < 64 && !found; b++) {
          try {
            const haps = pat.queryArc(b, b + 1).filter((h) => h.whole && h.hasOnset());
            if (haps.length) found = haps[0].value;
          } catch {
            break;
          }
        }
        if (found && typeof found === 'object') {
          for (const k of FX_KEYS) {
            if (found[k] !== undefined) fx[k] = found[k];
          }
        }
      }
    }

    // Fallback to static hints if the pattern wasn't compiled yet
    if (Object.keys(fx).length === 0 && parsedVoiceHints) {
      if (parsedVoiceHints.speed != null) fx.speed = parsedVoiceHints.speed;
      if (parsedVoiceHints.lpf != null) fx.cutoff = parsedVoiceHints.lpf;
      if (parsedVoiceHints.hpf != null) fx.hcutoff = parsedVoiceHints.hpf;
      if (parsedVoiceHints.room != null) fx.room = parsedVoiceHints.room;
      if (parsedVoiceHints.size != null) fx.size = parsedVoiceHints.size;
      if (parsedVoiceHints.delay != null) fx.delay = parsedVoiceHints.delay;
      if (parsedVoiceHints.shape != null) fx.shape = parsedVoiceHints.shape;
      if (parsedVoiceHints.crush != null) fx.crush = parsedVoiceHints.crush;
      if (parsedVoiceHints.gain != null) fx.gain = parsedVoiceHints.gain;
    }

    // Also layer current live mixer overrides for this voice (excluding sound/bank/n)
    const ov = this.overrides.get(voiceName);
    if (ov) {
      if (ov.lpf != null) { fx.cutoff = ov.lpf; delete fx.lpf; }
      if (ov.hpf != null) { fx.hcutoff = ov.hpf; delete fx.hpf; }
      if (ov.room != null) fx.room = ov.room;
      if (ov.delay != null) fx.delay = ov.delay;
      if (Math.abs((ov.gainMul ?? 1) - 1) > 0.005) {
        const base = typeof fx.gain === 'number' ? fx.gain : 0.8;
        fx.gain = Math.max(0.05, base * ov.gainMul);
      }
    }

    return fx;
  }

  /**
   * Trigger an immediate one-shot preview of any sample, drum bank sound, synth, or GM instrument
   * without interrupting or modifying the playing track.
   */
  async auditionSound(
    { s, bank = '', n = null, note = null },
    { voiceName = null, useVoiceFx = false, parsedVoiceHints = null, duration = null } = {},
  ) {
    if (!s) return;
    await this.boot();

    // If auditioning a GM instrument, ensure soundfonts have finished registering
    if (String(s).startsWith('gm_') && this._soundfontsPromise) {
      await this._soundfontsPromise;
    }

    const strudelNs = window.strudel || {};
    const getAC = window.getAudioContext || strudelNs.getAudioContext;
    const ac = (typeof getAC === 'function' ? getAC() : null) || this.audioContext;
    if (ac && ac.state === 'suspended') {
      await ac.resume().catch(() => {});
    }

    const isSynthOrGM = /^(sine|triangle|sawtooth|square|supersaw|pulse|pink|white|brown|crackle|piano|gm_)/.test(s);
    const val = {};

    if (useVoiceFx && voiceName) {
      Object.assign(val, this.getVoiceFxSnapshot(voiceName, parsedVoiceHints));
    }

    val.s = s;
    delete val.sound;
    if (bank && bank !== '__none__') {
      val.bank = bank;
    } else {
      delete val.bank;
    }
    if (n != null && Number.isFinite(Number(n))) {
      val.n = Number(n);
    } else {
      delete val.n;
    }
    if (note) {
      val.note = note;
    } else if (isSynthOrGM && !/^(pink|white|brown|crackle)$/.test(s)) {
      val.note = 'd3';
    }

    if (val.gain === undefined) {
      val.gain = isSynthOrGM ? 0.55 : 0.85;
    } else {
      val.gain = Math.min(1.4, Math.max(0.15, Number(val.gain) || 0.8));
    }

    const dur = duration ?? (isSynthOrGM ? 0.55 : 1.0);
    const cps = (this.cpm || 30) / 60;

    const superdoughFn = window.superdough || strudelNs.superdough;
    const webaudioOut = window.webaudioOutput || strudelNs.webaudioOutput;
    const pureFn = window.pure || strudelNs.pure;

    if (typeof superdoughFn !== 'function' && typeof webaudioOut !== 'function') {
      throw new Error('Superdough audio output is not available yet.');
    }

    // Trigger with a fresh copy of `val` (superdough mutates `val.s = `${bank}_${s}`` in-place!)
    const triggerAt = async (targetTime) => {
      const payload = { ...val };
      if (typeof superdoughFn === 'function') {
        await superdoughFn(payload, targetTime, dur, cps);
      } else if (typeof webaudioOut === 'function' && typeof pureFn === 'function') {
        const hap = pureFn(payload).queryArc(0, 1)[0];
        if (hap) {
          // @strudel/web@1.4.0 signature: webaudioOutput(hap, targetTime, cps)
          await webaudioOut(hap, targetTime, cps);
        }
      }
    };

    const now0 = ac ? ac.currentTime : 0;
    const t0 = now0 + 0.05;
    await triggerAt(t0);

    // If the sample wasn't cached yet, superdough fetches & decodes it over HTTP and then skips
    // playback because `ac.currentTime > t0`. Retry immediately now that the buffer is cached!
    if (ac && ac.currentTime > t0) {
      await triggerAt(ac.currentTime + 0.03);
    }
  }
}
