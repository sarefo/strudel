/**
 * Strudel source analyzer, focused-voice extractor, and live-override baker.
 * Pure ES module — works in both browser (GitHub Pages) and Node.js tests.
 */

/**
 * Scan JS/Strudel source into top-level statement spans, respecting strings,
 * template literals, line comments, block comments, and nested brackets.
 */
function scanTopLevelStatements(code) {
  const len = code.length;
  const statements = [];

  let i = 0;
  let line = 1;
  const lineStarts = [0];
  for (let k = 0; k < len; k++) {
    if (code[k] === '\n') lineStarts.push(k + 1);
  }

  function offsetToLine(offset) {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  function skipWhitespaceAndComments(pos) {
    while (pos < len) {
      const ch = code[pos];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        pos++;
      } else if (ch === '/' && code[pos + 1] === '/') {
        pos += 2;
        while (pos < len && code[pos] !== '\n') pos++;
      } else if (ch === '/' && code[pos + 1] === '*') {
        pos += 2;
        while (pos < len && !(code[pos] === '*' && code[pos + 1] === '/')) pos++;
        if (pos < len) pos += 2;
      } else {
        break;
      }
    }
    return pos;
  }

  function skipString(pos, quote) {
    pos++; // opening quote
    while (pos < len) {
      const ch = code[pos];
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (quote === '`' && ch === '$' && code[pos + 1] === '{') {
        pos += 2;
        let depth = 1;
        while (pos < len && depth > 0) {
          const c = code[pos];
          if (c === '"' || c === "'" || c === '`') {
            pos = skipString(pos, c);
            continue;
          }
          if (c === '/' && code[pos + 1] === '/') {
            while (pos < len && code[pos] !== '\n') pos++;
            continue;
          }
          if (c === '/' && code[pos + 1] === '*') {
            pos += 2;
            while (pos < len && !(code[pos] === '*' && code[pos + 1] === '/')) pos++;
            if (pos < len) pos += 2;
            continue;
          }
          if (c === '{') depth++;
          else if (c === '}') depth--;
          pos++;
        }
        continue;
      }
      if (ch === quote) {
        return pos + 1;
      }
      pos++;
    }
    return pos;
  }

  // Peek ahead from a newline at depth 0 to check if the next non-blank line
  // continues the current expression (e.g. `.method(`, `|`, `&&`, `?`, `:`, `+`, etc.)
  function continuesAfterNewline(nlPos) {
    let p = nlPos + 1;
    while (p < len) {
      while (p < len && (code[p] === ' ' || code[p] === '\t' || code[p] === '\r')) p++;
      if (code[p] === '\n') {
        p++;
        continue;
      }
      // Line comment: only continue if something AFTER the comment starts with `.`
      if (code[p] === '/' && code[p + 1] === '/') {
        while (p < len && code[p] !== '\n') p++;
        continue;
      }
      if (code[p] === '/' && code[p + 1] === '*') {
        p += 2;
        while (p < len && !(code[p] === '*' && code[p + 1] === '/')) p++;
        if (p < len) p += 2;
        continue;
      }
      break;
    }
    if (p >= len) return false;
    const ch = code[p];
    // Method chain continuation `.foo(...)` or optional chain `?.`
    if (ch === '.') return true;
    if (ch === '?' && code[p + 1] === '.') return true;
    if (ch === ')' || ch === ']' || ch === '}') return true;
    // Binary continuation operators (not unary + / - starting a new statement unless clearly chained)
    if (ch === ',' || ch === '&' || ch === '|' || ch === '?') return true;
    return false;
  }

  // Check if the last non-whitespace char before newline forces continuation (e.g. `=`, `(`, `,`, `.`, `+`)
  function endsWithContinuationToken(start, end) {
    let p = end - 1;
    // strip trailing inline comment on same line
    const lineStart = code.lastIndexOf('\n', p) + 1;
    // scan line from lineStart to end ignoring strings to find //
    let q = lineStart;
    while (q < end) {
      const c = code[q];
      if (c === '"' || c === "'" || c === '`') {
        q = skipString(q, c);
        continue;
      }
      if (c === '/' && code[q + 1] === '/') {
        p = q - 1;
        break;
      }
      q++;
    }
    while (p >= start && (code[p] === ' ' || code[p] === '\t' || code[p] === '\r')) p--;
    if (p < start) return false;
    const ch = code[p];
    if (ch === '=' || ch === ',' || ch === '.' || ch === '(' || ch === '[' || ch === '{' || ch === '+' || ch === '-' || ch === '*' || ch === '?' || ch === ':') {
      return true;
    }
    // `=>` arrow function
    if (ch === '>' && code[p - 1] === '=') return true;
    // `return` or `await`
    const tail = code.slice(Math.max(start, p - 8), p + 1);
    if (/\b(return|await|const|let|var)$/.test(tail)) return true;
    return false;
  }

  i = skipWhitespaceAndComments(0);
  while (i < len) {
    const start = i;
    let depthParen = 0;
    let depthBracket = 0;
    let depthBrace = 0;
    let end = i;

    while (i < len) {
      const ch = code[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        i = skipString(i, ch);
        end = i;
        continue;
      }
      if (ch === '/' && code[i + 1] === '/') {
        while (i < len && code[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && code[i + 1] === '*') {
        i += 2;
        while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
        if (i < len) i += 2;
        continue;
      }
      if (ch === '(') depthParen++;
      else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
      else if (ch === '[') depthBracket++;
      else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
      else if (ch === '{') depthBrace++;
      else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);

      if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
        if (ch === ';') {
          i++;
          end = i;
          break;
        }
        if (ch === '\n') {
          if (!endsWithContinuationToken(start, end) && !continuesAfterNewline(i)) {
            i++;
            break;
          }
        }
      }
      i++;
      if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
        end = i;
      }
    }

    const text = code.slice(start, end).trim();
    if (text.length > 0) {
      const trimmedEnd = start + code.slice(start, end).trimEnd().length;
      statements.push({
        start,
        end: trimmedEnd,
        startLine: offsetToLine(start),
        endLine: offsetToLine(Math.max(start, trimmedEnd - 1)),
        text,
      });
    }
    i = skipWhitespaceAndComments(i);
  }

  return { statements, lineStarts, offsetToLine };
}

/**
 * Strip comments from a snippet so regex matching doesn't trip on commented code.
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = src[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === q) break;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < len && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i++;
      if (i < len) i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extract @title, @by, @version, @details, @stage header tags.
 */
function extractMetadata(code) {
  const meta = {
    title: '',
    by: '',
    version: '',
    details: '',
  };
  const header = code.slice(0, 1500);
  const titleMatch = header.match(/@title\s+(.+)/);
  if (titleMatch) meta.title = titleMatch[1].trim();
  const byMatch = header.match(/@by\s+(.+)/);
  if (byMatch) meta.by = byMatch[1].trim();
  const verMatch = header.match(/@version\s+(.+)/);
  if (verMatch) meta.version = verMatch[1].trim();
  return meta;
}

/**
 * Extract tempo (cpm or bpm assuming 4 beats/cycle).
 */
function extractTempo(code) {
  const clean = stripComments(code);
  const cpmMatch = clean.match(/\bset[Cc]pm\s*\(\s*([^)]+)\)/);
  if (cpmMatch) {
    const expr = cpmMatch[1].trim();
    const divMatch = expr.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
    if (divMatch) {
      const num = parseFloat(divMatch[1]);
      const den = parseFloat(divMatch[2]);
      return { cpm: num / den, bpm: num, beatsPerCycle: den, raw: expr };
    }
    const num = parseFloat(expr);
    if (!Number.isNaN(num)) {
      return { cpm: num, bpm: num * 4, beatsPerCycle: 4, raw: expr };
    }
  }
  const cpsMatch = clean.match(/\bset[Cc]ps\s*\(\s*([^)]+)\)/);
  if (cpsMatch) {
    const expr = cpsMatch[1].trim();
    const divMatch = expr.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
    if (divMatch) {
      const cps = parseFloat(divMatch[1]) / parseFloat(divMatch[2]) / parseFloat(divMatch[3]);
      return { cpm: cps * 60, bpm: cps * 60 * 4, beatsPerCycle: 4, raw: expr };
    }
    const num = parseFloat(expr);
    if (!Number.isNaN(num)) {
      return { cpm: num * 60, bpm: num * 60 * 4, beatsPerCycle: 4, raw: expr };
    }
  }
  return { cpm: 30, bpm: 120, beatsPerCycle: 4, raw: null };
}

/**
 * Extract simple numeric/string hints from a voice's code (gain, lpf, hpf, room, delay, sound).
 */
function extractParamHints(src) {
  const clean = stripComments(src);
  const hints = {};
  const numParam = (name) => {
    const re = new RegExp(`\\.${name}\\s*\\(\\s*(-?\\d*\\.\\d+|-?\\d+)\\s*\\)`, 'g');
    let m;
    let last = null;
    while ((m = re.exec(clean)) !== null) last = parseFloat(m[1]);
    return last;
  };
  hints.gain = numParam('gain');
  hints.lpf = numParam('lpf') ?? numParam('cutoff');
  hints.hpf = numParam('hpf');
  hints.room = numParam('room');
  hints.size = numParam('size');
  hints.delay = numParam('delay');
  hints.speed = numParam('speed');
  hints.shape = numParam('shape');
  hints.crush = numParam('crush');
  hints.n = numParam('n');

  const soundRe = /\.(?:s|sound)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
  let sm;
  let lastSound = null;
  while ((sm = soundRe.exec(clean)) !== null) lastSound = sm[1];
  if (!lastSound) {
    const bareS = /\b(?:s|sound)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
    while ((sm = bareS.exec(clean)) !== null) lastSound = sm[1];
  }
  hints.sound = lastSound;

  const bankMatch = clean.match(/\.bank\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/);
  if (bankMatch) hints.bank = bankMatch[1];

  const scaleMatch = clean.match(/\.scale\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/);
  if (scaleMatch) hints.scale = scaleMatch[1];

  return hints;
}

/**
 * Infer a readable short voice name from its label and expression.
 */
function inferVoiceName(label, expr, index) {
  const cleanLabel = label.replace(/^_+/, '').replace(/_+$/, '');
  if (cleanLabel && cleanLabel !== '$' && cleanLabel !== 'S$') {
    return cleanLabel;
  }
  const clean = stripComments(expr).trim();
  // Starts with a variable identifier like `kick.mask(...)` or `drone.seed(SEED)`
  const leadingId = clean.match(/^([a-zA-Z_][\w$]*)\b/);
  const reserved = new Set(['s', 'sound', 'note', 'n', 'stack', 'cat', 'seq', 'arrange', 'silence', 'pure', 'chord', 'freq', 'struct']);
  if (leadingId && !reserved.has(leadingId[1])) {
    return leadingId[1];
  }
  // Check for `.sound("...")` or `.s("...")`
  const soundMatch = clean.match(/\.(?:sound|s)\s*\(\s*["'`]([^"'`]+)["'`]/);
  if (soundMatch) {
    return soundMatch[1].replace(/^gm_/, '').slice(0, 18);
  }
  // Check for `s("...")` or `sound("...")`
  const bareSound = clean.match(/^(?:sound|s)\s*\(\s*["'`]([^"'`]+)["'`]/);
  if (bareSound) {
    const firstToken = bareSound[1].replace(/[<>\[\]\(\)~*]/g, ' ').trim().split(/\s+/)[0];
    if (firstToken) return firstToken.slice(0, 18);
  }
  // Check for leading comment on the expression
  const commentMatch = expr.match(/^\s*\/\/\s*([^\n]{2,24})/);
  if (commentMatch) {
    return commentMatch[1].trim().slice(0, 18);
  }
  return `voice_${index + 1}`;
}

/**
 * Find identifiers referenced inside a code snippet.
 */
function findIdentifiers(src) {
  const clean = stripComments(src)
    .replace(/"(?:\\.|[^"\\])*"/g, ' ')
    .replace(/'(?:\\.|[^'\\])*'/g, ' ')
    .replace(/`(?:\\.|[^`\\])*`/g, ' ');
  const ids = new Set();
  const re = /\b([a-zA-Z_$][\w$]*)\b/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    ids.add(m[1]);
  }
  return ids;
}

/**
 * Split a comma-separated JS argument list at depth 0, respecting strings and brackets.
 */
function splitTopLevelArgs(src) {
  const args = [];
  let depthP = 0;
  let depthB = 0;
  let depthC = 0;
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) break;
        i++;
      }
      continue;
    }
    if (ch === '(') depthP++;
    else if (ch === ')') depthP = Math.max(0, depthP - 1);
    else if (ch === '[') depthB++;
    else if (ch === ']') depthB = Math.max(0, depthB - 1);
    else if (ch === '{') depthC++;
    else if (ch === '}') depthC = Math.max(0, depthC - 1);
    else if (ch === ',' && depthP === 0 && depthB === 0 && depthC === 0) {
      const piece = src.slice(start, i).trim();
      if (piece) args.push(piece);
      start = i + 1;
    }
  }
  const tail = src.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

/**
 * Find matching closing paren for `openIdx` (where src[openIdx] === '(').
 */
function findMatchingParen(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) break;
        i++;
      }
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Safely evaluate a simple positive duration expression like `8`, `16 * 2`, or `4 + 4`.
 */
function evalSimpleDurExpr(expr) {
  const clean = expr.trim();
  if (!/^[\d\s.+\-*/()]+$/.test(clean)) return null;
  try {
    const val = Function(`"use strict"; return (${clean});`)();
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

/**
 * Compress an `arrange` section schedule `[{ dur, active }]` into a Strudel mini-notation mask.
 * Returns null if active in every section.
 */
function compressArrangeScheduleToMask(schedule) {
  if (!schedule?.length) return null;
  if (schedule.every((s) => s.active)) return null;
  const runs = [];
  let cur = schedule[0].active ? 1 : 0;
  let dur = schedule[0].dur;
  for (let i = 1; i < schedule.length; i++) {
    const val = schedule[i].active ? 1 : 0;
    if (val === cur) {
      dur += schedule[i].dur;
    } else {
      runs.push(dur === 1 ? String(cur) : `${cur}@${dur}`);
      cur = val;
      dur = schedule[i].dur;
    }
  }
  runs.push(dur === 1 ? String(cur) : `${cur}@${dur}`);
  return `<${runs.join(' ')}>`;
}

/**
 * Decompose an `arrange([dur, section], ...)` song built from `let` voices + `stack(...)`
 * containers (like numbers_station.strudel, pelog_1.strudel, heres_to_you.strudel)
 * into first-class per-voice entries without altering the file.
 */
function parseArrangeMultiVoices(mainStmt, defs, defByName) {
  const cleanMain = stripComments(mainStmt.text).trim();
  const arrMatch = cleanMain.match(/^arrange\s*\(/);
  if (!arrMatch) return null;

  const openIdx = cleanMain.indexOf('(');
  const closeIdx = findMatchingParen(cleanMain, openIdx);
  if (closeIdx === -1) return null;

  // Allow optional visual-only chained calls after arrange(...) (e.g. .spectrum(), ._punchcard(), .color("green"))
  const trailing = cleanMain.slice(closeIdx + 1).trim();
  const VISUAL_ONLY_RE = /^(?:\._?(?:spectrum|scope|punchcard|pianoroll|spiral|color|markcss|log)\s*\([^)]*\)\s*)*;?$/;
  if (trailing && !VISUAL_ONLY_RE.test(trailing)) return null;

  const inner = cleanMain.slice(openIdx + 1, closeIdx);
  const rawEntries = splitTopLevelArgs(inner);
  if (!rawEntries.length) return null;

  // Identify pure container `stack(...)` definitions (every arg resolves to other defs)
  const isContainerDef = (def) => {
    const cleanDef = stripComments(def.text).trim();
    const eqIdx = cleanDef.indexOf('=');
    if (eqIdx === -1) return false;
    const rhs = cleanDef.slice(eqIdx + 1).trim().replace(/;$/, '').trim();
    if (!/^stack\s*\(/.test(rhs)) return false;
    const o = rhs.indexOf('(');
    const c = findMatchingParen(rhs, o);
    if (c === -1 || rhs.slice(c + 1).trim() !== '') return false;
    const args = splitTopLevelArgs(rhs.slice(o + 1, c));
    if (!args.length) return false;
    return args.every((a) => /^[a-zA-Z_$][\w$]*$/.test(a) && defByName.has(a));
  };

  const containerNames = new Set();
  for (const d of defs) {
    if (isContainerDef(d)) containerNames.add(d.name);
  }

  const resolveLeafNames = (exprStr, visited = new Set()) => {
    const s = exprStr.trim();
    if (/^[a-zA-Z_$][\w$]*$/.test(s)) {
      if (s === 'silence') return [];
      if (!defByName.has(s)) return null;
      if (visited.has(s)) return [];
      const nextVisited = new Set(visited);
      nextVisited.add(s);
      if (containerNames.has(s)) {
        const cleanDef = stripComments(defByName.get(s).text).trim();
        const rhs = cleanDef.slice(cleanDef.indexOf('=') + 1).trim();
        const o = rhs.indexOf('(');
        const c = findMatchingParen(rhs, o);
        const args = splitTopLevelArgs(rhs.slice(o + 1, c));
        const out = [];
        for (const a of args) {
          const sub = resolveLeafNames(a, nextVisited);
          if (sub === null) return null;
          out.push(...sub);
        }
        return out;
      }
      return [s];
    }
    if (/^stack\s*\(/.test(s)) {
      const o = s.indexOf('(');
      const c = findMatchingParen(s, o);
      if (c === -1 || s.slice(c + 1).trim() !== '') return null;
      const args = splitTopLevelArgs(s.slice(o + 1, c));
      const out = [];
      for (const a of args) {
        const sub = resolveLeafNames(a, visited);
        if (sub === null) return null;
        out.push(...sub);
      }
      return out;
    }
    return null;
  };

  const sections = [];
  const allLeafSet = new Set();

  for (const entry of rawEntries) {
    if (!entry.startsWith('[') || !entry.endsWith(']')) return null;
    const pair = splitTopLevelArgs(entry.slice(1, -1));
    if (pair.length !== 2) return null;
    const dur = evalSimpleDurExpr(pair[0]);
    if (dur == null) return null;
    const leaves = resolveLeafNames(pair[1]);
    if (leaves === null) return null;
    const leafSet = new Set(leaves);
    for (const l of leafSet) allLeafSet.add(l);
    sections.push({ dur, leafSet });
  }

  if (allLeafSet.size < 2) return null;

  // Preserve original definition order of leaf voices
  const orderedLeafNames = defs.map((d) => d.name).filter((n) => allLeafSet.has(n));
  const totalBars = sections.reduce((sum, s) => sum + s.dur, 0);

  const voices = orderedLeafNames.map((name, idx) => {
    const def = defByName.get(name);
    const schedule = sections.map((sec) => ({ dur: sec.dur, active: sec.leafSet.has(name) }));
    const maskStr = compressArrangeScheduleToMask(schedule);

    // Collect 1-hop helper defs (like `scale`, `m1`, `organ1_line1..4`) excluding other voices/containers
    const helperDefs = [];
    const seen = new Set([name]);
    for (const id of findIdentifiers(def.text)) {
      if (
        !seen.has(id) &&
        defByName.has(id) &&
        !allLeafSet.has(id) &&
        !containerNames.has(id) &&
        id !== 'SEED' &&
        id !== 'roots'
      ) {
        seen.add(id);
        helperDefs.push(defByName.get(id));
      }
    }
    helperDefs.push(def);
    helperDefs.sort((a, b) => a.start - b.start);

    return {
      index: idx,
      label: name,
      name,
      initiallyMuted: false,
      initiallySoloed: false,
      hasMask: Boolean(maskStr),
      isArrangeVoice: true,
      arrangeSchedule: schedule,
      arrangeMaskStr: maskStr,
      arrangeTotalBars: totalBars,
      arrangeStmt: {
        start: mainStmt.start,
        end: mainStmt.end,
        startLine: mainStmt.startLine,
        endLine: mainStmt.endLine,
        text: mainStmt.text,
      },
      start: def.start,
      end: def.end,
      startLine: def.startLine,
      endLine: def.endLine,
      text: def.text,
      expr: def.text,
      primaryDef: def,
      relatedDefs: helperDefs,
      hints: extractParamHints(def.text),
    };
  });

  return { voices, totalBars, containerNames: [...containerNames] };
}

/**
 * Parse a .strudel file into metadata, definitions, and voices.
 */
export function parseStrudelFile(code) {
  const meta = extractMetadata(code);
  const tempo = extractTempo(code);
  const { statements } = scanTopLevelStatements(code);

  // Index top-level const/let/var definitions by variable name
  const defs = [];
  const defByName = new Map();
  for (const stmt of statements) {
    const m = stmt.text.match(/^(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=/);
    if (m) {
      const def = {
        name: m[1],
        start: stmt.start,
        end: stmt.end,
        startLine: stmt.startLine,
        endLine: stmt.endLine,
        text: stmt.text,
      };
      defs.push(def);
      defByName.set(def.name, def);
    }
  }

  // Collect labeled voices (`$:`, `_$:`, `S$:`, `name:`, `_name:`)
  const voices = [];
  const usedNames = new Map();

  for (const stmt of statements) {
    const labelMatch = stmt.text.match(/^([a-zA-Z_$][\w$]*)\s*:\s*([\s\S]+)$/);
    if (!labelMatch) continue;
    const label = labelMatch[1];
    // Avoid matching JS keywords like `default:`
    if (label === 'default' || label === 'case') continue;
    const expr = labelMatch[2].trim();
    const initiallyMuted = label.startsWith('_') || label.endsWith('_');
    const initiallySoloed = label.length > 1 && label.startsWith('S') && label.includes('$');

    let name = inferVoiceName(label, expr, voices.length);
    const count = usedNames.get(name) || 0;
    usedNames.set(name, count + 1);
    if (count > 0) name = `${name}_${count + 1}`;

    // Resolve upstream variable definitions referenced by this voice (1-2 hops)
    const primaryIds = findIdentifiers(expr);
    const primaryDef = (() => {
      const lead = stripComments(expr).trim().match(/^([a-zA-Z_$][\w$]*)\b/);
      if (lead && defByName.has(lead[1])) return defByName.get(lead[1]);
      return null;
    })();

    const relatedDefs = [];
    const seenDefs = new Set();
    const addDef = (d) => {
      if (!d || seenDefs.has(d.name)) return;
      // Skip global shared constants like SEED/roots unless directly the primary def
      if ((d.name === 'SEED' || d.name === 'roots') && primaryDef?.name !== d.name) return;
      seenDefs.add(d.name);
      relatedDefs.push(d);
    };

    // 1st hop from voice expr
    for (const id of primaryIds) {
      if (defByName.has(id)) addDef(defByName.get(id));
    }
    // 2nd hop from primaryDef (e.g. `seq_lead` -> `seq_pat`, `trance_arp` -> `arp_lpf`, `arp_pat`)
    if (primaryDef) {
      const hop2 = findIdentifiers(primaryDef.text);
      for (const id of hop2) {
        if (defByName.has(id) && id !== 'SEED' && id !== 'roots') {
          addDef(defByName.get(id));
        }
      }
    }
    relatedDefs.sort((a, b) => a.start - b.start);

    // Combine primary def + voice expr for parameter hints
    const hintSource = (primaryDef ? primaryDef.text + '\n' : '') + expr;
    const hints = extractParamHints(hintSource);
    const hasMask = /\.mask\s*\(/.test(stripComments(expr));

    voices.push({
      index: voices.length,
      label,
      name,
      initiallyMuted,
      initiallySoloed,
      hasMask,
      start: stmt.start,
      end: stmt.end,
      startLine: stmt.startLine,
      endLine: stmt.endLine,
      text: stmt.text,
      expr,
      primaryDef,
      relatedDefs,
      hints,
    });
  }

  // Fallback for files without `$:` labels:
  // 1) Try decomposing top-level `arrange([dur, stack(...)], ...)` into per-voice tracks!
  // 2) Otherwise treat the last pattern expression as a single voice.
  const isMultiVoice = voices.length > 0;
  let isArrangeMultiVoice = false;
  let arrangeTotalBars = 0;

  if (!isMultiVoice && statements.length > 0) {
    // Last statement that isn't a pure setup call (samples/setcpm/const/let)
    let mainStmt = statements[statements.length - 1];
    for (let k = statements.length - 1; k >= 0; k--) {
      const t = statements[k].text;
      if (!/^(?:await\s+)?(?:samples|set[Cc]pm|set[Cc]ps)\s*\(/.test(t) && !/^(?:const|let|var)\s+/.test(t)) {
        mainStmt = statements[k];
        break;
      }
    }

    const arranged = parseArrangeMultiVoices(mainStmt, defs, defByName);
    if (arranged) {
      voices.push(...arranged.voices);
      isArrangeMultiVoice = true;
      arrangeTotalBars = arranged.totalBars;
    } else {
      voices.push({
        index: 0,
        label: 'main',
        name: meta.title ? meta.title.slice(0, 18) : 'main',
        initiallyMuted: false,
        initiallySoloed: false,
        hasMask: /\.mask\s*\(/.test(stripComments(mainStmt.text)),
        start: mainStmt.start,
        end: mainStmt.end,
        startLine: mainStmt.startLine,
        endLine: mainStmt.endLine,
        text: mainStmt.text,
        expr: mainStmt.text,
        primaryDef: null,
        relatedDefs: [],
        hints: extractParamHints(mainStmt.text),
        isSinglePattern: true,
      });
    }
  }

  // Detect arrangement horizon hint (e.g. "64-BAR", arrange total bars, or max sum of @N durations in masks)
  let suggestedBars = Math.max(16, arrangeTotalBars || 0);
  for (const v of voices) {
    const maskMatches = v.expr.matchAll(/\.mask\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g);
    for (const mm of maskMatches) {
      let total = 0;
      const collapsed = mm[1].replace(/[<>]/g, '').replace(/\[[^\]]*\]/g, 'X').trim();
      const tokens = collapsed.split(/\s+/);
      for (const tok of tokens) {
        const at = tok.match(/@(\d+)/);
        const bang = tok.match(/!(\d+)/);
        if (at) total += parseInt(at[1], 10);
        else if (bang) total += parseInt(bang[1], 10);
        else if (tok) total += 1;
      }
      if (total > suggestedBars) suggestedBars = total;
    }
  }
  // Snap suggestedBars to clean musical horizon (16, 32, 64, 128)
  if (suggestedBars <= 16) suggestedBars = 16;
  else if (suggestedBars <= 32) suggestedBars = 32;
  else if (suggestedBars <= 64) suggestedBars = 64;
  else suggestedBars = 128;

  return {
    meta,
    tempo,
    defs,
    voices,
    isMultiVoice: isMultiVoice || isArrangeMultiVoice,
    isArrangeMultiVoice,
    arrangeTotalBars,
    suggestedBars,
  };
}

/**
 * Fast static estimator for a voice's per-bar activity over `bars` cycles,
 * parsed from top-level `.mask("<...>")` or `.struct("<...>")`.
 * Gives an instant arrangement preview before audio evaluation even runs.
 */
export function estimateVoiceBars(voice, bars) {
  // Exact section schedule for `arrange([dur, stack(...)], ...)` decomposed voices
  if (Array.isArray(voice.arrangeSchedule) && voice.arrangeSchedule.length) {
    const seq = [];
    for (const sec of voice.arrangeSchedule) {
      const steps = Math.max(1, Math.round(sec.dur));
      for (let r = 0; r < steps && seq.length < 1024; r++) {
        seq.push(sec.active ? 1 : 0);
      }
    }
    if (seq.length) {
      const out = new Array(bars);
      for (let b = 0; b < bars; b++) {
        const lvl = seq[b % seq.length];
        out[b] = { count: lvl > 0 ? 4 : 0, level: lvl, changed: null, estimated: true };
      }
      return out;
    }
  }

  const src = stripComments((voice.expr || '') + '\n' + (voice.primaryDef?.text || ''));

  const parseAngleSeq = (patternStr, isMask) => {
    const inner = patternStr.trim().replace(/^<|>$/g, '').trim();
    if (!inner) return null;
    // Tokenize keeping `[...]` groups intact
    const tokens = [];
    let i = 0;
    while (i < inner.length) {
      while (i < inner.length && /\s/.test(inner[i])) i++;
      if (i >= inner.length) break;
      if (inner[i] === '[') {
        let depth = 1;
        let j = i + 1;
        while (j < inner.length && depth > 0) {
          if (inner[j] === '[') depth++;
          else if (inner[j] === ']') depth--;
          j++;
        }
        // Check for trailing @N or !N after `]`
        while (j < inner.length && !/\s/.test(inner[j])) j++;
        tokens.push(inner.slice(i, j));
        i = j;
      } else {
        let j = i;
        while (j < inner.length && !/\s/.test(inner[j])) j++;
        tokens.push(inner.slice(i, j));
        i = j;
      }
    }
    if (!tokens.length) return null;

    const seq = [];
    for (const tok of tokens) {
      const repMatch = tok.match(/^(.+?)[@!](\d+)$/);
      const base = repMatch ? repMatch[1] : tok;
      const rep = repMatch ? Math.max(1, parseInt(repMatch[2], 10)) : 1;

      let level = 1;
      if (base === '0' || base === '~' || base === '-') {
        level = 0;
      } else if (base.startsWith('[') && base.endsWith(']')) {
        const sub = base.slice(1, -1).trim().split(/\s+/).filter(Boolean);
        const active = sub.filter((x) => x !== '0' && x !== '~' && x !== '-').length;
        level = sub.length ? active / sub.length : 1;
      } else if (isMask) {
        const n = parseFloat(base);
        level = Number.isFinite(n) ? (n > 0 ? 1 : 0) : 1;
      } else {
        level = 1;
      }

      for (let r = 0; r < rep && seq.length < 512; r++) {
        seq.push(level);
      }
    }
    if (!seq.length) return null;
    const out = new Array(bars);
    for (let b = 0; b < bars; b++) {
      const lvl = seq[b % seq.length];
      out[b] = { count: lvl > 0 ? Math.max(1, Math.round(lvl * 4)) : 0, level: lvl, changed: null, estimated: true };
    }
    return out;
  };

  // Prefer `.mask("<...>")` on the voice line
  const maskMatch = stripComments(voice.expr || '').match(/\.mask\s*\(\s*["'`]\s*(<[^>]+>)\s*["'`]\s*\)/);
  if (maskMatch) {
    const res = parseAngleSeq(maskMatch[1], true);
    if (res) return res;
  }

  // Fallback to `.struct("<...>")` (e.g. blindheit / crash)
  const structMatch = src.match(/\.struct\s*\(\s*["'`]\s*(<[^>]+>)\s*["'`]\s*\)/);
  if (structMatch) {
    const res = parseAngleSeq(structMatch[1], false);
    if (res) return res;
  }

  // Default: active across all bars (continuous voice like drone / grit_bed)
  const out = new Array(bars);
  for (let b = 0; b < bars; b++) {
    out[b] = { count: 2, level: 0.7, changed: null, estimated: true };
  }
  return out;
}

/**
 * Run-length encode an array of boolean/0-1 bar states into Strudel mini-notation,
 * e.g. [0,0,0,0,1,1,1,1] -> "<0@4 1@4>". Returns null if every bar is ON.
 */
export function compressMaskBars(flags) {
  if (!flags || !flags.length) return null;
  if (flags.every((x) => Boolean(x))) return null;
  if (flags.every((x) => !x)) return '0';

  const runs = [];
  let cur = flags[0] ? 1 : 0;
  let len = 1;
  for (let i = 1; i < flags.length; i++) {
    const val = flags[i] ? 1 : 0;
    if (val === cur) {
      len++;
    } else {
      runs.push(len === 1 ? String(cur) : `${cur}@${len}`);
      cur = val;
      len = 1;
    }
  }
  runs.push(len === 1 ? String(cur) : `${cur}@${len}`);
  return `<${runs.join(' ')}>`;
}

/**
 * Update, insert, or remove `.mask("...")` on a `$:` voice line cleanly.
 */
export function upsertMaskInVoiceLine(voiceText, maskStr) {
  const maskRe = /\.mask\s*\(\s*["'`][^"'`]*["'`]\s*\)/;
  if (!maskStr) {
    return voiceText.replace(maskRe, '');
  }
  if (maskRe.test(voiceText)) {
    return voiceText.replace(maskRe, `.mask("${maskStr}")`);
  }
  const seedIdx = voiceText.lastIndexOf('.seed(');
  if (seedIdx !== -1) {
    return `${voiceText.slice(0, seedIdx)}.mask("${maskStr}")${voiceText.slice(seedIdx)}`;
  }
  return `${voiceText}.mask("${maskStr}")`;
}

/**
 * Build editable focused blocks for a specific voice:
 * returns an array of editable ranges [{ role, label, start, end, startLine, endLine, text }].
 * Adjacent relatedDefs within 4 lines of each other are merged into one cohesive block.
 */
export function getFocusedVoiceBlocks(code, parsed, voiceIndex) {
  const voice = parsed.voices[voiceIndex];
  if (!voice) return [];
  const blocks = [];

  if (voice.relatedDefs && voice.relatedDefs.length > 0) {
    // Merge nearby defs into contiguous editable sections (include leading comment right above)
    const groups = [];
    for (const def of voice.relatedDefs) {
      if (groups.length > 0 && def.startLine - groups[groups.length - 1].endLine <= 5) {
        const prev = groups[groups.length - 1];
        prev.end = def.end;
        prev.endLine = def.endLine;
        prev.names.push(def.name);
      } else {
        groups.push({
          start: def.start,
          end: def.end,
          startLine: def.startLine,
          endLine: def.endLine,
          names: [def.name],
        });
      }
    }
    for (const g of groups) {
      blocks.push({
        role: 'def',
        label: g.names.join(', '),
        start: g.start,
        end: g.end,
        startLine: g.startLine,
        endLine: g.endLine,
        text: code.slice(g.start, g.end),
      });
    }
  }

  if (voice.isArrangeVoice && voice.arrangeStmt) {
    blocks.push({
      role: 'voice',
      label: 'Song Arrangement (arrange)',
      start: voice.arrangeStmt.start,
      end: voice.arrangeStmt.end,
      startLine: voice.arrangeStmt.startLine,
      endLine: voice.arrangeStmt.endLine,
      text: code.slice(voice.arrangeStmt.start, voice.arrangeStmt.end),
    });
  } else {
    blocks.push({
      role: 'voice',
      label: voice.isSinglePattern ? 'Pattern' : `Voice line (${voice.label}:)`,
      start: voice.start,
      end: voice.end,
      startLine: voice.startLine,
      endLine: voice.endLine,
      text: code.slice(voice.start, voice.end),
    });
  }

  return blocks;
}

/**
 * Splice edited focused blocks back into the full source code cleanly.
 * Applies replacements from back-to-front so earlier offsets stay valid.
 */
export function applyFocusedBlocks(code, blocks, newTexts) {
  const edits = blocks
    .map((b, idx) => ({ start: b.start, end: b.end, text: newTexts[idx] }))
    .sort((a, b) => b.start - a.start);
  let out = code;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

/**
 * If `src` is a compound multi-branch expression like `let impact = stack(...).struct(...)`
 * or `let vox = arrange(...).pick(VOX_FX)`, split it into:
 *   - `innerPrefix`: everything through the closing `)` of the combinator
 *   - `outerText`:   the outer method chain after that `)` (applies uniformly to all branches)
 *   - `isCompound`:  true
 * Otherwise returns `{ innerPrefix: '', outerText: src, isCompound: false }`.
 */
function splitCompoundOuterChain(src) {
  const m = src.match(
    /^((?:(?:const|let|var)\s+[a-zA-Z_$][\w$]*\s*=|[a-zA-Z_$][\w$]*\s*:)?\s*(?:stack|arrange|cat|seq|layer)\s*)(\()/
  );
  if (!m) {
    return { innerPrefix: '', outerText: src, isCompound: false };
  }
  const openIdx = m[1].length;
  const closeIdx = findMatchingParen(src, openIdx);
  if (closeIdx === -1) {
    return { innerPrefix: '', outerText: src, isCompound: false };
  }
  return {
    innerPrefix: src.slice(0, closeIdx + 1),
    outerText: src.slice(closeIdx + 1),
    isCompound: true,
  };
}

/**
 * Append a chained method call to a block, keeping any trailing semicolon at the very end.
 */
function appendChainMethod(src, chain, multiline = true) {
  const semiMatch = src.match(/(\s*;)\s*$/);
  const body = semiMatch ? src.slice(0, semiMatch.index) : src;
  const suffix = semiMatch ? semiMatch[1] : '';
  const sep = multiline ? '\n  ' : '';
  return `${body}${sep}${chain}${suffix}`;
}

/**
 * Bake live performance overrides for a voice back into the .strudel source code.
 * Handles gain multiplier, lpf, hpf, room, delay, sound swap, and mute (_$:).
 * Returns { code, changes: string[] }.
 */
export function bakeVoiceOverridesToCode(code, parsed, voiceIndex, ov) {
  const voice = parsed.voices[voiceIndex];
  if (!voice || !ov) return { code, changes: [] };

  const changes = [];
  let updated = code;

  // Decide where to apply synthesis/FX edits:
  // Prefer the primary `let voiceName = ...` definition if it exists, else the voice statement itself.
  const target = voice.primaryDef || voice;
  const rawTargetText = updated.slice(target.start, target.end);
  let voiceText = updated.slice(voice.start, voice.end);
  const sameBlock = target === voice || (target.start === voice.start && target.end === voice.end);

  // For compound multi-branch voices (`stack(...)`, `arrange(...)`, etc.), ONLY inspect and edit
  // the outer chain after the closing `)` so tweaks affect every layer uniformly instead of
  // mutating only the last inner branch.
  const { innerPrefix, outerText: initialOuter, isCompound } = splitCompoundOuterChain(rawTargetText);
  let outerText = initialOuter;

  const appendToVoiceLine = (vText, chain) => {
    // Insert before `.mask(` or `.seed(` if present so arrangement mask & seed stay outermost
    const maskIdx = vText.lastIndexOf('.mask(');
    if (maskIdx !== -1) {
      return vText.slice(0, maskIdx) + chain + vText.slice(maskIdx);
    }
    const seedIdx = vText.lastIndexOf('.seed(');
    if (seedIdx !== -1) {
      return vText.slice(0, seedIdx) + chain + vText.slice(seedIdx);
    }
    return appendChainMethod(vText, chain, false);
  };

  const replaceOrAppendNumber = (src, method, newVal, decimals = 2) => {
    const formatted = decimals === 0 ? String(Math.round(newVal)) : String(Number(newVal.toFixed(decimals)));
    const re = new RegExp(`(\\.${method}\\s*\\()(\\s*-?\\d*\\.\\d+|-?\\d+)(\\s*\\))`, 'g');
    let lastMatch = null;
    let m;
    while ((m = re.exec(src)) !== null) lastMatch = m;
    if (lastMatch) {
      const before = src.slice(0, lastMatch.index);
      const after = src.slice(lastMatch.index + lastMatch[0].length);
      return {
        text: `${before}${lastMatch[1]}${formatted}${lastMatch[3]}${after}`,
        mode: 'updated',
        formatted,
      };
    }
    // Check if method exists with a dynamic expression (e.g. perlin/sine): append override on voice line instead
    const dynamicRe = new RegExp(`\\.${method}\\s*\\(`);
    if (dynamicRe.test(stripComments(src))) {
      return { text: src, mode: 'dynamic', formatted };
    }
    const appended = sameBlock
      ? appendToVoiceLine(src, `.${method}(${formatted})`)
      : appendChainMethod(src, `.${method}(${formatted})`, true);
    return { text: appended, mode: 'appended', formatted };
  };

  // 1. Gain multiplier
  if (ov.gainMul != null && Math.abs(ov.gainMul - 1) > 0.005) {
    const re = /(\.gain\s*\()(\s*\d*\.?\d+)(\s*\))/g;
    let lastMatch = null;
    let m;
    while ((m = re.exec(outerText)) !== null) lastMatch = m;
    if (lastMatch) {
      const oldGain = parseFloat(lastMatch[2]);
      const newGain = Number((oldGain * ov.gainMul).toFixed(3));
      outerText =
        outerText.slice(0, lastMatch.index) +
        `${lastMatch[1]}${newGain}${lastMatch[3]}` +
        outerText.slice(lastMatch.index + lastMatch[0].length);
      changes.push(`gain ${oldGain} → ${newGain}`);
    } else {
      const mulFmt = Number(ov.gainMul.toFixed(3));
      const postRe = /(\.postgain\s*\()(\s*\d*\.?\d+)(\s*\))/;
      if (postRe.test(outerText)) {
        let oldPost = 1;
        let newPost = mulFmt;
        outerText = outerText.replace(postRe, (_, a, num, c) => {
          oldPost = parseFloat(num);
          newPost = Number((oldPost * ov.gainMul).toFixed(3));
          return `${a}${newPost}${c}`;
        });
        changes.push(`postgain ${oldPost} → ${newPost}`);
      } else if (!sameBlock && postRe.test(voiceText)) {
        let oldPost = 1;
        let newPost = mulFmt;
        voiceText = voiceText.replace(postRe, (_, a, num, c) => {
          oldPost = parseFloat(num);
          newPost = Number((oldPost * ov.gainMul).toFixed(3));
          return `${a}${newPost}${c}`;
        });
        changes.push(`postgain ${oldPost} → ${newPost}`);
      } else if (sameBlock) {
        outerText = appendToVoiceLine(outerText, `.postgain(${mulFmt})`);
        changes.push(`postgain ×${mulFmt}`);
      } else {
        outerText = appendChainMethod(outerText, `.postgain(${mulFmt})`, true);
        changes.push(`postgain ×${mulFmt}`);
      }
    }
  }

  // 2. LPF
  if (ov.lpf != null) {
    const res = replaceOrAppendNumber(outerText, 'lpf', ov.lpf, 0);
    if (res.mode === 'dynamic') {
      if (sameBlock) outerText = appendToVoiceLine(outerText, `.lpf(${res.formatted})`);
      else voiceText = appendToVoiceLine(voiceText, `.lpf(${res.formatted})`);
    } else {
      outerText = res.text;
    }
    changes.push(`lpf(${res.formatted})`);
  }

  // 3. HPF
  if (ov.hpf != null) {
    const res = replaceOrAppendNumber(outerText, 'hpf', ov.hpf, 0);
    if (res.mode === 'dynamic') {
      if (sameBlock) outerText = appendToVoiceLine(outerText, `.hpf(${res.formatted})`);
      else voiceText = appendToVoiceLine(voiceText, `.hpf(${res.formatted})`);
    } else {
      outerText = res.text;
    }
    changes.push(`hpf(${res.formatted})`);
  }

  // 4. Room
  if (ov.room != null) {
    const res = replaceOrAppendNumber(outerText, 'room', ov.room, 2);
    if (res.mode === 'dynamic') {
      if (sameBlock) outerText = appendToVoiceLine(outerText, `.room(${res.formatted})`);
      else voiceText = appendToVoiceLine(voiceText, `.room(${res.formatted})`);
    } else {
      outerText = res.text;
    }
    changes.push(`room(${res.formatted})`);
  }

  // 5. Delay
  if (ov.delay != null) {
    const res = replaceOrAppendNumber(outerText, 'delay', ov.delay, 2);
    if (res.mode === 'dynamic') {
      if (sameBlock) outerText = appendToVoiceLine(outerText, `.delay(${res.formatted})`);
      else voiceText = appendToVoiceLine(voiceText, `.delay(${res.formatted})`);
    } else {
      outerText = res.text;
    }
    changes.push(`delay(${res.formatted})`);
  }

  // 6. Sound override (supports both `.s("...")` and bare `s("...")` when simple)
  if (ov.sound) {
    const soundLiteral =
      ov.n != null && Number.isFinite(Number(ov.n)) && (!ov.bank || ov.bank === '__none__')
        ? `${ov.sound}:${Number(ov.n)}`
        : ov.sound;
    const dotSRe = /(\.(?:s|sound)\s*\(\s*["'`])([^"'`]+)(["'`]\s*\))/g;
    let lastMatch = null;
    let m;
    while ((m = dotSRe.exec(outerText)) !== null) lastMatch = m;

    if (!lastMatch && !isCompound) {
      // Try bare `s("singleToken")` (e.g. `let crash = s("cr")`)
      const bareSRe = /(\b(?:s|sound)\s*\(\s*["'`])([a-zA-Z0-9_:-]+)(["'`]\s*\))/g;
      while ((m = bareSRe.exec(outerText)) !== null) lastMatch = m;
    }

    if (lastMatch) {
      outerText =
        outerText.slice(0, lastMatch.index) +
        `${lastMatch[1]}${soundLiteral}${lastMatch[3]}` +
        outerText.slice(lastMatch.index + lastMatch[0].length);
      changes.push(`sound "${lastMatch[2]}" → "${soundLiteral}"`);
    } else {
      if (sameBlock) outerText = appendToVoiceLine(outerText, `.s("${soundLiteral}")`);
      else outerText = appendChainMethod(outerText, `.s("${soundLiteral}")`, true);
      changes.push(`s("${soundLiteral}")`);
    }
  }

  // 6b. Bank override
  if (ov.bank === '__none__') {
    const bankLineRe = /\n?[ \t]*\.bank\s*\(\s*["'`][^"'`]+["'`]\s*\)/g;
    if (bankLineRe.test(outerText)) {
      outerText = outerText.replace(bankLineRe, '');
      changes.push('removed .bank()');
    }
  } else if (ov.bank) {
    const bankRe = /(\.bank\s*\(\s*["'`])([^"'`]+)(["'`]\s*\))/g;
    let lastBank = null;
    let bm;
    while ((bm = bankRe.exec(outerText)) !== null) lastBank = bm;
    if (lastBank) {
      outerText =
        outerText.slice(0, lastBank.index) +
        `${lastBank[1]}${ov.bank}${lastBank[3]}` +
        outerText.slice(lastBank.index + lastBank[0].length);
      changes.push(`bank "${lastBank[2]}" → "${ov.bank}"`);
    } else {
      outerText = sameBlock
        ? appendToVoiceLine(outerText, `.bank("${ov.bank}")`)
        : appendChainMethod(outerText, `.bank("${ov.bank}")`, true);
      changes.push(`bank("${ov.bank}")`);
    }
  }

  // 6c. Sample index override `.n(k)` (when not already folded into `s("name:k")`)
  if (ov.n != null && Number.isFinite(Number(ov.n))) {
    const nVal = Number(ov.n);
    const foldedIntoS = Boolean(ov.sound && (!ov.bank || ov.bank === '__none__'));
    if (!foldedIntoS) {
      const res = replaceOrAppendNumber(outerText, 'n', nVal, 0);
      if (res.mode === 'dynamic') {
        if (sameBlock) outerText = appendToVoiceLine(outerText, `.n(${res.formatted})`);
        else voiceText = appendToVoiceLine(voiceText, `.n(${res.formatted})`);
      } else {
        outerText = res.text;
      }
      changes.push(`n(${res.formatted})`);
    }
  }

  // 7. Transpose (semitones)
  if (ov.transpose && ov.transpose !== 0) {
    const tr = Math.round(ov.transpose);
    if (sameBlock) outerText = appendToVoiceLine(outerText, `.transpose(${tr})`);
    else voiceText = appendToVoiceLine(voiceText, `.transpose(${tr})`);
    changes.push(`transpose(${tr > 0 ? '+' : ''}${tr})`);
  }

  let targetText = innerPrefix + outerText;

  // 8. Mute toggle on `$:` line (only for `$:` labeled voices)
  if (!voice.isSinglePattern && !voice.isArrangeVoice && Boolean(ov.muted) !== Boolean(voice.initiallyMuted)) {
    const activeTarget = sameBlock ? targetText : voiceText;
    let toggled;
    if (ov.muted) {
      toggled = activeTarget.replace(/^([a-zA-Z$][\w$]*\s*:)/, '_$1');
      changes.push('muted (_$:)');
    } else {
      toggled = activeTarget.replace(/^_+([a-zA-Z$][\w$]*\s*:)/, '$1');
      changes.push('unmuted ($:)');
    }
    if (sameBlock) targetText = toggled;
    else voiceText = toggled;
  }

  if (changes.length === 0) return { code, changes: [] };

  // Splice back from highest offset to lowest
  if (sameBlock) {
    updated = updated.slice(0, target.start) + targetText + updated.slice(target.end);
  } else {
    const edits = [
      { start: target.start, end: target.end, text: targetText },
      { start: voice.start, end: voice.end, text: voiceText },
    ].sort((a, b) => b.start - a.start);
    for (const e of edits) {
      updated = updated.slice(0, e.start) + e.text + updated.slice(e.end);
    }
  }

  return { code: updated, changes };
}

/**
 * Reorder labeled `$:` voice statements in `.strudel` source code to match `orderedVoiceNames`.
 * Uses exact span slot-permutation so upstream `const`/`let` definitions, comments, and formatting
 * stay intact. Only applies to multi-voice `$:` files (not `arrange()` or single-pattern files).
 * Returns `{ code, changed: boolean }`.
 */
export function reorderVoicesInCode(code, parsed, orderedVoiceNames) {
  if (!parsed?.isMultiVoice || parsed.isArrangeMultiVoice) {
    return { code, changed: false };
  }
  const origVoices = parsed.voices || [];
  if (origVoices.length < 2 || !Array.isArray(orderedVoiceNames) || !orderedVoiceNames.length) {
    return { code, changed: false };
  }

  const byName = new Map(origVoices.map((v) => [v.name, v]));
  const desiredVoices = [];
  const seen = new Set();
  for (const name of orderedVoiceNames) {
    const v = byName.get(name);
    if (v && !seen.has(name)) {
      seen.add(name);
      desiredVoices.push(v);
    }
  }
  // Safety: never drop any voice missing from orderedVoiceNames
  for (const v of origVoices) {
    if (!seen.has(v.name)) {
      seen.add(v.name);
      desiredVoices.push(v);
    }
  }

  const unchanged = desiredVoices.every((v, idx) => v.name === origVoices[idx].name);
  if (unchanged) {
    return { code, changed: false };
  }

  // Slot-permute voice statements from highest offset to lowest so earlier offsets remain exact
  const edits = origVoices
    .map((slot, idx) => ({
      start: slot.start,
      end: slot.end,
      text: code.slice(desiredVoices[idx].start, desiredVoices[idx].end),
    }))
    .sort((a, b) => b.start - a.start);

  let updated = code;
  for (const e of edits) {
    updated = updated.slice(0, e.start) + e.text + updated.slice(e.end);
  }
  return { code: updated, changed: true };
}
