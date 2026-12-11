/**
 * Lightweight CodeMirror 6 editor wrapper tailored for Strudel live-coding:
 * - Custom studio dark syntax highlighting (mini-notation strings pop in warm gold)
 * - Official Strudel docs (449+ functions + 132 aliases) in BOTH autocomplete popups
 *   AND mouse-hover documentation tooltips (just like strudel.cc)
 * - Context-aware autocomplete (methods, synths, GM instruments, drum banks,
 *   scales, repo samples, continuous signals, and current-file const/let symbols)
 * - Vim mode toggle (@replit/codemirror-vim, with :w mapped to live hot-swap!)
 * - Ctrl+Enter live hot-swap, Ctrl+/ comment toggle, bracket matching, Alt+Drag scrubbing
 * - Automatic plain-<textarea> fallback if CDN is unreachable
 */

let cmPromise = null;
let vimPromise = null;
let docsPromise = null;
let strudelDocs = { docs: {}, aliases: {} };

let vimEnabled = true;
try {
  const saved = localStorage.getItem('strudel-live-vim');
  if (saved !== null) vimEnabled = saved === '1';
} catch { /* ignore */ }

// Track all live editor instances so toggling Vim updates every editor immediately
const activeEditors = new Set();
let onVimWriteCallback = null;

let repoSampleNames = [
  'sklavenmacht', 'zaz', 'brazil', 'botanik', 'darkstar',
  'googoosh', 'mutante', 'reefer', 'russian', 'sstroopers', 'swing', 'zombi',
];

let dynamicBankOptions = null;
let dynamicDirtOptions = null;
let dynamicGmOptions = null;

export function setRepoSampleNames(names) {
  if (Array.isArray(names) && names.length) {
    repoSampleNames = [...new Set(names)];
  }
}

/**
 * Feed live discovered drum banks, Dirt-Samples, repo samples, and GM instruments
 * into CodeMirror autocomplete for `.bank("...")` and `.s("...")`.
 */
export function setCatalogCompletions(catalog) {
  if (!catalog) return;
  if (Array.isArray(catalog.drumBanks) && catalog.drumBanks.length) {
    dynamicBankOptions = catalog.drumBanks.map((b) => ({
      label: b.name,
      type: 'constant',
      detail: `${Object.keys(b.sounds || {}).length} drums`,
    }));
  }
  if (Array.isArray(catalog.dirtSamples) && catalog.dirtSamples.length) {
    dynamicDirtOptions = catalog.dirtSamples.map((d) => ({
      label: d.name,
      type: 'constant',
      detail: `${d.source === 'vcsl' ? 'vcsl' : 'dirt'} ×${d.count}`,
    }));
  }
  if (Array.isArray(catalog.repoSamples) && catalog.repoSamples.length) {
    setRepoSampleNames(catalog.repoSamples.map((r) => r.name));
  }
  if (Array.isArray(catalog.gmSounds) && catalog.gmSounds.length) {
    dynamicGmOptions = catalog.gmSounds.map((g) => ({
      label: g,
      type: 'constant',
      detail: 'GM soundfont',
    }));
  }
}

export function isVimEnabled() {
  return vimEnabled;
}

export function setOnVimWrite(fn) {
  onVimWriteCallback = fn;
}

/**
 * Toggle Vim mode across all active CodeMirror editors (persisted in localStorage).
 */
export async function setVimEnabled(enabled) {
  vimEnabled = Boolean(enabled);
  try {
    localStorage.setItem('strudel-live-vim', vimEnabled ? '1' : '0');
  } catch { /* ignore */ }

  let vimExt = [];
  if (vimEnabled) {
    const vimMod = await loadVimExtension();
    if (vimMod?.vim) {
      vimExt = [vimMod.vim({ status: true })];
    } else {
      vimEnabled = false;
      return false;
    }
  }

  for (const ed of activeEditors) {
    ed._applyVim(vimExt);
  }
  return vimEnabled;
}

/**
 * Load official Strudel documentation JSON once (extracted from @strudel/* JSDocs).
 */
export function loadStrudelDocs() {
  if (!docsPromise) {
    docsPromise = fetch('data/strudel-docs.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (json && json.docs) {
          strudelDocs = json;
          rebuildDocCompletionCaches();
        }
        return strudelDocs;
      })
      .catch(() => strudelDocs);
  }
  return docsPromise;
}

function lookupDoc(name) {
  if (!name) return null;
  if (strudelDocs.docs[name]) return { name, ...strudelDocs.docs[name] };
  const target = strudelDocs.aliases[name];
  if (target && strudelDocs.docs[target]) {
    return { name, canonical: target, ...strudelDocs.docs[target] };
  }
  return null;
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

async function loadVimExtension() {
  if (!vimPromise) {
    const deps = '?deps=@codemirror/state@6.5.2,@codemirror/view@6.36.5,@codemirror/language@6.11.0,@codemirror/commands@6.8.1,@codemirror/search@6.5.11';
    vimPromise = import(`https://esm.sh/@replit/codemirror-vim@6.2.1${deps}`)
      .then((mod) => {
        // Map Vim `:w` to live hot-swap (just like saving in a live-coding IDE!)
        if (mod?.Vim?.defineEx) {
          try {
            mod.Vim.defineEx('write', 'w', () => {
              onVimWriteCallback?.();
            });
          } catch { /* ignore */ }
        }
        return mod;
      })
      .catch((err) => {
        console.warn('Could not load @replit/codemirror-vim:', err);
        vimPromise = null;
        return null;
      });
  }
  return vimPromise;
}

// ---------- Rich Help Card DOM Renderer (Autocomplete + Hover) ----------

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatMiniMarkdown(text) {
  return escapeHtml(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\n\n+/g, '</p><p>')
    .replace(/\n/g, '<br>');
}

function renderDocCardDOM(doc) {
  const dom = document.createElement('div');
  dom.className = 'strudel-doc-card';

  // Header: name(params) + aliases
  const sigParams = (doc.params || []).map((p) => p.name).join(', ');
  const header = document.createElement('div');
  header.className = 'doc-card-header';
  header.innerHTML = `<span class="doc-fn">${escapeHtml(doc.name)}</span><span class="doc-sig">(${escapeHtml(sigParams)})</span>`;
  if (doc.canonical) {
    header.innerHTML += `<span class="doc-alias">alias of ${escapeHtml(doc.canonical)}</span>`;
  } else if (doc.syns?.length) {
    header.innerHTML += `<span class="doc-alias">aka ${escapeHtml(doc.syns.slice(0, 4).join(', '))}</span>`;
  }
  dom.appendChild(header);

  // Description
  if (doc.desc) {
    const descEl = document.createElement('div');
    descEl.className = 'doc-card-desc';
    descEl.innerHTML = `<p>${formatMiniMarkdown(doc.desc)}</p>`;
    dom.appendChild(descEl);
  }

  // Parameters
  if (doc.params?.length) {
    const pList = document.createElement('div');
    pList.className = 'doc-card-params';
    for (const p of doc.params.slice(0, 5)) {
      const row = document.createElement('div');
      row.className = 'doc-param-row';
      const typeHtml = p.type ? `<span class="doc-ptype">${escapeHtml(p.type)}</span>` : '';
      const descHtml = p.desc ? `<span class="doc-pdesc">— ${formatMiniMarkdown(p.desc)}</span>` : '';
      row.innerHTML = `<span class="doc-pname">${escapeHtml(p.name)}</span>${typeHtml}${descHtml}`;
      pList.appendChild(row);
    }
    dom.appendChild(pList);
  }

  // Example
  if (doc.example) {
    const pre = document.createElement('pre');
    pre.className = 'doc-card-example';
    pre.textContent = doc.example;
    dom.appendChild(pre);
  }

  return dom;
}

// ---------- Strudel Autocomplete Dictionaries ----------

const PRIORITY_METHODS = new Set([
  's', 'sound', 'bank', 'note', 'n', 'scale', 'transpose', 'fm', 'fmh', 'speed',
  'begin', 'end', 'cut', 'clip', 'splice', 'lpf', 'lpq', 'lpenv', 'lpd', 'hpf',
  'hpq', 'bpf', 'bpq', 'vowel', 'gain', 'postgain', 'attack', 'decay', 'sustain',
  'release', 'pan', 'room', 'size', 'delay', 'delaytime', 'delayfeedback', 'shape',
  'distort', 'crush', 'coarse', 'phaser', 'orbit', 'mask', 'struct', 'euclid',
  'slow', 'fast', 'early', 'late', 'rev', 'jux', 'off', 'superimpose', 'sometimes',
  'sometimesBy', 'often', 'rarely', 'every', 'degrade', 'degradeBy', 'add', 'sub',
  'mul', 'range', 'segment', 'inhabit', 'pick', 'seed',
]);

const FALLBACK_GLOBALS = [
  's', 'sound', 'note', 'n', 'stack', 'cat', 'seq', 'arrange', 'setcpm', 'setcps',
  'samples', 'sine', 'cosine', 'saw', 'tri', 'square', 'perlin', 'rand', 'irand',
  'choose', 'wchoose', 'silence', 'slider', 'all', 'each',
];

let cachedMethodOptions = [];
let cachedGlobalOptions = [];

function buildOptionFromDoc(name, type, boost = 0) {
  const doc = lookupDoc(name);
  const sigParams = (doc?.params || []).map((p) => p.name).join(', ');
  const detail = doc?.params?.length
    ? `(${sigParams})`
    : doc?.canonical
      ? `→ ${doc.canonical}`
      : '';
  return {
    label: name,
    type,
    detail,
    boost,
    info: doc ? () => renderDocCardDOM(doc) : undefined,
  };
}

function rebuildDocCompletionCaches() {
  const allDocNames = new Set([
    ...PRIORITY_METHODS,
    ...Object.keys(strudelDocs.docs || {}),
    ...Object.keys(strudelDocs.aliases || {}),
  ]);

  cachedMethodOptions = [];
  for (const name of allDocNames) {
    const boost = PRIORITY_METHODS.has(name) ? 2 : 0;
    cachedMethodOptions.push(buildOptionFromDoc(name, 'method', boost));
  }

  const globalSet = new Set([
    ...FALLBACK_GLOBALS,
    ...Object.keys(strudelDocs.docs || {}),
  ]);
  cachedGlobalOptions = [];
  for (const name of globalSet) {
    const boost = FALLBACK_GLOBALS.includes(name) ? 2 : 0;
    const isSignal = ['sine', 'cosine', 'saw', 'tri', 'square', 'perlin', 'rand', 'silence'].includes(name);
    cachedGlobalOptions.push(buildOptionFromDoc(name, isSignal ? 'variable' : 'function', boost));
  }
}

rebuildDocCompletionCaches();

const SOUND_COMPLETIONS = [
  ...['supersaw', 'sawtooth', 'square', 'triangle', 'sine', 'pulse', 'piano', 'pink', 'white', 'brown', 'crackle'].map((s) => ({
    label: s, type: 'constant', detail: 'synth',
  })),
  ...['bd', 'sd', 'cp', 'hh', 'oh', 'cr', 'rd', 'rim', 'lt', 'mt', 'ht', 'cb', 'perc', 'misc'].map((s) => ({
    label: s, type: 'constant', detail: 'drum',
  })),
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
        options: dynamicBankOptions || BANK_COMPLETIONS,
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
      const repoOpts = repoSampleNames.map((n) => ({ label: n, type: 'constant', detail: 'repo sample', boost: 3 }));
      const baseSounds = dynamicGmOptions
        ? SOUND_COMPLETIONS.filter((o) => o.detail !== 'GM soundfont')
        : SOUND_COMPLETIONS;
      const seen = new Set(repoOpts.map((o) => o.label));
      const merged = [...repoOpts];
      for (const opt of [...baseSounds, ...(dynamicDirtOptions || []), ...(dynamicGmOptions || [])]) {
        if (!seen.has(opt.label)) {
          seen.add(opt.label);
          merged.push(opt);
        }
      }
      return {
        from: context.pos - soundMatch[1].length,
        options: merged,
      };
    }

    // 4. After a dot `.method`
    const dotMatch = before.match(/\.(\w*)$/);
    if (dotMatch) {
      return {
        from: context.pos - dotMatch[1].length,
        options: cachedMethodOptions,
      };
    }

    // 5. Bare word: current file const/let definitions + Strudel globals
    const word = context.matchBefore(/[a-zA-Z_$][\w$]*/);
    if (!word && !context.explicit) return null;
    if (word && word.from === word.to && !context.explicit) return null;

    const fileSyms = (getFileSymbols?.() || []).map((name) => ({
      label: name,
      type: 'variable',
      detail: 'song var',
      boost: 4,
    }));
    return {
      from: word ? word.from : context.pos,
      options: [...fileSyms, ...cachedGlobalOptions],
    };
  };
}

// ---------- Hover Documentation Tooltip (like strudel.cc!) ----------

function createStrudelHoverExtension(hoverTooltip) {
  return hoverTooltip(
    (view, pos) => {
      const { from, to, text } = view.state.doc.lineAt(pos);
      let start = pos;
      let end = pos;
      while (start > from && /[a-zA-Z0-9_$]/.test(text[start - from - 1])) start--;
      while (end < to && /[a-zA-Z0-9_$]/.test(text[end - from])) end++;
      if (start === end) return null;

      const word = text.slice(start - from, end - from);
      const doc = lookupDoc(word);
      if (!doc) return null;

      return {
        pos: start,
        end,
        above: true,
        create() {
          return { dom: renderDocCardDOM(doc) };
        },
      };
    },
    { hoverTime: 320 },
  );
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
  loadStrudelDocs();

  let currentValue = value;
  let cmView = null;
  let vimCompartment = null;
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
    _applyVim(ext) {
      if (cmView && vimCompartment) {
        cmView.dispatch({ effects: vimCompartment.reconfigure(ext) });
      }
    },
    destroy() {
      destroyed = true;
      activeEditors.delete(handle);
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

  activeEditors.add(handle);

  // Upgrade to CodeMirror 6 asynchronously
  Promise.all([loadCodeMirror(), vimEnabled ? loadVimExtension() : Promise.resolve(null)]).then(
    ([cm, vimMod]) => {
      if (destroyed || !cm) return;
      const {
        stateMod: { EditorState, Compartment, Prec },
        viewMod: { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection, hoverTooltip },
        cmdMod: { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment },
        langMod: { HighlightStyle, syntaxHighlighting, bracketMatching, indentOnInput },
        acMod: { autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap },
        jsMod: { javascript },
        hlMod: { tags },
      } = cm;

      vimCompartment = new Compartment();
      const initialVimExt = vimEnabled && vimMod?.vim ? [vimMod.vim({ status: true })] : [];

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
            backgroundColor: '#131a27',
            border: '1px solid #334155',
            borderRadius: '7px',
            boxShadow: '0 10px 28px rgba(0,0,0,0.6)',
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
            padding: '0',
            borderLeft: '1px solid #273247',
            maxWidth: '380px',
            maxHeight: '260px',
            overflowY: 'auto',
          },
          '.cm-vim-panel': {
            backgroundColor: '#111827',
            color: '#fcd34d',
            borderTop: '1px solid #273247',
            padding: '2px 8px',
            fontFamily: 'inherit',
            fontSize: '11.5px',
          },
          '.cm-vim-panel input': {
            color: '#f8fafc',
            fontFamily: 'inherit',
          },
          '.cm-fat-cursor': {
            background: 'rgba(56, 189, 248, 0.65) !important',
            color: '#090c11 !important',
          },
          '&:not(.cm-focused) .cm-fat-cursor': {
            outline: '1px solid rgba(56, 189, 248, 0.55) !important',
            background: 'transparent !important',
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

      // Highest-priority hotkeys so Ctrl+Enter works even inside Vim Normal mode!
      const hotSwapKeys = Prec.highest(
        keymap.of([
          {
            key: 'Mod-Enter',
            run: () => {
              onApply?.();
              return true;
            },
          },
        ]),
      );

      const customKeys = keymap.of([
        {
          key: 'Mod-/',
          run: toggleComment,
        },
      ]);

      const cmState = EditorState.create({
        doc: latestDoc,
        extensions: [
          hotSwapKeys,
          vimCompartment.of(initialVimExt),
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
          createStrudelHoverExtension(hoverTooltip),
          autocompletion({
            override: [makeStrudelCompletionSource(getFileSymbols)],
            activateOnTyping: true,
            maxRenderedOptions: 24,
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
      attachCMAltNumberScrub(cmView, onScrubApply || onApply);
    },
  );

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
