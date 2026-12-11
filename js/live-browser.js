/**
 * Interactive Samples & Banks Explorer + One-Shot Auditioner for Strudel Live Studio.
 *
 * Features:
 * - Browse all ~65+ drum machine banks (by Sound type like `cr`/`sd`/`bd` OR by Machine pad grid),
 *   ~200+ Dirt-Samples folders with `:0..:N` take chips, local repo samples (`strudel.json`),
 *   and built-in Synths + GM soundfonts.
 * - Instant one-shot WebAudio preview via Superdough/webaudioOutput without stopping playback.
 * - Raw vs. "Voice FX" preview mode (auditions through the selected voice's filter/speed/reverb/crush).
 * - Keyboard navigation (↑/↓ step banks/folders, ←/→ step :n takes, Space/Enter replay).
 * - One-click Live Swap on selected voice, Copy Snippet, and Bake to Code.
 */

import { DRUM_TYPE_LABELS } from './live-engine.js';

const DIRT_CATEGORIES = [
  { id: 'all', label: 'All', re: null },
  {
    id: 'industrial',
    label: 'Industrial / Harsh',
    re: /^(industrial|metal|hardcore|gabba|rave|techno|electro|hoover|stab|hit|stomp|crow|fire|glitch|noise|bleep|jungbass|jvbass|acid|arp|bd|sd|cp|hh|cr|chin|click|popkick|dist|gtr|future|ul|voodoo|wobble)/i,
  },
  {
    id: 'drums',
    label: 'Drums & Perc',
    re: /^(808|909|bd|sd|hh|oh|cp|cr|cb|hc|ho|ht|lt|mt|rm|rim|dr|drum|perc|tabla|hand|tink|tok|sn|kick|hat|clap|tom|east|world|can|bottle|gretsch|linn|odx|realclaps|stomp)/i,
  },
  {
    id: 'breaks',
    label: 'Breaks & Loops',
    re: /^(breaks|amencutup|jungle|loop|diphone|feelfx|foo|house|jazz|mash|proc|rave|sitar|space)/i,
  },
  {
    id: 'synths',
    label: 'Bass / Synth',
    re: /^(arpy|bass|blip|casio|fm|juno|jvbass|moog|pad|pluck|ps|rhodes|saw|sine|sq|subroc|super|synth|trance|wobble|xv)/i,
  },
];

const PITCH_OPTIONS = ['d1', 'd2', 'd3', 'd4', 'c2', 'c3', 'c4', 'a2', 'a3', 'f2', 'g2'];

function basename(pathStr) {
  const clean = String(pathStr || '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || clean;
}

export function formatStrudelSnippet(item) {
  if (!item || !item.s) return '';
  if (item.bank && item.bank !== '__none__') {
    const nPart = item.n != null && item.n > 0 ? `.n(${item.n})` : '';
    return `s("${item.s}").bank("${item.bank}")${nPart}`;
  }
  if (item.n != null && item.n > 0) {
    return `s("${item.s}:${item.n}")`;
  }
  return `s("${item.s}")`;
}

export function createSampleBrowser({
  container,
  engine,
  getSelectedVoice,
  onSwapLive,
  onClearSwap,
  onBakeSelected,
  onClose,
  onToast,
}) {
  const bState = {
    open: false,
    catalog: null,
    loading: false,
    tab: 'drums',           // 'drums' | 'dirt' | 'repo' | 'synths'
    drumMode: 'bySound',    // 'bySound' | 'byMachine'
    selectedDrumType: 'cr',
    selectedBank: 'RolandTR909',
    dirtCategory: 'all',
    selectedDirt: null,     // name of expanded dirt folder
    selectedRepo: null,     // name of expanded repo category
    query: '',
    useVoiceFx: false,
    pitch: 'd2',
    current: null,          // { s, bank, n, note, count, files, label }
    auditioning: false,
  };

  // Build static shell once
  container.innerHTML = `
    <div class="sb-header">
      <div class="sb-tabs" role="tablist">
        <button class="sb-tab active" data-tab="drums">Drum Banks</button>
        <button class="sb-tab" data-tab="dirt">Dirt Samples</button>
        <button class="sb-tab" data-tab="repo">Repo</button>
        <button class="sb-tab" data-tab="synths">Synths & GM</button>
      </div>
      <button class="sb-close-btn" title="Close Samples & Banks drawer">✕</button>
    </div>

    <div class="sb-toolbar">
      <input type="search" class="sb-search" placeholder="Filter banks, sounds, folders…" aria-label="Search samples" />
      <button class="sb-fx-toggle" title="Preview through the selected voice's speed, filter, crush & reverb">Raw</button>
      <select class="sb-pitch-select hidden" title="Preview note pitch for synths & GM instruments"></select>
    </div>

    <div class="sb-subbar"></div>

    <div class="sb-body" tabindex="0">
      <div class="sb-empty">Loading sample & drum bank catalog…</div>
    </div>

    <div class="sb-footer">
      <div class="sb-preview-line">
        <code class="sb-snippet">Click any sound to audition</code>
        <span class="sb-file-hint"></span>
      </div>
      <div class="sb-actions">
        <button class="btn btn-mini sb-replay-btn" title="Replay sound (Space / Enter)" disabled>▶</button>
        <button class="btn btn-accent btn-sm sb-swap-btn" title="Audition this sound live on the selected track without editing code" disabled>⚡ Swap Live</button>
        <button class="btn btn-subtle btn-sm sb-clear-btn hidden" title="Clear live sound/bank override on selected track">Clear</button>
        <button class="btn btn-subtle btn-sm sb-copy-btn" title="Copy Strudel snippet to clipboard" disabled>Copy</button>
        <button class="btn btn-subtle btn-sm sb-bake-btn hidden" title="Bake live swap into the .strudel code">Bake</button>
      </div>
    </div>
  `;

  const dom = {
    tabs: container.querySelectorAll('.sb-tab'),
    closeBtn: container.querySelector('.sb-close-btn'),
    search: container.querySelector('.sb-search'),
    fxToggle: container.querySelector('.sb-fx-toggle'),
    pitchSelect: container.querySelector('.sb-pitch-select'),
    subbar: container.querySelector('.sb-subbar'),
    body: container.querySelector('.sb-body'),
    snippet: container.querySelector('.sb-snippet'),
    fileHint: container.querySelector('.sb-file-hint'),
    replayBtn: container.querySelector('.sb-replay-btn'),
    swapBtn: container.querySelector('.sb-swap-btn'),
    clearBtn: container.querySelector('.sb-clear-btn'),
    copyBtn: container.querySelector('.sb-copy-btn'),
    bakeBtn: container.querySelector('.sb-bake-btn'),
  };

  for (const p of PITCH_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = p.toUpperCase();
    if (p === bState.pitch) opt.selected = true;
    dom.pitchSelect.appendChild(opt);
  }

  function syncVoiceContextUI() {
    const voice = getSelectedVoice?.();
    const vName = voice?.name || 'track';
    dom.fxToggle.textContent = bState.useVoiceFx ? `🎛 ${vName} FX` : 'Raw';
    dom.fxToggle.classList.toggle('active', bState.useVoiceFx);
    dom.swapBtn.textContent = `⚡ Swap → ${vName}`;

    const ov = voice ? engine.overrides.get(voice.name) : null;
    const hasLiveSwap = Boolean(ov && (ov.sound || ov.bank || ov.n != null));
    dom.clearBtn.classList.toggle('hidden', !hasLiveSwap);
    dom.bakeBtn.classList.toggle('hidden', !hasLiveSwap);
  }

  function updateFooter() {
    const cur = bState.current;
    const hasCur = Boolean(cur && cur.s);
    dom.replayBtn.disabled = !hasCur;
    dom.swapBtn.disabled = !hasCur;
    dom.copyBtn.disabled = !hasCur;

    if (!hasCur) {
      dom.snippet.textContent = 'Click any sound to audition (↑/↓ browse, ←/→ takes)';
      dom.fileHint.textContent = '';
    } else {
      dom.snippet.textContent = formatStrudelSnippet(cur);
      const file = cur.files?.[cur.n || 0];
      dom.fileHint.textContent = file ? basename(file) : '';
      dom.fileHint.title = file || '';
    }
    syncVoiceContextUI();
  }

  async function triggerAudition(item) {
    if (!item || !item.s) return;
    bState.current = item;
    updateFooter();

    const voice = getSelectedVoice?.();
    try {
      dom.replayBtn.classList.add('playing-hit');
      await engine.auditionSound(
        {
          s: item.s,
          bank: item.bank || '',
          n: item.n ?? null,
          note: item.note || (bState.tab === 'synths' ? bState.pitch : null),
        },
        {
          voiceName: voice?.name || null,
          useVoiceFx: bState.useVoiceFx,
          parsedVoiceHints: voice?.hints || null,
        },
      );
    } catch (err) {
      console.warn('Audition failed:', err);
      onToast?.(`Audition failed: ${err.message || err}`);
    } finally {
      setTimeout(() => dom.replayBtn.classList.remove('playing-hit'), 140);
    }
  }

  function applyLiveSwap(item) {
    if (!item || !item.s) return;
    const voice = getSelectedVoice?.();
    if (!voice) {
      onToast?.('Select a track first');
      return;
    }
    onSwapLive?.(voice, {
      sound: item.s,
      bank: item.bank ? item.bank : '__none__',
      n: item.n ?? null,
    });
    syncVoiceContextUI();
  }

  // ---------- Rendering ----------

  function renderSubbar() {
    dom.subbar.innerHTML = '';
    dom.pitchSelect.classList.toggle('hidden', bState.tab !== 'synths');

    if (!bState.catalog) return;

    if (bState.tab === 'drums') {
      const modeRow = document.createElement('div');
      modeRow.className = 'sb-mode-row';
      for (const m of [
        { id: 'bySound', label: 'By Sound (compare banks)' },
        { id: 'byMachine', label: 'By Machine (kit pads)' },
      ]) {
        const b = document.createElement('button');
        b.className = `sb-pill${bState.drumMode === m.id ? ' active' : ''}`;
        b.textContent = m.label;
        b.addEventListener('click', () => {
          bState.drumMode = m.id;
          renderAll();
        });
        modeRow.appendChild(b);
      }
      dom.subbar.appendChild(modeRow);

      if (bState.drumMode === 'bySound') {
        const strip = document.createElement('div');
        strip.className = 'sb-type-strip';
        for (const dt of bState.catalog.drumTypes) {
          const btn = document.createElement('button');
          btn.className = `sb-type-chip${bState.selectedDrumType === dt.type ? ' active' : ''}`;
          btn.textContent = dt.type;
          btn.title = `${dt.label} (${dt.banks.length} banks)`;
          btn.addEventListener('click', () => {
            bState.selectedDrumType = dt.type;
            renderAll();
          });
          strip.appendChild(btn);
        }
        dom.subbar.appendChild(strip);
      }
    } else if (bState.tab === 'dirt') {
      const strip = document.createElement('div');
      strip.className = 'sb-type-strip';
      for (const cat of DIRT_CATEGORIES) {
        const btn = document.createElement('button');
        btn.className = `sb-pill${bState.dirtCategory === cat.id ? ' active' : ''}`;
        btn.textContent = cat.label;
        btn.addEventListener('click', () => {
          bState.dirtCategory = cat.id;
          renderBody();
          renderSubbar();
        });
        strip.appendChild(btn);
      }
      dom.subbar.appendChild(strip);
    }
  }

  function makeTakeChips(count, files, activeIdx, onPickTake) {
    const wrap = document.createElement('div');
    wrap.className = 'sb-takes';
    const limit = Math.min(count, 36);
    for (let i = 0; i < limit; i++) {
      const chip = document.createElement('button');
      chip.className = `sb-take-chip${activeIdx === i ? ' active' : ''}`;
      chip.textContent = `:${i}`;
      if (files?.[i]) chip.title = basename(files[i]);
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        onPickTake(i);
      });
      wrap.appendChild(chip);
    }
    if (count > limit) {
      const more = document.createElement('button');
      more.className = 'sb-take-chip sb-take-more';
      more.textContent = `+${count - limit}`;
      more.title = 'Show all sample indices';
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        more.remove();
        for (let i = limit; i < count; i++) {
          const chip = document.createElement('button');
          chip.className = `sb-take-chip${activeIdx === i ? ' active' : ''}`;
          chip.textContent = `:${i}`;
          if (files?.[i]) chip.title = basename(files[i]);
          chip.addEventListener('click', (ev) => {
            ev.stopPropagation();
            onPickTake(i);
          });
          wrap.appendChild(chip);
        }
      });
      wrap.appendChild(more);
    }
    return wrap;
  }

  // Visible navigable entries for ↑/↓ keyboard auditioning
  let navigableItems = [];

  function renderBody() {
    dom.body.innerHTML = '';
    navigableItems = [];

    if (bState.loading && !bState.catalog) {
      dom.body.innerHTML = '<div class="sb-empty">Loading drum banks & sample manifests…</div>';
      return;
    }
    if (!bState.catalog) {
      dom.body.innerHTML = '<div class="sb-empty">Catalog unavailable (offline or blocked).</div>';
      return;
    }

    const q = bState.query.trim().toLowerCase();

    if (bState.tab === 'drums') {
      if (bState.drumMode === 'bySound') {
        const entry =
          bState.catalog.drumTypes.find((d) => d.type === bState.selectedDrumType) ||
          bState.catalog.drumTypes[0];
        if (!entry) {
          dom.body.innerHTML = '<div class="sb-empty">No drum bank manifests loaded.</div>';
          return;
        }
        const banks = q
          ? entry.banks.filter((b) => b.bank.toLowerCase().includes(q))
          : entry.banks;

        if (!banks.length) {
          dom.body.innerHTML = `<div class="sb-empty">No banks matching "${q}" have <code>${entry.type}</code>.</div>`;
          return;
        }

        const list = document.createElement('div');
        list.className = 'sb-list';

        for (const b of banks) {
          const isCur = bState.current?.bank === b.bank && bState.current?.s === entry.type;
          const activeN = isCur ? (bState.current?.n ?? 0) : 0;
          const itemPayload = {
            s: entry.type,
            bank: b.bank,
            n: activeN,
            count: b.count,
            files: b.files,
          };

          const row = document.createElement('div');
          row.className = `sb-row${isCur ? ' active' : ''}`;
          row.innerHTML = `
            <div class="sb-row-main">
              <span class="sb-play-icon">▶</span>
              <span class="sb-row-name">${b.bank}</span>
              <span class="sb-badge">${entry.type}${b.count > 1 ? ` ×${b.count}` : ''}</span>
              <button class="sb-inline-swap" title="Swap live on selected track">Swap</button>
            </div>
          `;

          row.querySelector('.sb-inline-swap').addEventListener('click', (e) => {
            e.stopPropagation();
            triggerAudition(itemPayload);
            applyLiveSwap(itemPayload);
          });

          row.addEventListener('click', () => {
            triggerAudition(itemPayload);
            renderBody();
            dom.body.focus({ preventScroll: true });
          });

          if (isCur && b.count > 1) {
            row.appendChild(
              makeTakeChips(b.count, b.files, activeN, (idx) => {
                triggerAudition({ ...itemPayload, n: idx });
                renderBody();
                dom.body.focus({ preventScroll: true });
              }),
            );
          }

          list.appendChild(row);
          navigableItems.push({ item: itemPayload, row });
        }

        dom.body.appendChild(list);
      } else {
        // By Machine: Bank list + Pad grid for selected machine
        const banks = q
          ? bState.catalog.drumBanks.filter((b) => b.name.toLowerCase().includes(q))
          : bState.catalog.drumBanks;

        if (!banks.length) {
          dom.body.innerHTML = `<div class="sb-empty">No drum machines matching "${q}".</div>`;
          return;
        }

        const activeBank = banks.find((b) => b.name === bState.selectedBank) || banks[0];
        bState.selectedBank = activeBank.name;

        // Top drum pad grid for selected machine
        const padPanel = document.createElement('div');
        padPanel.className = 'sb-pad-panel';
        const padHead = document.createElement('div');
        padHead.className = 'sb-pad-head';
        padHead.innerHTML = `<strong>${activeBank.name}</strong><span>${Object.keys(activeBank.sounds).length} sounds</span>`;
        padPanel.appendChild(padHead);

        const padGrid = document.createElement('div');
        padGrid.className = 'sb-pad-grid';
        const types = Object.keys(activeBank.sounds).sort();
        for (const t of types) {
          const info = activeBank.sounds[t];
          const isCur = bState.current?.bank === activeBank.name && bState.current?.s === t;
          const pad = document.createElement('button');
          pad.className = `sb-pad${isCur ? ' active' : ''}`;
          pad.innerHTML = `<span class="sb-pad-code">${t}</span><span class="sb-pad-lbl">${DRUM_TYPE_LABELS[t] || t}${info.count > 1 ? ` ·${info.count}` : ''}</span>`;
          pad.addEventListener('click', () => {
            triggerAudition({
              s: t,
              bank: activeBank.name,
              n: 0,
              count: info.count,
              files: info.files,
            });
            renderBody();
          });
          padGrid.appendChild(pad);
        }
        padPanel.appendChild(padGrid);

        // If active sound in this bank has multiple takes, show take chips under pads
        if (bState.current?.bank === activeBank.name && activeBank.sounds[bState.current.s]?.count > 1) {
          const info = activeBank.sounds[bState.current.s];
          padPanel.appendChild(
            makeTakeChips(info.count, info.files, bState.current.n ?? 0, (idx) => {
              triggerAudition({
                s: bState.current.s,
                bank: activeBank.name,
                n: idx,
                count: info.count,
                files: info.files,
              });
              renderBody();
            }),
          );
        }
        dom.body.appendChild(padPanel);

        // Machine list below
        const list = document.createElement('div');
        list.className = 'sb-list';
        for (const b of banks) {
          const soundList = Object.keys(b.sounds);
          const previewType = b.sounds[bState.selectedDrumType] ? bState.selectedDrumType : soundList[0];
          const previewInfo = b.sounds[previewType];
          const itemPayload = {
            s: previewType,
            bank: b.name,
            n: 0,
            count: previewInfo?.count || 1,
            files: previewInfo?.files || [],
          };

          const row = document.createElement('div');
          row.className = `sb-row${b.name === activeBank.name ? ' active' : ''}`;
          row.innerHTML = `
            <div class="sb-row-main">
              <span class="sb-play-icon">🥁</span>
              <span class="sb-row-name">${b.name}</span>
              <span class="sb-badge">${soundList.length} kits</span>
            </div>
          `;
          row.addEventListener('click', () => {
            bState.selectedBank = b.name;
            if (previewType) triggerAudition(itemPayload);
            renderBody();
          });
          list.appendChild(row);
          navigableItems.push({
            item: itemPayload,
            row,
            onSelect: () => { bState.selectedBank = b.name; },
          });
        }
        dom.body.appendChild(list);
      }
    } else if (bState.tab === 'dirt' || bState.tab === 'repo') {
      const sourceList = bState.tab === 'dirt' ? bState.catalog.dirtSamples : bState.catalog.repoSamples;
      const cat = bState.tab === 'dirt' ? DIRT_CATEGORIES.find((c) => c.id === bState.dirtCategory) : null;

      let filtered = sourceList;
      if (cat?.re) filtered = filtered.filter((s) => cat.re.test(s.name));
      if (q) {
        filtered = filtered.filter(
          (s) =>
            s.name.toLowerCase().includes(q) ||
            s.files.some((f) => f.toLowerCase().includes(q)),
        );
      }

      if (!filtered.length) {
        dom.body.innerHTML = `<div class="sb-empty">No samples matching "${q}".</div>`;
        return;
      }

      const list = document.createElement('div');
      list.className = 'sb-list';

      for (const entry of filtered) {
        const isCur = bState.current?.s === entry.name && !bState.current?.bank;
        const expanded =
          isCur ||
          (bState.tab === 'dirt' && bState.selectedDirt === entry.name) ||
          (bState.tab === 'repo' && bState.selectedRepo === entry.name);
        const activeN = isCur ? (bState.current?.n ?? 0) : 0;
        const itemPayload = {
          s: entry.name,
          bank: '',
          n: activeN,
          count: entry.count,
          files: entry.files,
        };

        const row = document.createElement('div');
        row.className = `sb-row${isCur ? ' active' : ''}`;
        row.innerHTML = `
          <div class="sb-row-main">
            <span class="sb-play-icon">▶</span>
            <span class="sb-row-name">${entry.name}</span>
            <span class="sb-badge">${entry.count > 1 ? `×${entry.count}` : '×1'}${entry.source === 'vcsl' ? ' · vcsl' : ''}</span>
            <button class="sb-inline-swap" title="Swap live on selected track">Swap</button>
          </div>
        `;

        row.querySelector('.sb-inline-swap').addEventListener('click', (e) => {
          e.stopPropagation();
          triggerAudition(itemPayload);
          applyLiveSwap(itemPayload);
        });

        row.addEventListener('click', () => {
          if (bState.tab === 'dirt') bState.selectedDirt = entry.name;
          else bState.selectedRepo = entry.name;
          triggerAudition(itemPayload);
          renderBody();
          dom.body.focus({ preventScroll: true });
        });

        if (expanded && entry.count > 1) {
          row.appendChild(
            makeTakeChips(entry.count, entry.files, activeN, (idx) => {
              triggerAudition({ ...itemPayload, n: idx });
              renderBody();
              dom.body.focus({ preventScroll: true });
            }),
          );
        }

        list.appendChild(row);
        navigableItems.push({
          item: itemPayload,
          row,
          onSelect: () => {
            if (bState.tab === 'dirt') bState.selectedDirt = entry.name;
            else bState.selectedRepo = entry.name;
          },
        });
      }
      dom.body.appendChild(list);
    } else if (bState.tab === 'synths') {
      const synths = q
        ? bState.catalog.synths.filter((s) => s.name.includes(q) || s.label.toLowerCase().includes(q))
        : bState.catalog.synths;
      const gms = q
        ? bState.catalog.gmSounds.filter((g) => g.toLowerCase().includes(q))
        : bState.catalog.gmSounds;

      if (synths.length) {
        const sec = document.createElement('div');
        sec.className = 'sb-section-title';
        sec.textContent = 'Built-in Synths & Noise';
        dom.body.appendChild(sec);

        const grid = document.createElement('div');
        grid.className = 'sb-pad-grid';
        for (const syn of synths) {
          const isCur = bState.current?.s === syn.name;
          const payload = {
            s: syn.name,
            bank: '',
            n: null,
            note: syn.kind === 'noise' ? null : bState.pitch,
          };
          const pad = document.createElement('button');
          pad.className = `sb-pad${isCur ? ' active' : ''}`;
          pad.innerHTML = `<span class="sb-pad-code">${syn.name}</span><span class="sb-pad-lbl">${syn.label}</span>`;
          pad.addEventListener('click', () => {
            triggerAudition(payload);
            renderBody();
          });
          grid.appendChild(pad);
        }
        dom.body.appendChild(grid);
      }

      if (gms.length) {
        const sec = document.createElement('div');
        sec.className = 'sb-section-title';
        sec.textContent = `GM Soundfonts (${gms.length})`;
        dom.body.appendChild(sec);

        const list = document.createElement('div');
        list.className = 'sb-list';
        for (const g of gms) {
          const isCur = bState.current?.s === g;
          const payload = { s: g, bank: '', n: null, note: bState.pitch };
          const row = document.createElement('div');
          row.className = `sb-row${isCur ? ' active' : ''}`;
          row.innerHTML = `
            <div class="sb-row-main">
              <span class="sb-play-icon">▶</span>
              <span class="sb-row-name">${g.replace(/^gm_/, '').replace(/_/g, ' ')}</span>
              <span class="sb-badge">${g}</span>
              <button class="sb-inline-swap" title="Swap live on selected track">Swap</button>
            </div>
          `;
          row.querySelector('.sb-inline-swap').addEventListener('click', (e) => {
            e.stopPropagation();
            triggerAudition(payload);
            applyLiveSwap(payload);
          });
          row.addEventListener('click', () => {
            triggerAudition(payload);
            renderBody();
          });
          list.appendChild(row);
          navigableItems.push({ item: payload, row });
        }
        dom.body.appendChild(list);
      }

      if (!synths.length && !gms.length) {
        dom.body.innerHTML = `<div class="sb-empty">No synths or GM instruments matching "${q}".</div>`;
      }
    }

    updateFooter();
  }

  function renderAll() {
    dom.tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === bState.tab));
    renderSubbar();
    renderBody();
  }

  // ---------- Events ----------

  dom.tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      bState.tab = btn.dataset.tab;
      renderAll();
    });
  });

  dom.closeBtn.addEventListener('click', () => {
    setOpen(false);
    onClose?.();
  });

  dom.search.addEventListener('input', () => {
    bState.query = dom.search.value;
    renderBody();
  });

  dom.fxToggle.addEventListener('click', () => {
    bState.useVoiceFx = !bState.useVoiceFx;
    syncVoiceContextUI();
    if (bState.current) triggerAudition(bState.current);
  });

  dom.pitchSelect.addEventListener('change', () => {
    bState.pitch = dom.pitchSelect.value;
    if (bState.current && bState.tab === 'synths') {
      triggerAudition({ ...bState.current, note: bState.pitch });
    }
  });

  dom.replayBtn.addEventListener('click', () => {
    if (bState.current) triggerAudition(bState.current);
  });

  dom.swapBtn.addEventListener('click', () => {
    if (bState.current) applyLiveSwap(bState.current);
  });

  dom.clearBtn.addEventListener('click', () => {
    const voice = getSelectedVoice?.();
    if (voice) {
      onClearSwap?.(voice);
      syncVoiceContextUI();
    }
  });

  dom.copyBtn.addEventListener('click', async () => {
    const snip = formatStrudelSnippet(bState.current);
    if (!snip) return;
    try {
      await navigator.clipboard.writeText(snip);
      onToast?.(`Copied: ${snip}`);
    } catch {
      onToast?.(snip);
    }
  });

  dom.bakeBtn.addEventListener('click', () => {
    onBakeSelected?.();
  });

  // Keyboard auditioning inside the browser list: ↑/↓ step items, ←/→ step :n takes, Space/Enter replay
  dom.body.addEventListener('keydown', (e) => {
    if (!navigableItems.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const curIdx = navigableItems.findIndex(
        (x) =>
          x.item.s === bState.current?.s &&
          (x.item.bank || '') === (bState.current?.bank || ''),
      );
      const nextIdx =
        curIdx === -1
          ? 0
          : (curIdx + delta + navigableItems.length) % navigableItems.length;
      const next = navigableItems[nextIdx];
      next.onSelect?.();
      triggerAudition(next.item);
      renderBody();
      const nextRow = navigableItems[nextIdx]?.row;
      nextRow?.scrollIntoView({ block: 'nearest' });
    } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && bState.current?.count > 1) {
      e.preventDefault();
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      const count = bState.current.count;
      const nextN = (((bState.current.n ?? 0) + delta) % count + count) % count;
      triggerAudition({ ...bState.current, n: nextN });
      renderBody();
    } else if (e.key === 'Enter' || e.code === 'Space') {
      e.preventDefault();
      if (bState.current) triggerAudition(bState.current);
    }
  });

  // ---------- Public API ----------

  async function ensureCatalog() {
    if (bState.catalog) return bState.catalog;
    bState.loading = true;
    renderBody();
    try {
      bState.catalog = await engine.loadSampleCatalog();
    } finally {
      bState.loading = false;
    }
    renderAll();
    return bState.catalog;
  }

  function setOpen(open) {
    bState.open = Boolean(open);
    container.classList.toggle('hidden', !bState.open);
    if (bState.open) {
      syncVoiceContextUI();
      ensureCatalog();
    }
  }

  /**
   * Open the browser pre-focused on a specific voice's sound/bank context!
   */
  async function openForVoice(voice) {
    setOpen(true);
    const cat = await ensureCatalog();
    if (!voice || !cat) return;

    const hints = voice.hints || {};
    const ov = engine.overrides.get(voice.name);
    const rawSound = (ov?.sound || hints.sound || '').trim();
    const firstToken = rawSound
      .replace(/[<>\[\]\(\),~*?]/g, ' ')
      .trim()
      .split(/\s+/)[0]
      ?.split(':')[0] || '';
    const activeBank = (ov?.bank && ov.bank !== '__none__') ? ov.bank : (hints.bank || '');

    // Detect root pitch from voice scale (e.g. "D2:minor" -> "d2")
    if (hints.scale) {
      const m = hints.scale.match(/^([a-gA-G][#b]?\d)/);
      if (m) {
        const root = m[1].toLowerCase();
        if (PITCH_OPTIONS.includes(root)) {
          bState.pitch = root;
          dom.pitchSelect.value = root;
        }
      }
    }

    bState.query = '';
    dom.search.value = '';

    if (activeBank || cat.drumTypes.some((d) => d.type === firstToken)) {
      bState.tab = 'drums';
      bState.drumMode = 'bySound';
      if (cat.drumTypes.some((d) => d.type === firstToken)) {
        bState.selectedDrumType = firstToken;
      }
      if (activeBank) bState.selectedBank = activeBank;
    } else if (cat.repoSamples.some((r) => r.name === firstToken)) {
      bState.tab = 'repo';
      bState.selectedRepo = firstToken;
    } else if (
      cat.synths.some((s) => s.name === firstToken) ||
      firstToken.startsWith('gm_')
    ) {
      bState.tab = 'synths';
    } else if (cat.dirtSamples.some((d) => d.name === firstToken)) {
      bState.tab = 'dirt';
      bState.dirtCategory = 'all';
      bState.selectedDirt = firstToken;
      bState.query = firstToken;
      dom.search.value = firstToken;
    } else {
      bState.tab = 'drums';
    }

    // Default Voice FX preview ON for drum/sample voices that have explicit FX in code
    bState.useVoiceFx = Boolean(hints.speed || hints.lpf || hints.hpf || hints.room || hints.crush || hints.shape);
    renderAll();
    dom.body.focus();
  }

  return {
    isOpen: () => bState.open,
    setOpen,
    openForVoice,
    refreshVoiceContext: syncVoiceContextUI,
    ensureCatalog,
  };
}
