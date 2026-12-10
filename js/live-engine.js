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

  // Sound / Instrument swap
  if (voiceOv.sound) {
    const prevS = v.s;
    v.s = voiceOv.sound;
    delete v.sound;
    // If swapping to a pure synth or GM instrument, drop bank/sample-index that might break it
    const isSynthOrGM =
      /^(sine|triangle|sawtooth|square|supersaw|pulse|pink|white|brown|piano|gm_|zzfx)/.test(voiceOv.sound);
    if (isSynthOrGM && prevS !== voiceOv.sound) {
      delete v.bank;
      delete v.n;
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
        const ds = 'https://raw.githubusercontent.com/felixroos/dough-samples/main/';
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
          tasks.push(Promise.resolve(regSf()).catch(() => {}));
        } else {
          // Load GM soundfonts in background for gm_* tracks without blocking playback
          import('https://esm.sh/@strudel/soundfonts@1.4.0')
            .then((mod) => mod?.registerSoundfonts?.())
            .catch(() => {});
        }
        if (typeof loadSamples === 'function') {
          tasks.push(
            loadSamples(`${ds}tidal-drum-machines.json`).catch(() => {}),
            loadSamples(`${ds}Dirt-Samples.json`).catch(() => {}),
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
  async evaluateCode(code, parsed, { autostart = false, preserveOverrides = true } = {}) {
    await this.boot();
    const t0 = performance.now();

    const cap = {
      voices: [],
      parsedVoices: parsed?.voices || [],
      detectedCpm: null,
      allTransforms: [],
      eachTransform: null,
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
        const transpiled = this.transpiler(code, { addReturn: true, emitMiniLocations: false, emitWidgets: false });
        this._installEvalHooks();
        try {
          const fn = new Function(`"use strict"; return (async () => {\n${transpiled.output}\n})();`);
          returnedPattern = await fn();
        } finally {
          this._restoreEvalHooks();
        }
        this._finalizeCapture(cap, returnedPattern);
        await this._ensureMasterPatternScheduled(autostart);
      } else if (this.repl && typeof this.repl.evaluate === 'function') {
        // Fallback path via repl.evaluate + beforeEval/editPattern hooks
        await this.repl.evaluate(code, autostart);
        if (cap.error) throw cap.error;
        if (!cap.hookCommitted) {
          throw new Error('Could not intercept Strudel voices (transpiler unavailable).');
        }
      } else {
        throw new Error('No Strudel transpiler or REPL evaluator available.');
      }

      if (autostart) {
        await this.start();
      }

      const elapsedMs = Math.round(performance.now() - t0);
      return {
        ok: true,
        voices: this.voices,
        cpm: this.cpm,
        elapsedMs,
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

  async start() {
    await this.boot();
    // Resume AudioContext if suspended
    try {
      const getAC = window.getAudioContext || window.strudel?.getAudioContext;
      const ac = this.audioContext || (typeof getAC === 'function' ? getAC() : null);
      if (ac && ac.state === 'suspended') {
        await ac.resume();
      }
    } catch { /* ignore */ }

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
    this.callbacks.onPlayState?.(true);
  }

  stop() {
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
}
