/**
 * Lightweight CodeMirror 6 editor wrapper tailored for Strudel live-coding:
 * - Custom studio dark syntax highlighting (mini-notation strings pop in warm gold)
 * - Context-aware Strudel autocomplete (methods, synths, GM instruments, drum banks,
 *   scales, repo samples, continuous signals, and current-file const/let symbols)
 * - Ctrl+Enter live hot-swap, Ctrl+/ comment toggle, bracket matching
 * - Alt+Drag number scrubbing directly inside the editor
 * - Automatic plain-<textarea> fallback if CDN is unreachable
 */

let cmPromise = null;
let repoSampleNames = [
  'sklavenmacht', 'zaz', 'brazil', 'botanik', 'darkstar',
  'googoosh', 'mutante', 'reefer', 'russian', 'sstroopers', 'swing', 'zombi',
];

export function setRepoSampleNames(names) {
  if (Array.isArray(names) && names.length) {
    repoSampleNames = [...new Set(names)];
  }
}

async function loadCodeMirror() {
  if (!cmPromise) {
    cmPromise = (async () => {
      const depsState = '?deps=@codemirror/state@6.5.2';
      const depsView = '?deps=@codemirror/state@6.5.2,@codemirror/view@6.36.5';
      const depsLang = '?deps=@codemirror/state@6.5.2,@codemirror/view@6.36.5,@codemirror/language@6.11.0';
      const depsAll = '?deps=@codemirror/state@6.5.2,@codemirror/view@6.36.5,@codemirror/language@6.11.0,@codemirror/autocomplete@6.18.6';

      const [stateMod, viewMod, cmdMod, langMod, acMod, jsMod, hlMod] = await Promise.all([
        import('https://esm.sh/@codemirror/state@6.5.2'),
        import(`https://esm.sh/@codemirror/view@6.36.5${depsState}`),
        import(`https://esm.sh/@codemirror/commands@6.8.1${depsLang}`),
        import(`https://esm.sh/@codemirror/language@6.11.0${depsView}`),
        import(`https://esm.sh/@codemirror/autocomplete@6.18.6${depsLang}`),
        import(`https://esm.sh/@codemirror/lang-javascript@6.2.3${depsAll}`),
        import('https://esm.sh/@lezer/highlight@1.2.1'),
      ]);

      return { stateMod, viewMod, cmdMod, langMod, acMod, jsMod, hlMod };
    })().catch((err) => {
      console.warn('CodeMirror 6 failed to load, using textarea fallback:', err);
      cmPromise = null;
      return null;
    });
  }
  return cmPromise;
}

// ---------- Strudel Autocomplete Dictionaries ----------

const STRUDEL_METHODS = [
  // Sound & synthesis
  { label: 's', type: 'method', detail: '(sound)', info: 'Select synth or sample bank' },
  { label: 'sound', type: 'method', detail: '(sound)', info: 'Select synth or sample bank' },
  { label: 'bank', type: 'method', detail: '("RolandTR909")', info: 'Select drum machine bank' },
  { label: 'note', type: 'method', detail: '("c3 e3 g3")', info: 'Set note pitch pattern' },
  { label: 'n', type: 'method', detail: '("0 2 4")', info: 'Sample index or scale degree' },
  { label: 'scale', type: 'method', detail: '("D3:minor")', info: 'Map scale degrees to notes' },
  { label: 'transpose', type: 'method', detail: '(semitones)', info: 'Transpose pitch in semitones' },
  { label: 'fm', type: 'method', detail: '(depth)', info: 'FM synthesis modulation depth' },
  { label: 'fmh', type: 'method', detail: '(ratio)', info: 'FM harmonicity ratio' },
  { label: 'speed', type: 'method', detail: '(rate)', info: 'Sample playback speed / pitch' },
  { label: 'begin', type: 'method', detail: '(0..1)', info: 'Sample start position' },
  { label: 'end', type: 'method', detail: '(0..1)', info: 'Sample end position' },
  { label: 'cut', type: 'method', detail: '(group)', info: 'Choke/cut group for overlapping voices' },
  { label: 'clip', type: 'method', detail: '(factor)', info: 'Scale event duration' },
  { label: 'splice', type: 'method', detail: '(n, pat)', info: 'Slice sample into n parts and resequence' },

  // Filters & tone
  { label: 'lpf', type: 'method', detail: '(hz)', info: 'Low-pass filter cutoff frequency' },
  { label: 'lpq', type: 'method', detail: '(q)', info: 'Low-pass filter resonance (Q)' },
  { label: 'lpenv', type: 'method', detail: '(depth)', info: 'Low-pass filter envelope depth' },
  { label: 'lpd', type: 'method', detail: '(sec)', info: 'Low-pass filter envelope decay' },
  { label: 'hpf', type: 'method', detail: '(hz)', info: 'High-pass filter cutoff frequency' },
  { label: 'hpq', type: 'method', detail: '(q)', info: 'High-pass filter resonance (Q)' },
  { label: 'bpf', type: 'method', detail: '(hz)', info: 'Band-pass filter center frequency' },
  { label: 'bpq', type: 'method', detail: '(q)', info: 'Band-pass filter resonance (Q)' },
  { label: 'vowel', type: 'method', detail: '("a e i o u")', info: 'Formant vowel filter' },

  // Envelope & dynamics
  { label: 'gain', type: 'method', detail: '(0..1.5)', info: 'Voice volume / amplitude' },
  { label: 'postgain', type: 'method', detail: '(mul)', info: 'Post-FX gain multiplier' },
  { label: 'attack', type: 'method', detail: '(sec)', info: 'Amplitude envelope attack time' },
  { label: 'decay', type: 'method', detail: '(sec)', info: 'Amplitude envelope decay time' },
  { label: 'sustain', type: 'method', detail: '(0..1)', info: 'Amplitude envelope sustain level' },
  { label: 'release', type: 'method', detail: '(sec)', info: 'Amplitude envelope release time' },
  { label: 'pan', type: 'method', detail: '(0..1)', info: 'Stereo pan (0=left, 0.5=center, 1=right)' },

  // Space & grit FX
  { label: 'room', type: 'method', detail: '(0..1)', info: 'Reverb wet send level' },
  { label: 'size', type: 'method', detail: '(0..1)', info: 'Reverb room size' },
  { label: 'delay', type: 'method', detail: '(0..1)', info: 'Delay wet send level' },
  { label: 'delaytime', type: 'method', detail: '(sec)', info: 'Delay time in seconds' },
  { label: 'delayfeedback', type: 'method', detail: '(0..0.9)', info: 'Delay feedback amount' },
  { label: 'shape', type: 'method', detail: '(0..1)', info: 'Waveshaper saturation / grit' },
  { label: 'distort', type: 'method', detail: '(amt)', info: 'Distortion drive' },
  { label: 'crush', type: 'method', detail: '(bits)', info: 'Bitcrusher bit depth (e.g. 4–8)' },
  { label: 'coarse', type: 'method', detail: '(n)', info: 'Sample-rate reduction factor' },
  { label: 'phaser', type: 'method', detail: '(rate)', info: 'Phaser effect rate' },
  { label: 'orbit', type: 'method', detail: '(n)', info: 'Audio FX bus orbit number' },

  // Arrangement, rhythm & generative evolution
  { label: 'mask', type: 'method', detail: '("<1@16 0@8>")', info: 'Gate voice on/off across bars' },
  { label: 'struct', type: 'method', detail: '("x ~ x ~")', info: 'Apply rhythmic trigger structure' },
  { label: 'euclid', type: 'method', detail: '(pulses, steps)', info: 'Euclidean rhythm distribution' },
  { label: 'slow', type: 'method', detail: '(factor)', info: 'Stretch pattern over N cycles' },
  { label: 'fast', type: 'method', detail: '(factor)', info: 'Speed up pattern by N×' },
  { label: 'early', type: 'method', detail: '(cycles)', info: 'Shift pattern earlier (great for decorrelating pools)' },
  { label: 'late', type: 'method', detail: '(cycles)', info: 'Shift pattern later in time' },
  { label: 'rev', type: 'method', detail: '()', info: 'Reverse pattern each cycle' },
  { label: 'jux', type: 'method', detail: '(fn)', info: 'Apply transform to right stereo channel only' },
  { label: 'off', type: 'method', detail: '(time, fn)', info: 'Layer time-shifted transformed copy' },
  { label: 'superimpose', type: 'method', detail: '(fn)', info: 'Layer transformed copy on top' },
  { label: 'sometimes', type: 'method', detail: '(fn)', info: 'Apply transform 50% of the time' },
  { label: 'sometimesBy', type: 'method', detail: '(prob, fn)', info: 'Apply transform with probability 0..1' },
  { label: 'often', type: 'method', detail: '(fn)', info: 'Apply transform 75% of the time' },
  { label: 'rarely', type: 'method', detail: '(fn)', info: 'Apply transform 25% of the time' },
  { label: 'every', type: 'method', detail: '(n, fn)', info: 'Apply transform every N cycles' },
  { label: 'degrade', type: 'method', detail: '()', info: 'Randomly drop 50% of events' },
  { label: 'degradeBy', type: 'method', detail: '(prob)', info: 'Randomly drop events with probability' },
  { label: 'add', type: 'method', detail: '(pat)', info: 'Add values/degrees to pattern' },
  { label: 'sub', type: 'method', detail: '(pat)', info: 'Subtract values from pattern' },
  { label: 'mul', type: 'method', detail: '(pat)', info: 'Multiply pattern values' },
  { label: 'range', type: 'method', detail: '(min, max)', info: 'Map continuous signal (0..1) to [min, max]' },
  { label: 'segment', type: 'method', detail: '(n)', info: 'Sample continuous signal n times per cycle' },
  { label: 'inhabit', type: 'method', detail: '(dict)', info: 'Replace tokens with patterns from dictionary' },
  { label: 'pick', type: 'method', detail: '(dict)', info: 'Select from pattern dictionary' },
  { label: 'seed', type: 'method', detail: '(n)', info: 'Deterministic random seed for this voice' },
];

const STRUDEL_GLOBALS = [
  { label: 's', type: 'function', detail: '("bd sd")', info: 'Play sample or synth pattern' },
  { label: 'sound', type: 'function', detail: '("bd sd")', info: 'Play sample or synth pattern' },
  { label: 'note', type: 'function', detail: '("c3 e3 g3")', info: 'Create note pattern' },
  { label: 'n', type: 'function', detail: '("0 2 4 7")', info: 'Create number / scale-degree pattern' },
  { label: 'stack', type: 'function', detail: '(p1, p2, ...)', info: 'Play patterns simultaneously' },
  { label: 'cat', type: 'function', detail: '(p1, p2, ...)', info: 'Alternate patterns one per cycle' },
  { label: 'seq', type: 'function', detail: '(p1, p2, ...)', info: 'Play patterns in sequence within one cycle' },
  { label: 'arrange', type: 'function', detail: '([bars, pat], ...)', info: 'Multi-section song arrangement' },
  { label: 'setcpm', type: 'function', detail: '(bpm / 4)', info: 'Set tempo in cycles per minute' },
  { label: 'setcps', type: 'function', detail: '(cps)', info: 'Set tempo in cycles per second' },
  { label: 'samples', type: 'function', detail: '("github:...")', info: 'Load sample library' },
  { label: 'sine', type: 'variable', detail: 'signal', info: 'Smooth sine wave LFO (0..1)' },
  { label: 'cosine', type: 'variable', detail: 'signal', info: 'Cosine wave LFO (0..1)' },
  { label: 'saw', type: 'variable', detail: 'signal', info: 'Sawtooth ramp LFO (0..1)' },
  { label: 'tri', type: 'variable', detail: 'signal', info: 'Triangle wave LFO (0..1)' },
  { label: 'square', type: 'variable', detail: 'signal', info: 'Square wave LFO (0 or 1)' },
  { label: 'perlin', type: 'variable', detail: 'signal', info: 'Smooth organic Perlin noise LFO (0..1)' },
  { label: 'rand', type: 'variable', detail: 'signal', info: 'Random signal (0..1)' },
  { label: 'irand', type: 'function', detail: '(n)', info: 'Random integer 0..n-1' },
  { label: 'choose', type: 'function', detail: '(a, b, ...)', info: 'Choose randomly each event' },
  { label: 'wchoose', type: 'function', detail: '([a, w], ...)', info: 'Weighted random choice' },
  { label: 'silence', type: 'variable', detail: 'pattern', info: 'Empty silent pattern' },
  { label: 'slider', type: 'function', detail: '(val, min, max, step)', info: 'Interactive slider value' },
  { label: 'all', type: 'function', detail: '(x => ...)', info: 'Transform all active voices together' },
  { label: 'each', type: 'function', detail: '(x => ...)', info: 'Transform each voice individually' },
];

const SOUND_COMPLETIONS = [
  // Synths
  ...['supersaw', 'sawtooth', 'square', 'triangle', 'sine', 'pulse', 'piano', 'pink', 'white', 'brown', 'crackle'].map((s) => ({
    label: s, type: 'constant', detail: 'synth',
  })),
  // Drums
  ...['bd', 'sd', 'cp', 'hh', 'oh', 'cr', 'rd', 'rim', 'lt', 'mt', 'ht', 'cb', 'perc', 'misc'].map((s) => ({
    label: s, type: 'constant', detail: 'drum',
  })),
  // Popular GM Soundfonts
  ...[
    'gm_synth_bass_1', 'gm_synth_bass_2', 'gm_lead_1_square', 'gm_lead_2_sawtooth',
    'gm_synth_brass_1', 'gm_synth_brass_2', 'gm_synth_strings_1', 'gm_pad_poly',
    'gm_pad_sweep', 'gm_pad_warm', 'gm_drawbar_organ', 'gm_electric_piano_1',
    'gm_marimba', 'gm_violin', 'gm_dulcimer', 'gm_acoustic_bass', 'gm_choir_aahs',
  ].map((s) => ({ label: s, type: 'constant', detail: 'GM soundfont' })),
];

const BANK_COMPLETIONS = [
  'RolandTR909', 'RolandTR808', 'RolandTR707', 'RolandTR606', 'RolandTR505',
  'LinnDrum', 'AkaiMPC60', 'AkaiLinn', 'BossDR110', 'BossDR220',
  'KorgDDM110', 'OberheimDMX', 'EmuSP12', 'ViscoSpaceDrum', 'alesissr16',
].map((b) => ({ label: b, type: 'constant', detail: 'drum bank' }));

const SCALE_COMPLETIONS = [
  'D2:minor', 'D3:minor', 'D4:minor', 'C3:minor', 'C3:major', 'A3:minor',
  'D3:dorian', 'D3:phrygian', 'E3:phrygian', 'C3:pentatonic', 'D3:minor:pentatonic',
  'F3:harmonic:minor', 'G3:minor', 'A2:minor', 'C3:pelog',
].map((sc) => ({ label: sc, type: 'constant', detail: 'scale' }));

function makeStrudelCompletionSource(getFileSymbols) {
  return (context) => {
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, context.pos - line.from);

    // 1. Inside .bank("...")
    const bankMatch = before.match(/\.bank\s*\(\s*["'`](\w*)$/);
    if (bankMatch) {
      return {
        from: context.pos - bankMatch[1].length,
        options: BANK_COMPLETIONS,
      };
    }

    // 2. Inside .scale("...")
    const scaleMatch = before.match(/\.scale\s*\(\s*["'`]([\w#:]*)$/);
    if (scaleMatch) {
      return {
        from: context.pos - scaleMatch[1].length,
        options: SCALE_COMPLETIONS,
      };
    }

    // 3. Inside .s("...") / .sound("...") / s("...") / sound("...")
    const soundMatch = before.match(/(?:\.|^|[\s(])(?:s|sound)\s*\(\s*["'`][^"'`]*?(\w*)$/);
    if (soundMatch) {
      const repoOpts = repoSampleNames.map((n) => ({ label: n, type: 'constant', detail: 'repo sample' }));
      return {
        from: context.pos - soundMatch[1].length,
        options: [...repoOpts, ...SOUND_COMPLETIONS],
      };
    }

    // 4. After a dot `.method`
    const dotMatch = before.match(/\.(\w*)$/);
    if (dotMatch) {
      return {
        from: context.pos - dotMatch[1].length,
        options: STRUDEL_METHODS,
      };
    }

    // 5. Bare word: Strudel globals + current file const/let definitions
    const word = context.matchBefore(/[a-zA-Z_$][\w$]*/);
    if (!word && !context.explicit) return null;
    if (word && word.from === word.to && !context.explicit) return null;

    const fileSyms = (getFileSymbols?.() || []).map((name) => ({
      label: name,
      type: 'variable',
      detail: 'song var',
    }));
    return {
      from: word ? word.from : context.pos,
      options: [...fileSyms, ...STRUDEL_GLOBALS],
    };
  };
}

// ---------- Quick Variation / FX Snippets ----------

export const QUICK_SNIPPETS = [
  { label: '+ Filter LFO', code: '\n  .lpf(sine.slow(16).range(450, 2800)).lpq(3.5)', title: 'Insert slow evolving low-pass filter sweep' },
  { label: '+ Pan Drift', code: '\n  .pan(perlin.slow(9).range(.2, .8))', title: 'Insert organic Perlin stereo panorama drift' },
  { label: '+ Variation', code: '\n  .sometimesBy(.15, x => x.add(7))', title: 'Insert subtle probabilistic variation' },
  { label: '+ Delay', code: '\n  .delay(.35).delaytime(.352).delayfeedback(.42)', title: 'Insert tempo-synced stereo dub delay' },
  { label: '+ Reverb', code: '\n  .room(.48).size(.72)', title: 'Insert dark warehouse reverb' },
  { label: '+ Grit', code: '\n  .shape(.38)', title: 'Insert subtle saturation / grit' },
];

// ---------- Editor Factory ----------

/**
 * Create a Strudel-powered CodeMirror 6 editor inside `container`.
 * Returns a synchronous handle immediately (upgrades from textarea if CM6 loads async).
 */
export function createStrudelEditor(container, {
  value = '',
  startLine = 1,
  onChange,
  onApply,
  onScrubApply,
  getFileSymbols,
} = {}) {
  let currentValue = value;
  let cmView = null;
  let fallbackTa = null;
  let destroyed = false;
  let suppressChange = false;

  // Render instant fallback textarea while CM6 loads (zero perceived delay)
  fallbackTa = document.createElement('textarea');
  fallbackTa.className = 'code-textarea';
  fallbackTa.spellcheck = false;
  fallbackTa.value = value;
  fallbackTa.addEventListener('input', () => {
    currentValue = fallbackTa.value;
    if (!suppressChange) onChange?.(currentValue);
  });
  fallbackTa.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      onApply?.();
    }
  });
  container.innerHTML = '';
  container.appendChild(fallbackTa);

  const handle = {
    getValue() {
      if (cmView) return cmView.state.doc.toString();
      return fallbackTa ? fallbackTa.value : currentValue;
    },
    setValue(next) {
      if (next === this.getValue()) return;
      currentValue = next;
      if (cmView) {
        suppressChange = true;
        cmView.dispatch({
          changes: { from: 0, to: cmView.state.doc.length, insert: next },
        });
        suppressChange = false;
      } else if (fallbackTa) {
        fallbackTa.value = next;
      }
    },
    insertSnippet(snippet) {
      if (cmView) {
        const pos = cmView.state.selection.main.to;
        cmView.dispatch({
          changes: { from: pos, to: pos, insert: snippet },
          selection: { anchor: pos + snippet.length },
        });
        cmView.focus();
      } else if (fallbackTa) {
        const pos = fallbackTa.selectionEnd ?? fallbackTa.value.length;
        fallbackTa.value = fallbackTa.value.slice(0, pos) + snippet + fallbackTa.value.slice(pos);
        fallbackTa.selectionStart = fallbackTa.selectionEnd = pos + snippet.length;
        currentValue = fallbackTa.value;
        onChange?.(currentValue);
        fallbackTa.focus();
      }
    },
    focus() {
      if (cmView) cmView.focus();
      else if (fallbackTa) fallbackTa.focus();
    },
    destroy() {
      destroyed = true;
      if (cmView) {
        cmView._scrubCleanup?.();
        cmView.destroy();
        cmView = null;
      }
      if (fallbackTa) {
        fallbackTa.remove();
        fallbackTa = null;
      }
    },
  };

  // Upgrade to CodeMirror 6 asynchronously
  loadCodeMirror().then((cm) => {
    if (destroyed || !cm) return;
    const {
      stateMod: { EditorState },
      viewMod: { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection },
      cmdMod: { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment },
      langMod: { HighlightStyle, syntaxHighlighting, bracketMatching, indentOnInput },
      acMod: { autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap },
      jsMod: { javascript },
      hlMod: { tags },
    } = cm;

    const studioHighlight = HighlightStyle.define([
      { tag: tags.keyword, color: '#c4b5fd', fontWeight: '600' },
      { tag: [tags.string, tags.special(tags.string)], color: '#fcd34d' },
      { tag: tags.number, color: '#38bdf8', fontWeight: '600' },
      { tag: [tags.bool, tags.null], color: '#fb923c' },
      { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#6ee7b7' },
      { tag: tags.propertyName, color: '#93c5fd' },
      { tag: tags.variableName, color: '#e2ecf8' },
      { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },
      { tag: tags.operator, color: '#94a3b8' },
      { tag: tags.punctuation, color: '#7c8ea8' },
    ]);

    const studioTheme = EditorView.theme(
      {
        '&': {
          height: '100%',
          backgroundColor: '#090c11',
          color: '#e2ecf8',
          fontFamily: "'JetBrains Mono', 'Cascadia Code', 'Fira Code', Consolas, monospace",
          fontSize: '12.5px',
        },
        '.cm-scroller': {
          overflow: 'auto',
          lineHeight: '1.52',
          fontFamily: 'inherit',
        },
        '.cm-content': {
          padding: '6px 0',
          caretColor: '#38bdf8',
        },
        '.cm-gutters': {
          backgroundColor: '#0d1119',
          color: '#4f5f7a',
          borderRight: '1px solid #1f293b',
          minWidth: '34px',
        },
        '.cm-activeLineGutter': {
          backgroundColor: '#151d2d',
          color: '#94a3b8',
        },
        '.cm-activeLine': {
          backgroundColor: 'rgba(56, 189, 248, 0.06)',
        },
        '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
          backgroundColor: 'rgba(56, 189, 248, 0.24) !important',
        },
        '.cm-matchingBracket': {
          backgroundColor: 'rgba(56, 189, 248, 0.22)',
          outline: '1px solid rgba(56, 189, 248, 0.6)',
        },
        '.cm-tooltip': {
          backgroundColor: '#141b28',
          border: '1px solid #334155',
          borderRadius: '6px',
          boxShadow: '0 8px 24px rgba(0,0,0,0.55)',
          color: '#e2ecf8',
          fontSize: '12px',
        },
        '.cm-tooltip-autocomplete ul li': {
          padding: '3px 8px',
        },
        '.cm-tooltip-autocomplete ul li[aria-selected]': {
          backgroundColor: 'rgba(56, 189, 248, 0.22)',
          color: '#f8fafc',
        },
        '.cm-completionDetail': {
          color: '#7dd3fc',
          fontStyle: 'normal',
          marginLeft: '8px',
          opacity: '0.85',
        },
        '.cm-completionInfo': {
          backgroundColor: '#0f1622',
          color: '#cbd5e1',
          padding: '6px 10px',
          fontSize: '11.5px',
          borderLeft: '1px solid #273247',
        },
      },
      { dark: true },
    );

    // Preserve any edits typed while CM6 was loading
    const latestDoc = fallbackTa ? fallbackTa.value : currentValue;
    if (fallbackTa) {
      fallbackTa.remove();
      fallbackTa = null;
    }

    const customKeys = keymap.of([
      {
        key: 'Mod-Enter',
        run: () => {
          onApply?.();
          return true;
        },
      },
      {
        key: 'Mod-/',
        run: toggleComment,
      },
    ]);

    const cmState = EditorState.create({
      doc: latestDoc,
      extensions: [
        lineNumbers({ formatNumber: (n) => String(n + startLine - 1) }),
        highlightActiveLine(),
        drawSelection(),
        history(),
        bracketMatching(),
        closeBrackets(),
        indentOnInput(),
        javascript(),
        syntaxHighlighting(studioHighlight),
        studioTheme,
        autocompletion({
          override: [makeStrudelCompletionSource(getFileSymbols)],
          activateOnTyping: true,
          maxRenderedOptions: 20,
        }),
        customKeys,
        keymap.of([...closeBracketsKeymap, ...completionKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !suppressChange) {
            currentValue = update.state.doc.toString();
            onChange?.(currentValue);
          }
        }),
      ],
    });

    cmView = new EditorView({ state: cmState, parent: container });

    // Alt + Horizontal Drag number scrubbing inside CodeMirror 6!
    attachCMAltNumberScrub(cmView, onScrubApply || onApply);
  });

  return handle;
}

function attachCMAltNumberScrub(view, onScrubApply) {
  let scrub = null;
  let timer = null;

  view.dom.addEventListener('mousedown', (e) => {
    if (!e.altKey) return;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (pos == null) return;
    const line = view.state.doc.lineAt(pos);
    const col = pos - line.from;
    const txt = line.text;

    let s = col;
    let en = col;
    const isNum = (c) => /[\d.\-]/.test(c);
    while (s > 0 && isNum(txt[s - 1])) s--;
    while (en < txt.length && isNum(txt[en])) en++;
    const token = txt.slice(s, en);
    if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(token)) return;

    e.preventDefault();
    const baseVal = parseFloat(token);
    const hasDot = token.includes('.');
    const decimals = hasDot ? Math.min(3, token.split('.')[1].length) : 0;
    const step = hasDot ? Math.pow(10, -decimals) : (Math.abs(baseVal) >= 200 ? 10 : 1);

    scrub = {
      from: line.from + s,
      to: line.from + en,
      baseVal,
      step,
      decimals,
      startX: e.clientX,
    };
    document.body.style.cursor = 'ew-resize';
  });

  const onMove = (e) => {
    if (!scrub) return;
    const delta = Math.round((e.clientX - scrub.startX) / 4);
    const nextVal = scrub.baseVal + delta * scrub.step;
    const formatted = scrub.decimals > 0 ? nextVal.toFixed(scrub.decimals) : String(Math.round(nextVal));
    view.dispatch({
      changes: { from: scrub.from, to: scrub.to, insert: formatted },
      selection: { anchor: scrub.from, head: scrub.from + formatted.length },
    });
    scrub.to = scrub.from + formatted.length;

    clearTimeout(timer);
    timer = setTimeout(() => onScrubApply?.(), 120);
  };

  const onUp = () => {
    if (!scrub) return;
    scrub = null;
    document.body.style.cursor = '';
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  view._scrubCleanup = () => {
    clearTimeout(timer);
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
}
